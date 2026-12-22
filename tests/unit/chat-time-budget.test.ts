import { afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { DB_CONNECTION_TIMEOUT_MS, DB_QUERY_TIMEOUT_MS } from "../../src/db/client";
import {
  answerTimeoutMs,
  CHAT_TIME_BUDGET_MS,
  createChatHandler,
  MIN_ANSWER_TIMEOUT_MS,
  TIMEOUT_ERROR_MESSAGE,
} from "../../src/handlers/chat";
import { generateAnswer } from "../../src/services/bedrock";
import {
  ANSWER_TIMEOUT_MS,
  bedrockClient,
  BedrockTimeoutError,
  EMBEDDING_TIMEOUT_MS,
} from "../../src/services/bedrockClient";
import { readLambdaTimeoutMs } from "./helpers/lambdaTimeout";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

// Runs one question through the handler with a clock that only moves when a
// step "takes" time, and returns the timeout passed to generateAnswer.
async function answerTimeoutAfter(embeddingMs: number, searchMs: number): Promise<number> {
  mock.timers.enable({ apis: ["Date"] });
  let received: number | undefined;
  const handler = createChatHandler({
    embedText: async () => {
      mock.timers.tick(embeddingMs);
      return [0.1];
    },
    findRelevantChunks: async () => {
      mock.timers.tick(searchMs);
      return [{ id: "1", documentId: "a", content: "Refunds.", embedding: [], metadata: {} }];
    },
    generateAnswer: async (_query, _context, timeoutMs) => {
      received = timeoutMs;
      return "Yes.";
    },
  });
  await handler(
    { body: { query: "refunds?" } } as Request,
    { json: () => undefined } as unknown as Response
  );
  assert.ok(received !== undefined, "generateAnswer was not given a timeout");
  return received;
}

describe("chat time budget", () => {
  test("gives the answer its full limit when the earlier steps were quick", async () => {
    assert.equal(await answerTimeoutAfter(200, 100), ANSWER_TIMEOUT_MS);
  });

  test("shortens the answer's limit after a slow embedding and search", async () => {
    assert.equal(await answerTimeoutAfter(4_000, 9_000), CHAT_TIME_BUDGET_MS - 13_000);
  });

  test("never returns a negative limit or more than ANSWER_TIMEOUT_MS", () => {
    assert.equal(answerTimeoutMs(CHAT_TIME_BUDGET_MS + 1), 0);
    assert.equal(answerTimeoutMs(-60_000), ANSWER_TIMEOUT_MS);
  });

  test("ends before the Lambda timeout from infra/lambda.tf", () => {
    assert.ok(CHAT_TIME_BUDGET_MS < readLambdaTimeoutMs());
  });

  test("leaves time for an answer after the slowest possible earlier steps", () => {
    const slowest = EMBEDDING_TIMEOUT_MS + DB_CONNECTION_TIMEOUT_MS + DB_QUERY_TIMEOUT_MS;
    assert.ok(answerTimeoutMs(slowest) >= 5_000);
  });

  test("answers 504 without calling the model when the budget is used up", async () => {
    mock.timers.enable({ apis: ["Date"] });
    mock.method(console, "error", () => undefined);
    let answerCalls = 0;
    const handler = createChatHandler({
      embedText: async () => [0.1],
      findRelevantChunks: async () => {
        mock.timers.tick(CHAT_TIME_BUDGET_MS - MIN_ANSWER_TIMEOUT_MS + 1);
        return [{ id: "1", documentId: "a", content: "Refunds.", embedding: [], metadata: {} }];
      },
      generateAnswer: async () => {
        answerCalls++;
        return "Yes.";
      },
    });
    let status: number | undefined;
    let body: unknown;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json(payload: unknown) {
        body = payload;
        return this;
      },
    };
    await handler({ body: { query: "refunds?" } } as Request, res as unknown as Response);
    assert.equal(answerCalls, 0);
    assert.equal(status, 504);
    assert.deepEqual(body, { error: TIMEOUT_ERROR_MESSAGE });
  });

  test("still calls the model with exactly MIN_ANSWER_TIMEOUT_MS left", async () => {
    assert.equal(
      await answerTimeoutAfter(0, CHAT_TIME_BUDGET_MS - MIN_ANSWER_TIMEOUT_MS),
      MIN_ANSWER_TIMEOUT_MS
    );
  });

  test("generateAnswer gives up after the timeout it is given", async () => {
    mock.method(
      bedrockClient,
      "send",
      (_command: unknown, { abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          // AbortSignal.timeout() doesn't keep the process alive by itself.
          const keepAlive = setTimeout(() => reject(new Error("not aborted")), 5_000);
          abortSignal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        })
    );

    await assert.rejects(generateAnswer("refunds?", "Refunds.", 20), BedrockTimeoutError);
  });
});
