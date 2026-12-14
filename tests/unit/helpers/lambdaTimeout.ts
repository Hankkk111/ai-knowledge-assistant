import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reads the API Lambda's `timeout` (in seconds) from infra/lambda.tf and
 * returns it in milliseconds, so tests that budget time against it follow
 * the Terraform config instead of a copy of the number that can go stale.
 */
export function readLambdaTimeoutMs(): number {
  const tf = readFileSync(join(__dirname, "../../../infra/lambda.tf"), "utf8");
  const match = /^\s*timeout\s*=\s*(\d+)\s*$/m.exec(tf);
  if (!match) {
    throw new Error("infra/lambda.tf no longer sets a numeric Lambda timeout");
  }
  return Number(match[1]) * 1000;
}
