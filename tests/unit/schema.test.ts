import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EMBEDDING_DIMENSIONS } from "../../src/services/embedding";

// The embedding column's size is fixed in schema.sql, separately from the
// dimensions requested from Titan in src/services/embedding.ts. If one is
// changed without the other, nothing fails until a real question reaches
// pgvector, which then rejects the similarity query with "different vector
// dimensions" and every /chat request answers 502.
test("schema.sql embedding column matches EMBEDDING_DIMENSIONS", () => {
  const schema = readFileSync(join(__dirname, "../../src/db/schema.sql"), "utf8");
  const match = /^\s*embedding\s+vector\((\d+)\)/m.exec(schema);

  assert.ok(match, "src/db/schema.sql no longer declares an `embedding vector(N)` column");
  assert.equal(Number(match[1]), EMBEDDING_DIMENSIONS);
});
