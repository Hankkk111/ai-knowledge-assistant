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
