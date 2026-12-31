import { Request, Response } from "express";
import { embedText } from "../services/embedding";
import { findRelevantChunks } from "../services/retrieval";
import { generateAnswer, REFUSAL_ANSWER } from "../services/bedrock";
import { ANSWER_TIMEOUT_MS } from "../services/bedrockClient";
import type { ChatRequest, ChatResponse } from "../types";

// Returned when retrieval finds nothing, so the model is never asked to answer
// without any indexed context (it would otherwise answer from general
// knowledge, with no sources to back it up).
export const NO_CONTEXT_ANSWER =
  "I couldn't find any indexed documents relevant to that question.";

// Upper bound on query length, to keep embedding and generation costs predictable.
export const MAX_QUERY_LENGTH = 2000;

// Matches text with no visible content: only whitespace, control characters
// (category Cc, e.g. NUL or BEL, which JSON clients can send as \u0000
// escapes and which render as nothing or as a replacement box) and Unicode
// format characters (category Cf, e.g. U+200B ZERO WIDTH SPACE).
const BLANK_TEXT = /^[\s\p{Cc}\p{Cf}]*$/u;

// Matches an unpaired UTF-16 surrogate (category Cs). With the `u` flag a
// correctly paired surrogate is read as one astral code point (e.g. an
// emoji), so only a half of a pair that has lost its other half matches.
const UNPAIRED_SURROGATE = /\p{Cs}/u;

// Maximum length, in Unicode code points, of the source snippet returned per chunk.
export const SNIPPET_LENGTH = 150;

// Soft hyphens (U+00AD), zero-width spaces (U+200B) and byte order marks
// (U+FEFF) are common leftovers from extracting PDFs and web pages. They are
// invisible, but still count toward SNIPPET_LENGTH, and a zero-width space
// inside a word stops the cut from backing up to the end of that word, so
// they are removed from the preview. Other format characters, such as the
// zero-width joiner in emoji sequences, are kept because they change how
// the text renders.
const INVISIBLE_BREAK_CHARS = /[\u00AD\u200B\uFEFF]/g;

/**
 * Reduces chunk text to what a reader sees: drops INVISIBLE_BREAK_CHARS and
 * collapses whitespace runs to single spaces. Shared by buildSnippet and
 * dedupeChunks so a duplicate is judged on exactly the text its snippet
 * would show.
 */
function normalizeVisibleText(text: string): string {
  return text.replace(INVISIBLE_BREAK_CHARS, "").replace(/\s+/g, " ").trim();
}

/**
 * Builds the short preview of a chunk that is returned in `sources`.
 * Soft hyphens, zero-width spaces and byte order marks are dropped, and
 * whitespace runs (chunks often keep the line breaks and indentation of the
 * original document) are collapsed to single spaces so the preview reads as
 * one line. Truncation counts Unicode code points rather than UTF-16 units,
 * so an emoji or other astral character is never split into a lone surrogate
 * (which would render as "\uFFFD"), the cut is moved back to the end of a word
 * when one is close by, and an ellipsis marks that the text was cut.
 */
export function buildSnippet(content: string, maxLength: number = SNIPPET_LENGTH): string {
  const normalized = normalizeVisibleText(content);
  const codePoints = Array.from(normalized);

  if (codePoints.length <= maxLength) {
    return normalized;
  }

  let cut = codePoints.slice(0, maxLength);

  // Cutting at exactly maxLength usually ends the preview mid-word
  // ("Refunds are proc…"). If the cut falls inside a word, back up to the
  // last space, unless that would drop more than a quarter of the snippet
  // (e.g. one very long token such as a URL), in which case keep the hard cut.
  if (codePoints[maxLength] !== " ") {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace >= Math.ceil(maxLength * 0.75)) {
      cut = cut.slice(0, lastSpace);
    }
  }

  // A cut right after a comma or other separator would read "processed,…";
  // drop trailing separators so the ellipsis follows the last word. Closing
  // brackets, quotes and sentence-ending punctuation are kept.
  const text = cut.join("").replace(/[\s,;:\-–—]+$/u, "");

  return `${text || cut.join("").trimEnd()}…`;
}

