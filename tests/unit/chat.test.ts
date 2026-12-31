import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Request, Response } from "express";
import {
  buildSnippet,
  buildSources,
  CHUNK_SEPARATOR,
  CONNECTION_DROPPED_MESSAGE,
  CONNECTION_RESET_CODE,
  BROKEN_PIPE_CODE,
  createChatHandler,
  DB_QUERY_TIMEOUT_MESSAGE,
  dedupeChunks,
  isDatabaseTimeoutError,
  isModelTimeoutError,
  isTemporaryDatabaseError,
  isThrottlingError,
  MAX_QUERY_LENGTH,
  THROTTLED_RETRY_AFTER_SECONDS,
  SNIPPET_LENGTH,
  NO_CONTEXT_ANSWER,
  POOL_EXHAUSTED_MESSAGE,
  prepareChunkForContext,
  QUERY_CANCELED_CODE,
  type ChatDependencies,
} from "../../src/handlers/chat";
import { REFUSAL_ANSWER } from "../../src/services/bedrock";
import { BedrockTimeoutError } from "../../src/services/bedrockClient";
import type { DocumentChunk } from "../../src/types";

interface CapturedResponse {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
}

function mockResponse(): { res: Response; captured: CapturedResponse } {
  const captured: CapturedResponse = { statusCode: 200, body: undefined, headers: {} };
  const res = {
    set(name: string, value: string) {
      captured.headers[name.toLowerCase()] = value;
      return this;
    },
    status(code: number) {
      captured.statusCode = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
  } as unknown as Response;
  return { res, captured };
}

function mockRequest(body: unknown): Request {
  return { body } as Request;
}

function chunk(documentId: string, content: string): DocumentChunk {
  return { id: `${documentId}-1`, documentId, content, embedding: [], metadata: {} };
}

function fakeDeps(overrides: Partial<ChatDependencies> = {}) {
  const calls = { embedText: [] as string[], generateAnswer: [] as [string, string][] };
  const deps: ChatDependencies = {
    embedText: async (text) => {
      calls.embedText.push(text);
      return [0.1, 0.2, 0.3];
    },
    findRelevantChunks: async () => [
      chunk("doc-a", "Refunds are processed within 5 business days."),
      chunk("doc-b", "x".repeat(300)),
    ],
    generateAnswer: async (query, context) => {
      calls.generateAnswer.push([query, context]);
      return "Within 5 business days.";
    },
    ...overrides,
  };
  return { deps, calls };
}

describe("POST /chat handler", () => {
  test("returns no sources when the model declined to answer", async () => {
    const { deps } = fakeDeps({ generateAnswer: async () => REFUSAL_ANSWER });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "How long do refunds take?" }), res);

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(captured.body, { answer: REFUSAL_ANSWER, sources: [] });
  });

  test("returns the answer with source snippets", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "How long do refunds take?" }), res);

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(captured.body, {
      answer: "Within 5 business days.",
      sources: [
        { documentId: "doc-a", snippet: "Refunds are processed within 5 business days." },
        { documentId: "doc-b", snippet: `${"x".repeat(150)}…` },
      ],
    });
    assert.equal(
      calls.generateAnswer[0][1],
      `Refunds are processed within 5 business days.${CHUNK_SEPARATOR}${"x".repeat(300)}`
    );
  });

  test("separates chunks in the context and trims the space around each one", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", "\nRefunds take 5 days.\n\n"),
        chunk("doc-b", "Shipping is free.\n"),
      ],
    });
    const { res } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "refunds?" }), res);

    assert.equal(
      calls.generateAnswer[0][1],
      "Refunds take 5 days.\n\n---\n\nShipping is free."
    );
  });

  test("rewrites a --- line inside a chunk so it is not read as a chunk separator", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", "## Refunds\n\n---\n\nRefunds take 5 days."),
        chunk("doc-b", "Shipping is free."),
      ],
    });
    const { res } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "refunds?" }), res);

    const context = calls.generateAnswer[0][1];
    assert.equal(context.split(CHUNK_SEPARATOR).length, 2);
    assert.equal(
      context,
      "## Refunds\n\n- - -\n\nRefunds take 5 days.\n\n---\n\nShipping is free."
    );
  });

  test("does not call the model when no chunks are retrieved", async () => {
    const { deps, calls } = fakeDeps({ findRelevantChunks: async () => [] });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "What is our refund policy?" }), res);

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(captured.body, { answer: NO_CONTEXT_ANSWER, sources: [] });
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("ignores chunks with blank content", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [chunk("doc-a", "Refunds take 5 days."), chunk("doc-b", " \n\t")],
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "How long do refunds take?" }), res);

    assert.deepEqual((captured.body as { sources: unknown[] }).sources, [
      { documentId: "doc-a", snippet: "Refunds take 5 days." },
    ]);
    assert.equal(calls.generateAnswer[0][1], "Refunds take 5 days.");
  });

  test("ignores chunks made only of zero-width characters", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", "\u200b\ufeff \u200b"),
        chunk("doc-b", "Refunds take 5 days."),
      ],
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "How long do refunds take?" }), res);

    assert.deepEqual((captured.body as { sources: unknown[] }).sources, [
      { documentId: "doc-b", snippet: "Refunds take 5 days." },
    ]);
    assert.equal(calls.generateAnswer[0][1], "Refunds take 5 days.");
  });

  test("ignores chunks made only of control characters", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", "\u0000\u0000\f\u0007"),
        chunk("doc-b", "Refunds take 5 days."),
      ],
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "How long do refunds take?" }), res);

    assert.deepEqual((captured.body as { sources: unknown[] }).sources, [
      { documentId: "doc-b", snippet: "Refunds take 5 days." },
    ]);
    assert.equal(calls.generateAnswer[0][1], "Refunds take 5 days.");
  });

  test("accepts a query with a control character next to visible text", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "refund\u0007 policy" }), res);

    assert.equal(captured.statusCode, 200);
    assert.equal(calls.embedText.length, 1);
  });

  test("does not call the model when every retrieved chunk is blank", async () => {
    const { deps, calls } = fakeDeps({ findRelevantChunks: async () => [chunk("doc-a", "   ")] });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "What is our refund policy?" }), res);

    assert.deepEqual(captured.body, { answer: NO_CONTEXT_ANSWER, sources: [] });
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("trims whitespace before embedding and generating", async () => {
    const { deps, calls } = fakeDeps();
    const { res } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "  hello  \n" }), res);

    assert.deepEqual(calls.embedText, ["hello"]);
    assert.equal(calls.generateAnswer[0][0], "hello");
  });

  test("accepts a query that contains a zero-width space next to visible text", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "\u200bhello" }), res);

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(calls.embedText, ["hello"]);
  });

  test("removes soft hyphens, zero-width spaces and BOMs before embedding and generating", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(
      mockRequest({ query: "\ufeffHow long do re\u00adfunds take?\u200b " }),
      res
    );

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(calls.embedText, ["How long do refunds take?"]);
    assert.equal(calls.generateAnswer[0][0], "How long do refunds take?");
  });

  test("keeps zero-width joiners, which change how emoji render", async () => {
    const { deps, calls } = fakeDeps();
    const { res } = mockResponse();
    const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";

    await createChatHandler(deps)(mockRequest({ query: `what does ${family} mean?` }), res);

    assert.deepEqual(calls.embedText, [`what does ${family} mean?`]);
  });

  for (const [label, body] of [
    ["missing body", undefined],
    ["missing query", {}],
    ["null query", { query: null }],
    ["empty query", { query: "" }],
    ["whitespace-only query", { query: "   \t\n" }],
    ["query of only zero-width spaces", { query: "\u200b\u200b" }],
    ["query of only invisible format characters", { query: " \u00ad\u2060\u200d " }],
    ["query of only control characters", { query: "\u0000\u0007\u001b\u007f" }],
  ] as const) {
    test(`rejects ${label} with 400`, async () => {
      const { deps, calls } = fakeDeps();
      const { res, captured } = mockResponse();

      await createChatHandler(deps)(mockRequest(body), res);

      assert.equal(captured.statusCode, 400);
      assert.deepEqual(captured.body, { error: "query is required" });
      assert.equal(calls.embedText.length, 0, "services must not be called");
    });
  }

  for (const [label, body] of [
    ["an array", ["hello"]],
    ["an array of request objects", [{ query: "hello" }]],
    ["a string", "hello"],
    ["null", null],
  ] as const) {
    test(`rejects a body that is ${label} with 400`, async () => {
      const { deps, calls } = fakeDeps();
      const { res, captured } = mockResponse();

      await createChatHandler(deps)(mockRequest(body), res);

      assert.equal(captured.statusCode, 400);
      assert.deepEqual(captured.body, { error: "request body must be a JSON object" });
      assert.equal(calls.embedText.length, 0, "services must not be called");
    });
  }

  for (const [label, query] of [
    ["number", 42],
    ["array", ["hello"]],
    ["object", { text: "hello" }],
    ["boolean", true],
  ] as const) {
    test(`rejects a ${label} query with a type error`, async () => {
      const { deps, calls } = fakeDeps();
      const { res, captured } = mockResponse();

      await createChatHandler(deps)(mockRequest({ query }), res);

      assert.equal(captured.statusCode, 400);
      assert.deepEqual(captured.body, { error: "query must be a string" });
      assert.equal(calls.embedText.length, 0, "services must not be called");
    });
  }

  for (const [label, query] of [
    ["a lone high surrogate", "what does \uD83D mean?"],
    ["a lone low surrogate", "\uDE00 refunds"],
    ["a surrogate pair in the wrong order", "refunds \uDE00\uD83D"],
  ] as const) {
    test(`rejects a query with ${label} with 400`, async () => {
      const { deps, calls } = fakeDeps();
      const { res, captured } = mockResponse();

      await createChatHandler(deps)(mockRequest({ query }), res);

      assert.equal(captured.statusCode, 400);
      assert.deepEqual(captured.body, { error: "query must be valid Unicode text" });
      assert.equal(calls.embedText.length, 0, "services must not be called");
    });
  }

  test("accepts a query with an emoji written as a surrogate pair", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "what does \uD83D\uDE00 mean?" }), res);

    assert.equal(captured.statusCode, 200);
    assert.deepEqual(calls.embedText, ["what does \u{1F600} mean?"]);
  });

  test("accepts a query of exactly MAX_QUERY_LENGTH characters", async () => {
    const { deps } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "a".repeat(MAX_QUERY_LENGTH) }), res);

    assert.equal(captured.statusCode, 200);
  });

  test("the frontend enforces the same MAX_QUERY_LENGTH as the API", () => {
    // The chat input caps questions at frontend/src/api.ts's copy of this
    // limit. If the two drift apart, users either get a 400 for a question
    // the UI accepted or can't type a question the API would accept.
    const frontendApi = readFileSync(join(__dirname, "../../frontend/src/api.ts"), "utf8");
    const match = frontendApi.match(/export const MAX_QUERY_LENGTH = (\d+);/);
    assert.ok(match, "frontend/src/api.ts should export MAX_QUERY_LENGTH");
    assert.equal(Number(match[1]), MAX_QUERY_LENGTH);
  });

  test("rejects a query longer than MAX_QUERY_LENGTH with 400", async () => {
    const { deps, calls } = fakeDeps();
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(
      mockRequest({ query: "a".repeat(MAX_QUERY_LENGTH + 1) }),
      res
    );

    assert.equal(captured.statusCode, 400);
    assert.deepEqual(captured.body, {
      error: `query must be at most ${MAX_QUERY_LENGTH} characters (got ${MAX_QUERY_LENGTH + 1})`,
    });
    assert.equal(calls.embedText.length, 0);
  });

  test("reports the length of the trimmed query, not the raw one", async () => {
    const { deps } = fakeDeps();
    const { res, captured } = mockResponse();
    const query = "a".repeat(MAX_QUERY_LENGTH + 5);

    await createChatHandler(deps)(mockRequest({ query: `  ${query}\n` }), res);

    assert.equal(captured.statusCode, 400);
    assert.match(
      (captured.body as { error: string }).error,
      new RegExp(`\\(got ${MAX_QUERY_LENGTH + 5}\\)$`)
    );
  });

  test("returns 502 when an upstream service fails", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps } = fakeDeps({
      findRelevantChunks: async () => {
        throw new Error("connection refused");
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 502);
    assert.deepEqual(captured.body, {
      error: "Failed to generate an answer. Please try again later.",
    });
    assert.equal(captured.headers["retry-after"], undefined);
  });

  test("returns 503 with Retry-After when Bedrock throttles the request", async (t) => {
    t.mock.method(console, "error", () => {});
    const throttled = Object.assign(new Error("Too many requests"), {
      name: "ThrottlingException",
      $metadata: { httpStatusCode: 429 },
    });
    const { deps } = fakeDeps({
      generateAnswer: async () => {
        throw throttled;
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.deepEqual(captured.body, {
      error: "The assistant is busy right now. Please try again in a few seconds.",
    });
  });

  test("returns 503 with Retry-After when Postgres has no free connections", async (t) => {
    t.mock.method(console, "error", () => {});
    const tooManyClients = Object.assign(new Error("sorry, too many clients already"), {
      code: "53300",
    });
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw tooManyClients;
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.deepEqual(captured.body, {
      error: "The assistant is busy right now. Please try again in a few seconds.",
    });
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 503 with Retry-After when the connection pool has no free connection", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw new Error(POOL_EXHAUSTED_MESSAGE);
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 503 with Retry-After when Postgres drops the connection mid-query", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw new Error(CONNECTION_DROPPED_MESSAGE);
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 503 with Retry-After when the Postgres connection is reset mid-query", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw Object.assign(new Error("read ECONNRESET"), { code: CONNECTION_RESET_CODE });
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 503 with Retry-After when the query is written to a closed Postgres connection", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw Object.assign(new Error("write EPIPE"), { code: BROKEN_PIPE_CODE });
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 503);
    assert.equal(captured.headers["retry-after"], String(THROTTLED_RETRY_AFTER_SECONDS));
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 504 when the Bedrock model times out", async (t) => {
    t.mock.method(console, "error", () => {});
    const timedOut = Object.assign(new Error("Model has timed out"), {
      name: "ModelTimeoutException",
      $metadata: { httpStatusCode: 408 },
    });
    const { deps } = fakeDeps({
      generateAnswer: async () => {
        throw timedOut;
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 504);
    assert.deepEqual(captured.body, {
      error: "The assistant took too long to answer. Please try again.",
    });
    assert.equal(captured.headers["retry-after"], undefined);
  });
  test("returns 504 when the Postgres query times out", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw new Error(DB_QUERY_TIMEOUT_MESSAGE);
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 504);
    assert.deepEqual(captured.body, {
      error: "The assistant took too long to answer. Please try again.",
    });
    assert.equal(captured.headers["retry-after"], undefined);
    assert.equal(calls.generateAnswer.length, 0);
  });

  test("returns 504 when Postgres cancels the search at its statement_timeout", async (t) => {
    t.mock.method(console, "error", () => {});
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => {
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: QUERY_CANCELED_CODE,
        });
      },
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "anything" }), res);

    assert.equal(captured.statusCode, 504);
    assert.deepEqual(captured.body, {
      error: "The assistant took too long to answer. Please try again.",
    });
    assert.equal(captured.headers["retry-after"], undefined);
    assert.equal(calls.generateAnswer.length, 0);
  });
});

