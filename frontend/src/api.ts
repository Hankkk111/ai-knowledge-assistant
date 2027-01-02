import { isBlankText } from "./text";
import type { Source } from "./types";

const DEPLOYED_API_BASE = "https://xum7phmpeg.execute-api.us-east-1.amazonaws.com";

/**
 * Base URL for API requests. VITE_API_BASE overrides it when set. Otherwise
 * production builds call the deployed API, and `npm run dev` uses relative
 * paths so the Vite dev server can proxy them to the local backend (see
 * vite.config.ts), which avoids CORS and keeps local testing off the live API.
 * The value is trimmed: a trailing space or newline (easy to pick up from an
 * .env file or a CI secret) would otherwise end up between the host and
 * "/chat", making every request fail as an invalid URL. Trailing slashes are
 * dropped so the path doesn't start with "//".
 */
export function resolveApiBase(configured: string | undefined, dev: boolean): string {
  return (configured ?? (dev ? "" : DEPLOYED_API_BASE)).trim().replace(/\/+$/, "");
}

const API_BASE = resolveApiBase(import.meta.env.VITE_API_BASE, import.meta.env.DEV);

/**
 * Longest query the API accepts (MAX_QUERY_LENGTH in src/handlers/chat.ts).
 * The chat input enforces it so users aren't sent a 400 for an over-long
 * question.
 */
export const MAX_QUERY_LENGTH = 2000;

/**
 * How long to wait for /chat before giving up. The Lambda behind the API is
 * limited to 30 seconds (infra/lambda.tf), so a request still pending well
 * after that is stuck (e.g. a dropped connection) and would otherwise leave
 * the UI on "searching…" indefinitely.
 */
export const REQUEST_TIMEOUT_MS = 45_000;

/** Thrown when /chat does not respond within the timeout. */
export class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The request timed out after ${timeoutMs / 1000} seconds`);
    this.name = "RequestTimeoutError";
  }
}

export interface ChatResponse {
  answer: string;
  sources: Source[];
}

/**
 * Error thrown when the API responds with a non-2xx status. `message` holds
 * the server's `{ "error": "..." }` text when the body provides one;
 * otherwise it is a generic "Request failed: <status>" and
 * `hasServerMessage` is false.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Seconds to wait before retrying, from a Retry-After header, if any. */
  readonly retryAfterSeconds?: number;
  /** False when the response body carried no error text of its own. */
  readonly hasServerMessage: boolean;

  constructor(
    status: number,
    message: string,
    retryAfterSeconds?: number,
    hasServerMessage: boolean = true
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.hasServerMessage = hasServerMessage;
  }
}

/**
 * Parses a Retry-After header given in seconds (the API sends one with its
 * 503 when Bedrock is throttled; the CORS config exposes it to the browser).
 * Only a plain whole number from 1 to 300 is used. The HTTP-date form, 0 and
 * anything else return undefined so the UI falls back to a generic message
 * rather than telling the user to wait an odd or very long time.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  const raw = value?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return seconds >= 1 && seconds <= 300 ? seconds : undefined;
}

async function readErrorMessage(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown } | null;
    // Our API reports `{ "error": "..." }`. API Gateway's own responses (e.g.
    // a 429 when the stage is throttled) use `{ "message": "..." }` instead.
    // The text is trimmed because a 400's reason is shown to the user as is,
    // where a leading space or trailing newline would show up in the UI. Text
    // made only of invisible characters (e.g. a zero-width space) counts as
    // no message, or the UI would show an empty-looking error.
    for (const text of [body?.error, body?.message]) {
      if (typeof text === "string" && !isBlankText(text)) return text.trim();
    }
  } catch {
    // Non-JSON body (e.g. a gateway error page); fall through.
  }
  return undefined;
}

/**
 * Checks that a successful /chat body has the expected shape before the UI
 * renders it. A proxy or gateway can answer 200 with something else (an HTML
 * page, `{}`), which would otherwise show up as a blank assistant message.
 * An answer with no visible text (empty, whitespace or only zero-width
 * characters) is rejected for the same reason. The answer is trimmed: the
 * chat renders it with its whitespace kept (whitespace-pre-wrap), so a
 * leading or trailing line break from a proxy, or from a backend that does
 * not trim it, would show up as a blank line inside the message.
 * Malformed source entries are dropped rather than failing the whole answer,
 * and so are sources whose snippet is blank: they would render as a bare
 * document label with no text, which looks like a rendering bug. Each kept
 * source is copied with only `documentId` and `snippet`, so whatever else an
 * entry carries (extra fields from a proxy or a newer API) is not held in
 * the conversation state under the Source type.
 */
export function parseChatResponse(body: unknown): ChatResponse {
  const { answer, sources } = (body ?? {}) as { answer?: unknown; sources?: unknown };

  if (typeof answer !== "string" || isBlankText(answer)) {
    throw new Error("API response did not contain an answer");
  }

  const validSources = Array.isArray(sources)
    ? sources
        .filter(
          (s): s is Source =>
            typeof s === "object" &&
            s !== null &&
            typeof (s as { documentId?: unknown }).documentId === "string" &&
            typeof (s as { snippet?: unknown }).snippet === "string" &&
            !isBlankText((s as { snippet: string }).snippet)
        )
        .map(({ documentId, snippet }) => ({ documentId, snippet }))
    : [];

  return { answer: answer.trim(), sources: validSources };
}

// AbortSignal.timeout() aborts with a DOMException named "TimeoutError".
function isTimeoutAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "TimeoutError";
}

export async function sendMessage(
  query: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<ChatResponse> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeoutAbort(err)) {
      throw new RequestTimeoutError(timeoutMs);
    }
    throw err;
  }

  if (!res.ok) {
    const serverMessage = await readErrorMessage(res);
    throw new ApiError(
      res.status,
      serverMessage ?? `Request failed: ${res.status}`,
      parseRetryAfter(res.headers.get("Retry-After")),
      serverMessage !== undefined
    );
  }

  // The timeout signal also covers reading the body, so a response whose
  // headers arrived in time but whose body stalls is aborted here. Report that
  // as a timeout, not as a malformed response.
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    if (isTimeoutAbort(err)) {
      throw new RequestTimeoutError(timeoutMs);
    }
    throw new Error("API response was not valid JSON");
  }

  return parseChatResponse(body);
}
