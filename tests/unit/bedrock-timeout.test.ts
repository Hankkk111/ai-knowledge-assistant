import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type Http2Server,
  type Http2ServerRequest,
  type Http2ServerResponse,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import {
  ANSWER_TIMEOUT_MS,
  BedrockTimeoutError,
  EMBEDDING_TIMEOUT_MS,
  invokeModel,
} from "../../src/services/bedrockClient";
import { readLambdaTimeoutMs } from "./helpers/lambdaTimeout";

// A real SDK client pointed at a local server (HTTP/2, the Bedrock client's
// default), so these tests cover how the
// SDK itself behaves when it is aborted.
let respond: (req: Http2ServerRequest, res: Http2ServerResponse) => void;
let server: Http2Server;
let client: BedrockRuntimeClient;

before(async () => {
  server = createServer((req, res) => respond(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  client = new BedrockRuntimeClient({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    maxAttempts: 1,
  });
});

after(() => {
  client.destroy();
  server.close();
});

const command = () => new InvokeModelCommand({ modelId: "model-x", body: "{}" });

describe("invokeModel", () => {
  test("gives up on a call that never gets a response", async () => {
    respond = () => {};

    await assert.rejects(invokeModel(command(), 100, client), (err: Error) => {
      assert.ok(err instanceof BedrockTimeoutError);
      assert.equal(err.message, "Bedrock did not respond within 100 ms for model-x");
      return true;
    });
  });

  test("gives up on a response whose body stalls", async () => {
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":');
    };

    await assert.rejects(invokeModel(command(), 100, client), BedrockTimeoutError);
  });

  test("returns a response that arrives in time", async () => {
    respond = (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end('{"ok":true}');
    };

    const { body } = await invokeModel(command(), 5_000, client);
    assert.equal(new TextDecoder().decode(body), '{"ok":true}');
  });

  test("passes on an error response instead of reporting a timeout", async () => {
    respond = (_req, res) => {
      res.writeHead(429, { "x-amzn-errortype": "ThrottlingException" });
      res.end('{"message":"slow down"}');
    };

    await assert.rejects(invokeModel(command(), 5_000, client), { name: "ThrottlingException" });
  });
});

// Read from infra/lambda.tf, so lowering the Lambda timeout there without
// also lowering these limits fails here instead of in production, where API
// Gateway would answer a slow question with its own generic error.
test("both Bedrock limits together fit in the Lambda timeout from infra/lambda.tf", () => {
  const lambdaTimeoutMs = readLambdaTimeoutMs();
  assert.ok(
    EMBEDDING_TIMEOUT_MS + ANSWER_TIMEOUT_MS < lambdaTimeoutMs,
    `${EMBEDDING_TIMEOUT_MS} + ${ANSWER_TIMEOUT_MS} ms must be under the ${lambdaTimeoutMs} ms Lambda timeout`
  );
});
