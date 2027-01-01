import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DB_APPLICATION_NAME,
  DB_CONNECTION_TIMEOUT_MS,
  DB_QUERY_TIMEOUT_MS,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_DB_PORT,
  KNOWN_SSL_MODES,
  MAX_DB_POOL_MAX,
  buildPoolConfig,
  checkSslMode,
  pool,
  resolvePoolMax,
} from "../../src/db/client";

test("buildPoolConfig uses the local Docker defaults when nothing is set", () => {
  assert.deepEqual(buildPoolConfig({}), {
    host: "localhost",
    port: DEFAULT_DB_PORT,
    database: "ai_knowledge_assistant",
    user: "postgres",
    password: "postgres",
    connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
    query_timeout: DB_QUERY_TIMEOUT_MS,
    application_name: DB_APPLICATION_NAME,
    max: DEFAULT_DB_POOL_MAX,
  });
});

test("buildPoolConfig names the connections so they can be found in pg_stat_activity", () => {
  const config = buildPoolConfig({ DB_HOST: "db.internal", DB_USER: "app" });
  assert.equal(config.application_name, "ai-knowledge-assistant");
  // Postgres truncates application_name to NAMEDATALEN - 1 (63) bytes.
  assert.ok(Buffer.byteLength(config.application_name!) <= 63);
});

test("connection and query timeouts leave time to respond before the Lambda times out", () => {
  const config = buildPoolConfig({});
  const lambdaTimeoutMs = 30_000;

  assert.ok(config.connectionTimeoutMillis! > 0);
  assert.ok(config.query_timeout! > 0);
  assert.ok(config.connectionTimeoutMillis! + config.query_timeout! < lambdaTimeoutMs);
});

test("buildPoolConfig reads connection settings from the environment", () => {
  const config = buildPoolConfig({
    DB_HOST: "db.internal",
    DB_PORT: "5432",
    DB_NAME: "kb",
    DB_USER: "app",
    DB_PASSWORD: "secret",
  });

  assert.equal(config.host, "db.internal");
  assert.equal(config.port, 5432);
  assert.equal(config.database, "kb");
  assert.equal(config.user, "app");
  assert.equal(config.password, "secret");
});

test("buildPoolConfig falls back to the default port for invalid DB_PORT values and warns", () => {
  for (const value of ["abc", "0", "-1", "70000", "54.3", "0x1538", "1e3", "5432.0"]) {
    const warnings: string[] = [];
    const config = buildPoolConfig({ DB_PORT: value }, (message) => warnings.push(message));
    assert.equal(config.port, DEFAULT_DB_PORT, `DB_PORT=${value}`);
    assert.equal(warnings.length, 1, `DB_PORT=${value}`);
    assert.ok(warnings[0].startsWith(`Ignoring DB_PORT=${JSON.stringify(value)}`), warnings[0]);
    assert.ok(warnings[0].endsWith(`Using ${DEFAULT_DB_PORT}.`), warnings[0]);
  }
});

test("buildPoolConfig uses the default port without a warning when DB_PORT is blank", () => {
  const warnings: string[] = [];
  for (const value of ["", "  "]) {
    const config = buildPoolConfig({ DB_PORT: value }, (message) => warnings.push(message));
    assert.equal(config.port, DEFAULT_DB_PORT, `DB_PORT=${JSON.stringify(value)}`);
  }
  assert.deepEqual(warnings, []);
});

test("buildPoolConfig ignores surrounding whitespace in DB_PORT", () => {
  assert.equal(buildPoolConfig({ DB_PORT: " 5432 " }).port, 5432);
});

test("buildPoolConfig trims DB_HOST, DB_NAME and DB_USER and treats blank values as unset", () => {
  const trimmed = buildPoolConfig({ DB_HOST: " db.internal\n", DB_NAME: " kb ", DB_USER: "\tapp " });
  assert.equal(trimmed.host, "db.internal");
  assert.equal(trimmed.database, "kb");
  assert.equal(trimmed.user, "app");

  const blank = buildPoolConfig({ DB_HOST: "  ", DB_NAME: " ", DB_USER: "\t" });
  assert.equal(blank.host, "localhost");
  assert.equal(blank.database, "ai_knowledge_assistant");
  assert.equal(blank.user, "postgres");
});