/**
 * Drops chunks whose document and text repeat an earlier chunk (ignoring
 * whitespace differences and the soft hyphens, zero-width spaces and byte
 * order marks that buildSnippet removes), keeping the first, i.e. most
 * relevant, copy. Re-ingesting a document without deleting its old rows
 * stores every chunk twice; both copies are retrieved together, which repeats
 * the same text in the prompt and lists the same source twice in the
 * response. A re-extraction that differs only in those invisible characters
 * would otherwise slip through and show two identical-looking snippets.
 */
export function dedupeChunks<T extends { documentId: string; content: string }>(chunks: T[]): T[] {
  const seen = new Set<string>();
  return chunks.filter((c) => {
    const key = `${c.documentId}\u0000${normalizeVisibleText(c.content)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Builds the `sources` list for a response: one entry per chunk, in
 * retrieval order, with its snippet. Two different chunks of the same
 * document can still produce the same snippet, e.g. when the chunker
 * prepends the document or section title to every chunk, or when they only
 * differ after the first SNIPPET_LENGTH characters. Those entries would look
 * identical in the UI (same document, same text), so only the first, most
 * relevant one is kept. All of the chunks are still sent to the model.
 */
export function buildSources(
  chunks: Array<{ documentId: string; content: string }>
): ChatResponse["sources"] {
  const seen = new Set<string>();
  const sources: ChatResponse["sources"] = [];
  for (const c of chunks) {
    const snippet = buildSnippet(c.content);
    const key = `${c.documentId}\u0000${snippet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ documentId: c.documentId, snippet });
  }
  return sources;
}

// Placed between retrieved chunks in the context sent to the model. Chunks
// often end mid-section and contain blank lines of their own, so joining
// them with only a blank line made separate passages (possibly from
// different documents) read as one continuous text, and the model could
// stitch a sentence from one chunk onto an unrelated one.
export const CHUNK_SEPARATOR = "\n\n---\n\n";

// A line made only of `---` inside a chunk, e.g. a Markdown horizontal rule
// or YAML front matter delimiter, looks exactly like CHUNK_SEPARATOR, and the
// system prompt tells the model that such a line starts a separate passage.
const SEPARATOR_LINE = /^([ \t]*)---([ \t]*)$/gm;

/**
 * Prepares one chunk for the context sent to the model: trims it and
 * rewrites any line that contains only `---` as `- - -`. Without this, a
 * chunk from a Markdown document with a horizontal rule would be read as two
 * unrelated passages, and the model would refuse to connect a heading above
 * the rule with the text below it. `- - -` is still a horizontal rule in
 * Markdown, so the chunk keeps its meaning. Longer runs (`----`) are left
 * alone, since the prompt only describes lines of exactly `---`.
 */
export function prepareChunkForContext(content: string): string {
  return content.trim().replace(SEPARATOR_LINE, "$1- - -$2");
}

// Seconds a client should wait before retrying after Bedrock throttled us.
export const THROTTLED_RETRY_AFTER_SECONDS = 5;

/**
 * True when an error from the AWS SDK means Bedrock could not take the call
 * right now: it was throttled for request rate or quota (ThrottlingException,
 * ServiceQuotaExceededException, or any response with HTTP status 429), the model was not ready to serve
 * requests yet (ModelNotReadyException, e.g. while it is being loaded), or
 * the service was temporarily unavailable (ServiceUnavailableException, or
 * HTTP status 503). All are temporary and worth retrying, not a broken
 * upstream, so they are reported as 503 with Retry-After instead of 502.
 * The names are checked as well as the status, because an error that did not
 * come from an HTTP response (or was rewrapped) has no $metadata. Bedrock
 * sends ServiceQuotaExceededException with HTTP 400, not 429, and its docs
 * say the request can be resubmitted later, so it is matched by name.
 */
export function isThrottlingError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, $metadata } = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    name === "ThrottlingException" ||
    name === "ServiceQuotaExceededException" ||
    name === "ModelNotReadyException" ||
    name === "ServiceUnavailableException" ||
    $metadata?.httpStatusCode === 429 ||
    $metadata?.httpStatusCode === 503
  );
}