describe("isDatabaseTimeoutError", () => {
  test("recognises a Postgres query that ran past query_timeout", () => {
    assert.equal(isDatabaseTimeoutError(new Error(DB_QUERY_TIMEOUT_MESSAGE)), true);
    assert.equal(isDatabaseTimeoutError(new Error("Query read timeout")), true);
  });

  test("recognises a query cancelled by the server's statement_timeout (57014)", () => {
    const err = Object.assign(new Error("canceling statement due to statement timeout"), {
      code: QUERY_CANCELED_CODE,
    });
    assert.equal(isDatabaseTimeoutError(err), true);
    assert.equal(isDatabaseTimeoutError({ code: "57014" }), true);
  });

  test("does not treat other SQLSTATEs as a query timeout", () => {
    assert.equal(isDatabaseTimeoutError({ code: "57P01" }), false);
    assert.equal(isDatabaseTimeoutError({ code: "53300" }), false);
    assert.equal(isDatabaseTimeoutError({ code: 57014 }), false);
  });

  test("does not treat other failures as a query timeout", () => {
    assert.equal(isDatabaseTimeoutError(new Error("Connection terminated due to connection timeout")), false);
    assert.equal(isDatabaseTimeoutError(new Error(POOL_EXHAUSTED_MESSAGE)), false);
    assert.equal(isDatabaseTimeoutError({ name: "ModelTimeoutException" }), false);
    assert.equal(isDatabaseTimeoutError(null), false);
    assert.equal(isDatabaseTimeoutError("Query read timeout"), false);
  });
});

