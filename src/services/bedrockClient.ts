import {
  BedrockRuntimeClient,
  type InvokeModelCommand,
  type InvokeModelCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";

// Region the Bedrock models used by this app (Titan embeddings, Claude) are
// enabled in. Kept as the default so existing deployments are unaffected.
export const DEFAULT_BEDROCK_REGION = "us-east-1";

/**
 * Picks the region for Bedrock calls. `BEDROCK_REGION` overrides the default,
 * e.g. when model access is enabled in a different region than us-east-1.
 * Blank values are ignored so an empty variable can't produce an invalid
 * endpoint. The value is lowercased: region names are always lowercase, and
 * the region is part of the SigV4 signing scope, so `US-WEST-2` would make
 * every Bedrock call fail with a signature mismatch.
 */
export function resolveBedrockRegion(env: NodeJS.ProcessEnv = process.env): string {
  const region = env.BEDROCK_REGION?.trim().toLowerCase();
  return region ? region : DEFAULT_BEDROCK_REGION;
}

// Shared by the embedding and generation services so both always talk to the
// same region, and the SDK client (and its connection pool) is created once.
export const bedrockClient = new BedrockRuntimeClient({ region: resolveBedrockRegion() });

/**
 * How long to wait for the embedding and the answer, SDK retries included.
 * The SDK has no request timeout by default, so a stalled call would hang
 * /chat until the 30-second Lambda timeout (infra/lambda.tf) and API Gateway
 * would reply with its own generic error instead of the handler's JSON 504.
 * Together they stay below 30 seconds.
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