/**
 * SQLSTATE codes Postgres uses when it cannot take a new connection right
 * now: 53300 (too_many_connections, "sorry, too many clients already") when
 * max_connections is reached, e.g. while several Lambda instances each open
 * their own pool, 57P03 (cannot_connect_now) while the server is
 * starting up, shutting down or recovering, and 57P01 (admin_shutdown,
 * "terminating connection due to administrator command"), which a pooled
 * connection gets when the server is restarted or fails over, e.g. during
 * an RDS maintenance window, and 57P02 (crash_shutdown, "terminating
 * connection because of crash of another server process"), which every
 * open connection gets when one Postgres backend crashes and the server
 * restarts its other processes to recover, and 57P05
 * (idle_session_timeout, "terminating connection due to idle-session
 * timeout"), which Postgres 14+ sends when a pooled connection sat idle past
 * the server's idle_session_timeout (e.g. one set in an RDS parameter group)
 * and the next query raced the server closing it. All of them clear on their own:
 * the broken connection is dropped from the pool and the next request opens
 * a new one.
 */
const TEMPORARY_DATABASE_ERROR_CODES = new Set(["53300", "57P01", "57P02", "57P03", "57P05"]);

/**
 * Message pg-pool rejects with when every pooled connection stayed busy for
 * the whole connectionTimeoutMillis (DB_CONNECTION_TIMEOUT_MS in
 * src/db/client.ts) and no free one became available. The database itself
 * is reachable, the pool is just full, e.g. during a burst of questions, so
 * a retry a few seconds later usually gets a connection. pg-pool gives this
 * error no code, so it is matched by its exact message. A database that
 * cannot be reached at all fails differently ("Connection terminated due to
 * connection timeout", or ECONNREFUSED) and is not matched.
 */
export const POOL_EXHAUSTED_MESSAGE = "timeout exceeded when trying to connect";

/**
 * Message pg rejects a query with when the server closes the connection
 * while the query is running, without a SQLSTATE: e.g. an RDS failover or a
 * network appliance dropping the TCP connection, where the server gets no
 * chance to send 57P01 first. pg removes the broken client from the pool, so
 * the next request opens a new connection and usually succeeds. pg gives this
 * error no code, so it is matched by its exact message. "Connection
 * terminated" without "unexpectedly" (our own pool.end() during shutdown) and
 * "Connection terminated due to connection timeout" (a database that cannot
 * be reached) are not matched.
 */
export const CONNECTION_DROPPED_MESSAGE = "Connection terminated unexpectedly";

/**
 * Node's error code for a TCP connection reset by the other end (RST rather
 * than a clean close). When that happens to a pooled Postgres connection mid-
 * query, e.g. a NAT gateway or load balancer dropping an idle flow or the
 * database host going away during a failover, pg rejects the query with the
 * socket error itself ("read ECONNRESET") before it reports
 * CONNECTION_DROPPED_MESSAGE, so that message alone does not catch it. pg
 * discards the broken client, and the next request opens a new connection.
 * A reset that survives the AWS SDK's own retries on a Bedrock call is just
 * as temporary, so it is not told apart.
 */
export const CONNECTION_RESET_CODE = "ECONNRESET";

/**
 * Node's error code for writing to a socket the other end has already
 * closed. When a pooled Postgres connection was dropped while it sat idle
 * (e.g. a NAT gateway timing out the flow, or the database host going away)
 * and pg's idle "error" event has not fired yet, sending the next query fails
 * with "write EPIPE" instead of ECONNRESET. It is the same dead connection
 * seen from the writing side: pg discards the client, and the next request
 * opens a new connection.
 */
export const BROKEN_PIPE_CODE = "EPIPE";

/**
 * True when Postgres refused the connection for a temporary reason (see
 * TEMPORARY_DATABASE_ERROR_CODES), the connection pool had no free
 * connection in time (see POOL_EXHAUSTED_MESSAGE), or the connection was
 * dropped or reset mid-query (see CONNECTION_DROPPED_MESSAGE,
 * CONNECTION_RESET_CODE and BROKEN_PIPE_CODE). pg exposes the SQLSTATE
 * as `code`. Like Bedrock throttling, that is worth retrying in a few
 * seconds, so it is reported as 503 with Retry-After instead of the generic
 * 502.
 */
export function isTemporaryDatabaseError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (message === POOL_EXHAUSTED_MESSAGE || message === CONNECTION_DROPPED_MESSAGE) return true;
  if (code === CONNECTION_RESET_CODE || code === BROKEN_PIPE_CODE) return true;
  return typeof code === "string" && TEMPORARY_DATABASE_ERROR_CODES.has(code);
}

