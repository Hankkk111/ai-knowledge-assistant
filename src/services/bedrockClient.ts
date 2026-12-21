import {
  BedrockRuntimeClient,
  type InvokeModelCommand,
  type InvokeModelCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";

// Region the Bedrock models used by this app (Titan embeddings, Claude) are
// enabled in. Kept as the default so existing deployments are unaffected.
export const DEFAULT_BEDROCK_REGION = "us-east-1";

// Shape of an AWS region name: a two-letter area, one or more words and a
// number, e.g. us-east-1, ap-southeast-2 or us-gov-west-1.
const REGION_NAME = /^[a-z]{2}(-[a-z]+)+-\d+$/;

/**
 * Picks the region for Bedrock calls. `BEDROCK_REGION` overrides the default,
 * e.g. when model access is enabled in a different region than us-east-1.
 * Blank values are ignored so an empty variable can't produce an invalid
 * endpoint. The value is lowercased: region names are always lowercase, and
 * the region is part of the SigV4 signing scope, so `US-WEST-2` would make
 * every Bedrock call fail with a signature mismatch. A value that is not
 * shaped like a region name (e.g. `us_west_2`, `us-west`, or a full endpoint
 * URL) would only show up later as a DNS or endpoint error on every /chat
 * request, so it is ignored with a warning that names it, and the default is
 * used instead.
 */
export function resolveBedrockRegion(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn
): string {
  const raw = env.BEDROCK_REGION?.trim();
  if (!raw) return DEFAULT_BEDROCK_REGION;

  const region = raw.toLowerCase();
  if (REGION_NAME.test(region)) return region;

  warn(
    `Ignoring BEDROCK_REGION=${JSON.stringify(raw)}: it must be an AWS region name such as us-west-2. Using ${DEFAULT_BEDROCK_REGION}.`
  );
  return DEFAULT_BEDROCK_REGION;
}

// Shared by the embedding and generation services so both always talk to the
// same region, and the SDK client (and its connection pool) is created once.
export const bedrockClient = new BedrockRuntimeClient({ region: resolveBedrockRegion() });

/**
 * How long to wait for the embedding and the answer, SDK retries included.
 * The SDK has no request timeout by default, so a stalled call would hang
 * /chat until the 30-second Lambda timeout (infra/lambda.tf) and API Gateway
 * would reply with its own generic error instead of the handler's JSON 504.
 * Together they stay below 30 seconds. The database search in between can take
 * up to 15 seconds more, so /chat shortens the answer's limit when the earlier
 * steps were slow (see answerTimeoutMs in src/handlers/chat.ts).
 */
export const EMBEDDING_TIMEOUT_MS = 5_000;
export const ANSWER_TIMEOUT_MS = 22_000;

/** Thrown when a Bedrock call does not finish within its timeout. */
export class BedrockTimeoutError extends Error {
  constructor(modelId: string | undefined, timeoutMs: number) {
    super(`Bedrock did not respond within ${timeoutMs} ms for ${modelId}`);
    this.name = "BedrockTimeoutError";
  }
}

/**
 * Sends an InvokeModel command, aborting it and throwing BedrockTimeoutError
 * after `timeoutMs`. One abort signal covers the whole call, so the limit
 * applies to all of the SDK's retries together rather than to each attempt.
 */
export async function invokeModel(
  command: InvokeModelCommand,
  timeoutMs: number,
  client: BedrockRuntimeClient = bedrockClient
): Promise<InvokeModelCommandOutput> {
  const abortSignal = AbortSignal.timeout(timeoutMs);
  let response: InvokeModelCommandOutput;
  try {
    response = await client.send(command, { abortSignal });
  } catch (err) {
    // The SDK reports an abort as a generic AbortError. Any other error, e.g.
    // a throttling response that arrived just before the limit, is kept.
    if (abortSignal.aborted && err instanceof Error && /^(AbortError|TimeoutError)$/.test(err.name)) {
      throw new BedrockTimeoutError(command.input.modelId, timeoutMs);
    }
    throw err;
  }

  // When the abort hits while the body is still arriving, the SDK resolves
  // with the part received so far instead of rejecting.
  if (abortSignal.aborted) {
    throw new BedrockTimeoutError(command.input.modelId, timeoutMs);
  }
  return response;
}

/**
 * Decodes an InvokeModel response body into JSON. An empty or non-JSON body
 * (e.g. a throttled or truncated response) would otherwise surface as a bare
 * "Unexpected end of JSON input" SyntaxError with no hint of where it came
 * from, so name the model in the error instead.
 */
export function decodeJsonBody(body: Uint8Array | undefined, modelId: string): unknown {
  const text = body ? new TextDecoder().decode(body) : "";

  if (text.trim().length === 0) {
    throw new Error(`Bedrock returned an empty response body for ${modelId}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Bedrock returned a response body for ${modelId} that is not valid JSON`);
  }
}