describe("isModelTimeoutError", () => {
  test("recognises ModelTimeoutException by name or HTTP status 408", () => {
    assert.equal(isModelTimeoutError(Object.assign(new Error("too slow"), { name: "ModelTimeoutException" })), true);
    assert.equal(isModelTimeoutError({ name: "UnknownError", $metadata: { httpStatusCode: 408 } }), true);
  });

  test("recognises our own Bedrock call timeout", () => {
    assert.equal(isModelTimeoutError(new BedrockTimeoutError("model-x", 100)), true);
  });

  test("does not treat other failures as a model timeout", () => {
    assert.equal(isModelTimeoutError({ name: "ThrottlingException", $metadata: { httpStatusCode: 429 } }), false);
    assert.equal(isModelTimeoutError(new Error("Query read timeout")), false);
    assert.equal(isModelTimeoutError(null), false);
    assert.equal(isModelTimeoutError("ModelTimeoutException"), false);
  });
});

describe("isThrottlingError", () => {
  test("recognises ThrottlingException by name", () => {
    assert.equal(isThrottlingError(Object.assign(new Error("slow down"), { name: "ThrottlingException" })), true);
  });

  test("recognises a model that is not ready yet by name", () => {
    assert.equal(isThrottlingError(Object.assign(new Error("loading"), { name: "ModelNotReadyException" })), true);
  });

  test("recognises a service quota error by name, even though Bedrock sends it as a 400", () => {
    assert.equal(
      isThrottlingError({ name: "ServiceQuotaExceededException", $metadata: { httpStatusCode: 400 } }),
      true
    );
  });

  test("recognises any SDK error with HTTP status 429", () => {
    assert.equal(isThrottlingError({ name: "ServiceQuotaExceededException", $metadata: { httpStatusCode: 429 } }), true);
  });

  test("recognises Bedrock being temporarily unavailable (503)", () => {
    assert.equal(isThrottlingError(Object.assign(new Error("try later"), { name: "ServiceUnavailableException" })), true);
    assert.equal(isThrottlingError({ name: "UnknownError", $metadata: { httpStatusCode: 503 } }), true);
  });

  test("does not treat other failures as throttling", () => {
    assert.equal(isThrottlingError({ name: "InternalServerException", $metadata: { httpStatusCode: 500 } }), false);
    assert.equal(isThrottlingError(new Error("connection refused")), false);
    assert.equal(isThrottlingError({ name: "ValidationException", $metadata: { httpStatusCode: 400 } }), false);
    assert.equal(isThrottlingError(null), false);
    assert.equal(isThrottlingError("ThrottlingException"), false);
  });
});

