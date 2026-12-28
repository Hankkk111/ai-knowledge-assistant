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

// schema.sql is documented as safe to run more than once (the README has it
// piped into psql after every pull). A new CREATE without IF NOT EXISTS would
// fail with "already exists" on any database set up earlier, and psql would
// carry on past the error, so the later statements could silently be skipped.
test("every CREATE statement in schema.sql uses IF NOT EXISTS", () => {
  const schema = readFileSync(join(__dirname, "../../src/db/schema.sql"), "utf8");
  // Ignore comments, which mention CREATE INDEX in prose.
  const sql = schema.replace(/--.*$/gm, "");
  const creates = sql.match(/\bCREATE\s+(?:UNIQUE\s+)?\w+\b[^;]*/gi) ?? [];

  assert.ok(creates.length > 0, "src/db/schema.sql no longer contains any CREATE statement");
  for (const statement of creates) {
    assert.match(
      statement,
      // CREATE OR REPLACE (e.g. for a function) is idempotent too.
      /^CREATE\s+(?:OR\s+REPLACE\b|(?:UNIQUE\s+)?\w+\s+IF\s+NOT\s+EXISTS\b)/i,
      `not idempotent: ${statement.split("\n")[0].trim()}`
    );
  }
});