/**
 * True when Bedrock gave up because the model took too long to process the
 * request (ModelTimeoutException, HTTP 408), or we gave up waiting for it
 * (BedrockTimeoutError from src/services/bedrockClient.ts). That is a timeout rather than a
 * broken upstream, so it is reported as 504 instead of the generic 502.
 */
export function isModelTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, $metadata } = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    name === "ModelTimeoutException" ||
    name === "BedrockTimeoutError" ||
    $metadata?.httpStatusCode === 408
  );
}

/**
 * Message pg rejects a query with when it gets no result within
 * query_timeout (DB_QUERY_TIMEOUT_MS in src/db/client.ts), e.g. while the
 * database is overloaded or a lock holds up the similarity search. pg gives
 * this error no code, so it is matched by its exact message.
 */
export const DB_QUERY_TIMEOUT_MESSAGE = "Query read timeout";

/**
 * SQLSTATE 57014 (query_canceled). Postgres cancels a query with it, as
 * "canceling statement due to statement timeout", when the query runs past
 * the server's statement_timeout, e.g. one set in an RDS parameter group or
 * with ALTER ROLE. That can be shorter than DB_QUERY_TIMEOUT_MS, so the
 * search fails with this code before pg's own query_timeout fires.
 */
export const QUERY_CANCELED_CODE = "57014";

/**
 * True when a Postgres query was abandoned for taking too long: pg gave up
 * after DB_QUERY_TIMEOUT_MS (see DB_QUERY_TIMEOUT_MESSAGE), or the server
 * cancelled it at its statement_timeout (see QUERY_CANCELED_CODE). Like a
 * Bedrock model timeout, the services were reached but took too long, so it
 * is reported as 504 rather than the generic 502, and the frontend tells the
 * user the knowledge base took too long instead of that it couldn't answer.
 */
export function isDatabaseTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return message === DB_QUERY_TIMEOUT_MESSAGE || code === QUERY_CANCELED_CODE;
}

/**
 * Time /chat may spend on one question, just under the 30-second Lambda
 * timeout (infra/lambda.tf) so there is time left to send the response.
 */
export const CHAT_TIME_BUDGET_MS = 28_000;

/**
 * How long the answer may take, given how long the embedding and the database
 * search already took. The limits of the separate steps add up to 42 seconds
 * (5 for the embedding, 5 + 10 for the database, 22 for the answer), so after
 * a slow search the full ANSWER_TIMEOUT_MS would run past the Lambda timeout
 * and API Gateway would reply with its own generic error instead of our 504.
 * Never negative, even if the clock was adjusted during the request.
 */
export function answerTimeoutMs(elapsedMs: number): number {
  return Math.min(ANSWER_TIMEOUT_MS, Math.max(0, CHAT_TIME_BUDGET_MS - elapsedMs));
}

/**
 * Shortest time worth giving the answer. A Claude answer takes well over a
 * second to come back, so with less time left the InvokeModel call could only
 * be aborted, after Bedrock may already have started (and billed) the
 * generation. /chat answers 504 straight away instead.
 */
export const MIN_ANSWER_TIMEOUT_MS = 1_000;

// Sent with every 504, whether Bedrock, Postgres or the time budget ran out.
export const TIMEOUT_ERROR_MESSAGE = "The assistant took too long to answer. Please try again.";

// External services the chat pipeline depends on. Injectable so the handler
// can be unit-tested without calling Bedrock or Postgres.
export interface ChatDependencies {
  embedText: typeof embedText;
  findRelevantChunks: typeof findRelevantChunks;
  generateAnswer: typeof generateAnswer;
}

const defaultDependencies: ChatDependencies = {
  embedText,
  findRelevantChunks,
  generateAnswer,
};

