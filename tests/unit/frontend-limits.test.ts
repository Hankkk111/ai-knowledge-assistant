import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_QUERY_LENGTH } from "../../src/handlers/chat";
import { readLambdaTimeoutMs } from "./helpers/lambdaTimeout";

// The frontend is a separate package and keeps its own copy of the query
// limit (it sets the input's maxLength). If the two drift apart, either the
// UI stops users short of what the API accepts, or it lets them type a
// question the API then rejects with a 400. Read the frontend's constant
// from source, since the backend cannot import the Vite package.
test("frontend MAX_QUERY_LENGTH matches the API's limit", () => {
  const source = readFileSync(join(__dirname, "../../frontend/src/api.ts"), "utf8");
  const match = /export const MAX_QUERY_LENGTH\s*=\s*([\d_]+);/.exec(source);

  assert.ok(match, "frontend/src/api.ts no longer exports a numeric MAX_QUERY_LENGTH");
  assert.equal(Number(match[1].replace(/_/g, "")), MAX_QUERY_LENGTH);
});

// The frontend gives up on /chat after REQUEST_TIMEOUT_MS. If that were
// shorter than the Lambda timeout, a slow but successful answer would be
// abandoned in the UI with a timeout message while the API was still
// working on it (and still paying for the Bedrock call).
test("frontend REQUEST_TIMEOUT_MS outlasts the Lambda timeout", () => {
  const source = readFileSync(join(__dirname, "../../frontend/src/api.ts"), "utf8");
  const match = /export const REQUEST_TIMEOUT_MS\s*=\s*([\d_]+);/.exec(source);

  assert.ok(match, "frontend/src/api.ts no longer exports a numeric REQUEST_TIMEOUT_MS");
  const requestTimeoutMs = Number(match[1].replace(/_/g, ""));
  const lambdaTimeoutMs = readLambdaTimeoutMs();
  assert.ok(
    requestTimeoutMs > lambdaTimeoutMs,
    `REQUEST_TIMEOUT_MS (${requestTimeoutMs} ms) must be longer than the ${lambdaTimeoutMs} ms Lambda timeout`
  );
});