describe("isTemporaryDatabaseError", () => {
  test("recognises Postgres running out of connections (53300)", () => {
    assert.equal(
      isTemporaryDatabaseError(Object.assign(new Error("sorry, too many clients already"), { code: "53300" })),
      true
    );
  });

  test("recognises Postgres starting up or shutting down (57P03)", () => {
    assert.equal(
      isTemporaryDatabaseError(Object.assign(new Error("the database system is starting up"), { code: "57P03" })),
      true
    );
  });

  test("recognises a connection terminated by a server restart or failover (57P01)", () => {
    assert.equal(
      isTemporaryDatabaseError(
        Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" })
      ),
      true
    );
  });

  test("recognises a connection terminated while Postgres recovers from a crash (57P02)", () => {
    assert.equal(
      isTemporaryDatabaseError(
        Object.assign(new Error("terminating connection because of crash of another server process"), {
          code: "57P02",
        })
      ),
      true
    );
  });

  test("recognises a connection closed at the server's idle_session_timeout (57P05)", () => {
    assert.equal(
      isTemporaryDatabaseError(
        Object.assign(new Error("terminating connection due to idle-session timeout"), {
          code: "57P05",
        })
      ),
      true
    );
  });

  test("recognises a full connection pool that had no free connection in time", () => {
    assert.equal(isTemporaryDatabaseError(new Error(POOL_EXHAUSTED_MESSAGE)), true);
    assert.equal(isTemporaryDatabaseError(new Error("timeout exceeded when trying to connect")), true);
  });

  test("recognises a connection the server dropped mid-query without a SQLSTATE", () => {
    assert.equal(isTemporaryDatabaseError(new Error(CONNECTION_DROPPED_MESSAGE)), true);
    assert.equal(isTemporaryDatabaseError(new Error("Connection terminated unexpectedly")), true);
  });

  test("recognises a connection reset mid-query (ECONNRESET)", () => {
    assert.equal(
      isTemporaryDatabaseError(Object.assign(new Error("read ECONNRESET"), { code: CONNECTION_RESET_CODE })),
      true
    );
    assert.equal(isTemporaryDatabaseError({ code: "ECONNRESET" }), true);
  });

  test("recognises a query written to a connection that was already closed (EPIPE)", () => {
    assert.equal(
      isTemporaryDatabaseError(Object.assign(new Error("write EPIPE"), { code: BROKEN_PIPE_CODE })),
      true
    );
    assert.equal(isTemporaryDatabaseError({ code: "EPIPE" }), true);
  });

  test("does not treat our own shutdown as a dropped connection", () => {
    assert.equal(isTemporaryDatabaseError(new Error("Connection terminated")), false);
  });

  test("does not treat an unreachable database as a full pool", () => {
    assert.equal(
      isTemporaryDatabaseError(new Error("Connection terminated due to connection timeout")),
      false
    );
    assert.equal(isTemporaryDatabaseError({ message: "timeout exceeded" }), false);
  });

  test("does not treat other database or network failures as temporary", () => {
    // 42P01: undefined_table, e.g. schema.sql was never run.
    assert.equal(isTemporaryDatabaseError({ code: "42P01" }), false);
    // 57014: query_canceled, a statement_timeout, which is a 504 instead.
    assert.equal(isTemporaryDatabaseError({ code: "57014" }), false);
    assert.equal(isTemporaryDatabaseError({ code: "ECONNREFUSED" }), false);
    assert.equal(isTemporaryDatabaseError({ code: 53300 }), false);
    assert.equal(isTemporaryDatabaseError(new Error("Query read timeout")), false);
    assert.equal(isTemporaryDatabaseError(null), false);
    assert.equal(isTemporaryDatabaseError("53300"), false);
  });
});