export function createChatHandler(
  deps: ChatDependencies = defaultDependencies
): (req: Request, res: Response) => Promise<void> {
  return async function handleChat(req: Request, res: Response): Promise<void> {
    // express.json() also accepts a top-level array (e.g. `["hello"]`), which
    // has no `query` property and would otherwise be reported as "query is
    // required" even though the client did send a question.
    if (
      req.body !== undefined &&
      (typeof req.body !== "object" || req.body === null || Array.isArray(req.body))
    ) {
      res.status(400).json({ error: "request body must be a JSON object" });
      return;
    }

    const { query } = (req.body ?? {}) as Partial<ChatRequest>;

    if (query === undefined || query === null) {
      res.status(400).json({ error: "query is required" });
      return;
    }

    // A number or object would otherwise be reported as "query is required",
    // which misleads clients that did send a query, just of the wrong type.
    if (typeof query !== "string") {
      res.status(400).json({ error: "query must be a string" });
      return;
    }

    // trim() keeps invisible format characters such as a zero-width space
    // (U+200B) or soft hyphen, which come along when text is copied from web
    // pages or documents. A query made only of those has nothing to search
    // for, so treat it like a blank one instead of paying for an embedding.
    if (BLANK_TEXT.test(query)) {
      res.status(400).json({ error: "query is required" });
      return;
    }

    // JSON allows escapes such as "\uD83D" on their own, but half of a
    // surrogate pair is not a character: it cannot be encoded as UTF-8, and
    // a client that cut a string in the middle of an emoji would only get a
    // 502 from Bedrock (or an embedding of mangled text), which tells it to
    // retry a request that can never work. Reject it as a bad request.
    if (UNPAIRED_SURROGATE.test(query)) {
      res.status(400).json({ error: "query must be valid Unicode text" });
      return;
    }

    // Soft hyphens, zero-width spaces and BOMs pasted along with the question
    // (e.g. copied from a PDF) are dropped too: inside a word ("re\u00ADfund")
    // they split it into different tokens, so the embedding would no longer
    // match the chunks that mention the plain word, and the model would be
    // asked about text that differs from what the user sees.
    const trimmedQuery = query.replace(INVISIBLE_BREAK_CHARS, "").trim();

    // Say how long the query was, so a client that built it programmatically
    // (e.g. by pasting a document in) knows how much to cut.
    if (trimmedQuery.length > MAX_QUERY_LENGTH) {
      res.status(400).json({
        error: `query must be at most ${MAX_QUERY_LENGTH} characters (got ${trimmedQuery.length})`,
      });
      return;
    }

    // Express 4 does not catch rejected promises from async handlers, so a
    // failure in Bedrock or Postgres would otherwise leave the request hanging
    // until the Lambda times out. Catch it here and return a clear error.
    const startedAt = Date.now();
    try {
      const queryEmbedding = await deps.embedText(trimmedQuery);
      // A chunk whose content is empty, only whitespace or only invisible
      // format characters (e.g. zero-width spaces left over from extracting a
      // PDF or web page) adds nothing to the prompt and would be listed as a
      // source with a blank-looking snippet, so it must not count as relevant
      // context.
      const chunks = dedupeChunks(
        (await deps.findRelevantChunks(queryEmbedding)).filter(
          (c) => !BLANK_TEXT.test(c.content)
        )
      );

      if (chunks.length === 0) {
        res.json({ answer: NO_CONTEXT_ANSWER, sources: [] } satisfies ChatResponse);
        return;
      }

      // When the embedding and the search used up nearly all of the time
      // budget, don't start an answer that would only be cut off.
      const timeoutMs = answerTimeoutMs(Date.now() - startedAt);
      if (timeoutMs < MIN_ANSWER_TIMEOUT_MS) {
        console.error(`Chat request ran out of time before the answer (${timeoutMs} ms left)`);
        res.status(504).json({ error: TIMEOUT_ERROR_MESSAGE });
        return;
      }

      const context = chunks.map((c) => prepareChunkForContext(c.content)).join(CHUNK_SEPARATOR);
      const answer = await deps.generateAnswer(trimmedQuery, context, timeoutMs);

      // A refusal is not built on the retrieved chunks, so listing them under
      // it would present them as backing an answer that was never given.
      const response: ChatResponse = {
        answer,
        sources: answer === REFUSAL_ANSWER ? [] : buildSources(chunks),
      };

      res.json(response);
    } catch (err) {
      console.error("Chat request failed:", err);
      if (isThrottlingError(err) || isTemporaryDatabaseError(err)) {
        res
          .status(503)
          .set("Retry-After", String(THROTTLED_RETRY_AFTER_SECONDS))
          .json({ error: "The assistant is busy right now. Please try again in a few seconds." });
        return;
      }
      if (isModelTimeoutError(err) || isDatabaseTimeoutError(err)) {
        res.status(504).json({ error: TIMEOUT_ERROR_MESSAGE });
        return;
      }
      res
        .status(502)
        .json({ error: "Failed to generate an answer. Please try again later." });
    }
  };
}

export const handleChat = createChatHandler();
