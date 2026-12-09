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

export const pool = new Pool(buildPoolConfig());
pool.on("error", handleIdleClientError);