describe("buildSnippet", () => {
  test("drops soft hyphens, zero-width spaces and byte order marks", () => {
    assert.equal(
      buildSnippet("\uFEFFRe\u00ADfunds are\u200B pro\u200Bcessed in 5 days."),
      "Refunds are processed in 5 days."
    );
  });

  test("keeps the zero-width joiner inside an emoji sequence", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    assert.equal(buildSnippet(`Family plan ${family}`), `Family plan ${family}`);
  });

  test("invisible characters don't count toward the length limit", () => {
    const word = "ab\u00AD".repeat(SNIPPET_LENGTH / 2);
    assert.equal(buildSnippet(word), "ab".repeat(SNIPPET_LENGTH / 2));
  });

  test("returns short content unchanged", () => {
    assert.equal(buildSnippet("Refunds take 5 days."), "Refunds take 5 days.");
  });

  test("does not add an ellipsis when content is exactly the limit", () => {
    const content = "a".repeat(SNIPPET_LENGTH);
    assert.equal(buildSnippet(content), content);
  });

  test("truncates long content and marks it with an ellipsis", () => {
    assert.equal(buildSnippet("a".repeat(SNIPPET_LENGTH + 1)), `${"a".repeat(SNIPPET_LENGTH)}…`);
  });

  test("collapses line breaks and indentation into single spaces", () => {
    assert.equal(
      buildSnippet("  Refund policy\n\n\tRefunds take\r\n5 days.  "),
      "Refund policy Refunds take 5 days."
    );
  });

  test("never splits a surrogate pair when truncating", () => {
    const snippet = buildSnippet("😀".repeat(10), 3);
    assert.equal(snippet, "😀😀😀…");
    assert.ok(snippet.isWellFormed());
  });

  test("drops trailing whitespace before the ellipsis", () => {
    assert.equal(buildSnippet("abc def", 4), "abc…");
  });

  test("ends the snippet at a word boundary instead of mid-word", () => {
    assert.equal(buildSnippet("Refunds are processed within five days", 14), "Refunds are…");
  });

  test("keeps the hard cut when the last space is too far back", () => {
    assert.equal(buildSnippet("See https://example.com/a/very/long/path", 20), "See https://example.…");
  });

  test("drops a comma or dash left at the end of the cut before the ellipsis", () => {
    assert.equal(buildSnippet("Refunds are processed, usually", 22), "Refunds are processed…");
    assert.equal(buildSnippet("Step one — then two", 10), "Step one…");
  });

  test("keeps sentence-ending punctuation before the ellipsis", () => {
    assert.equal(buildSnippet("It works. Then more", 9), "It works.…");
  });

  test("keeps a cut that already falls between words", () => {
    assert.equal(buildSnippet("Refunds are processed", 11), "Refunds are…");
  });
});

