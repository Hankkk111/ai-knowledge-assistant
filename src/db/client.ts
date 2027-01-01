import { Pool, type PoolConfig } from "pg";
import { readPortVariable } from "../port";

export const DEFAULT_DB_PORT = 5433;

/**
 * How long to wait for a new Postgres connection, and for a single query,
 * before failing. pg waits indefinitely by default, so an unreachable or
 * stalled database would hang /chat until the 30-second Lambda timeout
 * (infra/lambda.tf) and API Gateway would answer with a generic 503 instead
 * of the handler's JSON 502. Failing fast leaves time to report the error.
 */
export const DB_CONNECTION_TIMEOUT_MS = 5_000;
export const DB_QUERY_TIMEOUT_MS = 10_000;

/**
 * Sent to Postgres as application_name, so this API's connections can be
 * told apart from psql sessions and other clients in pg_stat_activity (and
 * in the server log, with %a in log_line_prefix). That is the first thing to
 * look at when Postgres reports "too many clients already" (53300), e.g.
 * while several Lambda instances each hold their own pool.
 */
export const DB_APPLICATION_NAME = "ai-knowledge-assistant";

/**
 * Most connections one pool opens, the same as pg's own default. Each Lambda
 * instance and the EC2 server hold a pool of their own, so on a small
 * database (e.g. a db.t4g.micro RDS instance allows about 80 connections) a
 * few of them can use up max_connections and make Postgres refuse every new
 * login with "too many clients already" (53300). DB_POOL_MAX lowers the cap.
 */
export const DEFAULT_DB_POOL_MAX = 10;
export const MAX_DB_POOL_MAX = 100;

/**
 * Reads the optional DB_POOL_MAX. Only a plain whole number from 1 to
 * MAX_DB_POOL_MAX is accepted; anything else ("abc", "0", "2.5", "500") is
 * ignored with a warning that names it, and DEFAULT_DB_POOL_MAX is used.
 * Passed to pg as is, "0" or "abc" would quietly become pg's default of 10
 * and "1e9" an effectively unlimited pool, so a typo would look like the
 * setting had no effect. Unset or blank is the normal case and is not
 * reported.
 */
export function resolvePoolMax(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn
): number {
  const raw = env.DB_POOL_MAX?.trim();
  if (!raw) return DEFAULT_DB_POOL_MAX;

  const max = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (max >= 1 && max <= MAX_DB_POOL_MAX) return max;

  warn(
    `Ignoring DB_POOL_MAX=${JSON.stringify(raw)}: it must be a whole number from 1 to ${MAX_DB_POOL_MAX}. Using ${DEFAULT_DB_POOL_MAX}.`
  );
  return DEFAULT_DB_POOL_MAX;
}

/**
 * PGSSLMODE values node-postgres understands. pg reads PGSSLMODE itself (the
 * pool config sets no `ssl`), but it matches the value exactly and treats
 * anything else as unset, so a typo such as `required` or `REQUIRE` quietly
 * connects without TLS, and a database that only accepts encrypted
 * connections (e.g. RDS with rds.force_ssl) then refuses every login with a
 * "no pg_hba.conf entry ... no encryption" error that does not mention the
 * setting.
 */
export const KNOWN_SSL_MODES = [
  "disable",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
  "no-verify",
] as const;

/**
 * Warns when PGSSLMODE is set to a value pg ignores (see KNOWN_SSL_MODES).
 * The value is not changed or passed on: pg still reads the environment
 * itself, so this only makes a misspelt setting visible at startup. Unset or
 * blank is the normal case and is not reported.
 */
export function checkSslMode(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn
): void {
  const raw = env.PGSSLMODE;
  if (raw === undefined || raw.trim() === "") return;
  if ((KNOWN_SSL_MODES as readonly string[]).includes(raw)) return;

  warn(
    `Ignoring PGSSLMODE=${JSON.stringify(raw)}: node-postgres only understands ${KNOWN_SSL_MODES.join(", ")} (lowercase, no spaces). Connecting without TLS.`
  );
}

/**
 * Builds the Postgres pool config from environment variables, falling back to
 * the local Docker defaults from the README. An invalid DB_PORT (anything but
 * a plain decimal integer in 1-65535, so also "0x1538" or "1e3") is ignored,
 * with a warning, instead of being passed to pg as NaN or as an unintended
 * port.
 * DB_HOST, DB_NAME and DB_USER are trimmed, and a blank value counts as
 * unset: a stray space from an .env file or a Terraform variable would
 * otherwise make pg look up " db.internal" (getaddrinfo ENOTFOUND) or log in
 * as a user that does not exist. DB_PASSWORD is passed through untouched,
 * since surrounding spaces can be part of a real password.
 * DB_POOL_MAX caps the number of connections (see resolvePoolMax).
 */
export function buildPoolConfig(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn
): PoolConfig {
  return {
    host: env.DB_HOST?.trim() || "localhost",
    port: readPortVariable(env, "DB_PORT", DEFAULT_DB_PORT, warn),
    database: env.DB_NAME?.trim() || "ai_knowledge_assistant",
    user: env.DB_USER?.trim() || "postgres",
    password: env.DB_PASSWORD || "postgres",
    connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
    query_timeout: DB_QUERY_TIMEOUT_MS,
    application_name: DB_APPLICATION_NAME,
    max: resolvePoolMax(env, warn),
  };
}

/**
 * Logs errors raised by idle pooled clients (e.g. Postgres restarting or the
 * network dropping a connection). pg emits these as an "error" event on the
 * pool; with no listener, Node treats it as an unhandled error and crashes
 * the whole process. The broken client is already removed from the pool, so
 * the next query simply opens a new connection.
 */
export function handleIdleClientError(err: Error): void {
  console.error("Unexpected error on idle Postgres client:", err);
}

checkSslMode();
export const pool = new Pool(buildPoolConfig());
pool.on("error", handleIdleClientError);