test("buildPoolConfig keeps DB_PASSWORD exactly as given", () => {
  assert.equal(buildPoolConfig({ DB_PASSWORD: " pass word " }).password, " pass word ");
});

test("an idle client error on the pool is logged instead of crashing the process", (t) => {
  const logged = t.mock.method(console, "error", () => {});

  // Without an "error" listener this emit would throw.
  assert.doesNotThrow(() => pool.emit("error", new Error("connection terminated unexpectedly")));
  assert.equal(logged.mock.callCount(), 1);
});

test("checkSslMode accepts every PGSSLMODE value node-postgres understands", () => {
  const warnings: string[] = [];
  for (const mode of KNOWN_SSL_MODES) {
    checkSslMode({ PGSSLMODE: mode }, (m) => warnings.push(m));
  }
  assert.deepEqual(warnings, []);
});

test("checkSslMode stays quiet when PGSSLMODE is unset or blank", () => {
  const warnings: string[] = [];
  checkSslMode({}, (m) => warnings.push(m));
  checkSslMode({ PGSSLMODE: "" }, (m) => warnings.push(m));
  checkSslMode({ PGSSLMODE: "  " }, (m) => warnings.push(m));
  assert.deepEqual(warnings, []);
});

test("checkSslMode warns about a PGSSLMODE value pg would silently ignore", () => {
  for (const value of ["required", "REQUIRE", " require", "true", "allow"]) {
    const warnings: string[] = [];
    checkSslMode({ PGSSLMODE: value }, (m) => warnings.push(m));
    assert.equal(warnings.length, 1, value);
    assert.ok(warnings[0].includes(JSON.stringify(value)), warnings[0]);
    assert.ok(warnings[0].includes("without TLS"), warnings[0]);
  }
});

test("resolvePoolMax uses pg's default of 10 without a warning when DB_POOL_MAX is unset or blank", () => {
  const warnings: string[] = [];
  assert.equal(resolvePoolMax({}, (m) => warnings.push(m)), 10);
  assert.equal(resolvePoolMax({ DB_POOL_MAX: "" }, (m) => warnings.push(m)), 10);
  assert.equal(resolvePoolMax({ DB_POOL_MAX: "  " }, (m) => warnings.push(m)), 10);
  assert.deepEqual(warnings, []);
});

test("resolvePoolMax reads a whole number from 1 to MAX_DB_POOL_MAX", () => {
  assert.equal(resolvePoolMax({ DB_POOL_MAX: "1" }), 1);
  assert.equal(resolvePoolMax({ DB_POOL_MAX: " 4 " }), 4);
  assert.equal(resolvePoolMax({ DB_POOL_MAX: String(MAX_DB_POOL_MAX) }), MAX_DB_POOL_MAX);
});

test("resolvePoolMax ignores invalid DB_POOL_MAX values and warns", () => {
  for (const value of ["abc", "0", "-1", "2.5", "1e3", "0x10", String(MAX_DB_POOL_MAX + 1)]) {
    const warnings: string[] = [];
    assert.equal(resolvePoolMax({ DB_POOL_MAX: value }, (m) => warnings.push(m)), DEFAULT_DB_POOL_MAX, value);
    assert.equal(warnings.length, 1, value);
    assert.ok(warnings[0].startsWith(`Ignoring DB_POOL_MAX=${JSON.stringify(value)}`), warnings[0]);
    assert.ok(warnings[0].endsWith(`Using ${DEFAULT_DB_POOL_MAX}.`), warnings[0]);
  }
});

test("buildPoolConfig passes DB_POOL_MAX to the pool as max", () => {
  assert.equal(buildPoolConfig({ DB_POOL_MAX: "3" }).max, 3);
});