describe("dedupeChunks", () => {
  test("keeps the first copy of a chunk repeated within the same document", () => {
    const first = chunk("doc-a", "Refunds take 5 days.");
    const result = dedupeChunks([
      first,
      chunk("doc-b", "Other text."),
      chunk("doc-a", "  Refunds   take 5 days.\n"),
    ]);
    assert.deepEqual(result.map((c) => c.documentId), ["doc-a", "doc-b"]);
    assert.equal(result[0], first);
  });

  test("treats copies that differ only in soft hyphens, zero-width spaces or BOMs as repeats", () => {
    const first = chunk("doc-a", "Refunds take five business days.");
    const result = dedupeChunks([
      first,
      chunk("doc-a", "\uFEFFRe\u00ADfunds take five\u200B business days."),
    ]);
    assert.deepEqual(result, [first]);
  });

  test("keeps identical text that comes from different documents", () => {
    const result = dedupeChunks([chunk("doc-a", "Same."), chunk("doc-b", "Same.")]);
    assert.equal(result.length, 2);
  });

  test("the handler sends duplicated chunks to the model and sources only once", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", "Refunds take 5 days."),
        chunk("doc-a", "Refunds take 5 days."),
      ],
    });
    const { res, captured } = mockResponse();

    await createChatHandler(deps)(mockRequest({ query: "refunds?" }), res);

    assert.equal(calls.generateAnswer[0][1], "Refunds take 5 days.");
    assert.equal((captured.body as { sources: unknown[] }).sources.length, 1);
  });
});

