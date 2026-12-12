import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_QUERY_LENGTH } from "../../src/handlers/chat";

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