describe("buildSources", () => {
  const header = "Employee Handbook, section 4: Leave. ".repeat(5);

  test("lists one source per chunk, in retrieval order", () => {
    assert.deepEqual(buildSources([chunk("doc-a", "First."), chunk("doc-b", "Second.")]), [
      { documentId: "doc-a", snippet: "First." },
      { documentId: "doc-b", snippet: "Second." },
    ]);
  });

  test("keeps only the first of two chunks from one document with the same snippet", () => {
    const sources = buildSources([
      chunk("doc-a", `${header}Annual leave is 20 days.`),
      chunk("doc-a", `${header}Sick leave is 10 days.`),
    ]);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].snippet, buildSnippet(`${header}Annual leave is 20 days.`));
  });

  test("keeps the same snippet when it comes from different documents", () => {
    const sources = buildSources([chunk("doc-a", "Same text."), chunk("doc-b", "Same text.")]);
    assert.deepEqual(
      sources.map((s) => s.documentId),
      ["doc-a", "doc-b"]
    );
  });

  test("the handler still sends both chunks to the model", async () => {
    const { deps, calls } = fakeDeps({
      findRelevantChunks: async () => [
        chunk("doc-a", `${header}Annual leave is 20 days.`),
        chunk("doc-a", `${header}Sick leave is 10 days.`),
      ],
    });
    const { res, captured } = mockResponse();
    await createChatHandler(deps)(mockRequest({ query: "How much leave do I get?" }), res);

    assert.equal(captured.statusCode, 200);
    assert.equal((captured.body as { sources: unknown[] }).sources.length, 1);
    const [, context] = calls.generateAnswer[0];
    assert.match(context, /Annual leave is 20 days\./);
    assert.match(context, /Sick leave is 10 days\./);
  });
});

describe("prepareChunkForContext", () => {
  test("trims the chunk", () => {
    assert.equal(prepareChunkForContext("\n  Refunds take 5 days.\n\n"), "Refunds take 5 days.");
  });

  test("rewrites every line made only of ---, keeping surrounding spaces", () => {
    assert.equal(
      prepareChunkForContext("---\ntitle: Refunds\n---\nBody\n  ---  \nEnd"),
      "- - -\ntitle: Refunds\n- - -\nBody\n  - - -  \nEnd"
    );
  });

  test("also rewrites --- lines that end with CRLF, keeping the line endings", () => {
    assert.equal(
      prepareChunkForContext("---\r\ntitle: Refunds\r\n--- \r\nBody"),
      "- - -\r\ntitle: Refunds\r\n- - - \r\nBody"
    );
  });

  test("leaves --- inside text and longer dash runs alone", () => {
    const text = "Pages 1---3\n----\na --- b";
    assert.equal(prepareChunkForContext(text), text);
  });
});
