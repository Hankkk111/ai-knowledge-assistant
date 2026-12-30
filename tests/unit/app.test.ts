import { test, describe, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app, { isValidJson, MAX_ECHOED_PATH_LENGTH, truncatePath } from "../../src/app";
import { MAX_QUERY_LENGTH } from "../../src/handlers/chat";

let server: Server;
let baseUrl: string;

before(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function postChat(body: string) {
  return fetch(`${baseUrl}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe("app error handling", () => {
  test("GET /health returns ok", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });

  test("GET /health tells clients and proxies not to cache the result", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("responses do not advertise the framework in X-Powered-By", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.headers.get("x-powered-by"), null);
  });

  test("responses tell browsers not to sniff the content type, errors included", async () => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");

    const notFound = await fetch(`${baseUrl}/<script>alert(1)</script>`);
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get("x-content-type-options"), "nosniff");

    const badJson = await postChat("{");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get("x-content-type-options"), "nosniff");
  });

  test("malformed JSON body returns a 400 JSON error", async () => {
    const res = await postChat('{"query": "unterminated');
    assert.equal(res.status, 400);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await res.json(), { error: "request body must be valid JSON" });
  });

  test("a valid JSON body that is not an object or array is not reported as invalid JSON", async () => {
    for (const body of ['"How do I rotate the API keys?"', "42", "true", "null"]) {
      const res = await postChat(body);
      assert.equal(res.status, 400, body);
      assert.deepEqual(await res.json(), { error: "request body must be a JSON object" }, body);
    }
  });

  test("oversized JSON body returns a 413 JSON error", async () => {
    const res = await postChat(JSON.stringify({ query: "x".repeat(20 * 1024) }));
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "request body is too large (limit 16kb)" });
  });

  test("a maximum-length query fully escaped as \\uXXXX fits within the body limit", async () => {
    // MAX_QUERY_LENGTH counts UTF-16 units and each escapes to 6 bytes, so
    // this is the largest body a valid request can produce. The query is
    // wrapped in an array so the handler rejects it (400) without calling
    // Bedrock; a 413 would mean the body parser refused it first.
    const body = `{"query":["${"\\u00e9".repeat(MAX_QUERY_LENGTH)}"]}`;
    const res = await postChat(body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "query must be a string" });
  });

  test("missing query is still validated by the chat handler", async () => {
    const res = await postChat("{}");
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "query is required" });
  });

  test("a /chat body that is not JSON returns a 415 JSON error", async () => {
    const res = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: '{"query":"what is RAG?"}',
    });
    assert.equal(res.status, 415);
    assert.deepEqual(await res.json(), { error: "Content-Type must be application/json" });
  });

  test("a chunked /chat body that is not JSON also returns a 415", async () => {
    // A streamed body has Transfer-Encoding: chunked and no Content-Length,
    // so the 415 check must not rely on Content-Length alone.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("query=what+is+RAG"));
        controller.close();
      },
    });
    const res = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      duplex: "half",
    } as RequestInit);
    assert.equal(res.status, 415);
    assert.deepEqual(await res.json(), { error: "Content-Type must be application/json" });
  });

  test("a /chat request with no body reports the missing query, not a 415", async () => {
    const variants: Record<string, string>[] = [{}, { "Content-Type": "application/json" }];
    for (const headers of variants) {
      const res = await fetch(`${baseUrl}/chat`, { method: "POST", headers });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: "query is required" });
    }
  });

  test("a JSON content type with a charset is accepted", async () => {
    const res = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: "{}",
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "query is required" });
  });

  test("wrong method on /chat returns a 405 JSON error with an Allow header", async () => {
    const res = await fetch(`${baseUrl}/chat`);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST, OPTIONS");
    assert.deepEqual(await res.json(), { error: "method GET not allowed on /chat; use POST" });
  });

  test("wrong method on /health returns a 405 JSON error", async () => {
    const res = await fetch(`${baseUrl}/health`, { method: "DELETE" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
  });

  test("a plain OPTIONS request on a known route gets 204 with the Allow header", async () => {
    for (const [path, allow] of [
      ["/chat", "POST, OPTIONS"],
      ["/health", "GET, HEAD, OPTIONS"],
    ]) {
      const res = await fetch(`${baseUrl}${path}`, { method: "OPTIONS" });
      assert.equal(res.status, 204, path);
      assert.equal(res.headers.get("allow"), allow, path);
      assert.equal(await res.text(), "", path);
    }
  });

  test("OPTIONS on an unknown route is still a 404", async () => {
    const res = await fetch(`${baseUrl}/nope`, { method: "OPTIONS" });
    assert.equal(res.status, 404);
  });

  test("HEAD /health is still served by the GET route", async () => {
    const res = await fetch(`${baseUrl}/health`, { method: "HEAD" });
    assert.equal(res.status, 200);
  });

  test("unknown route returns a 404 JSON error", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await res.json(), { error: "route not found: GET /does-not-exist" });
  });

  test("a very long unknown path is cut short in the 404 message", async () => {
    const path = `/${"a".repeat(5000)}`;
    const res = await fetch(`${baseUrl}${path}`);
    assert.equal(res.status, 404);
    const { error } = (await res.json()) as { error: string };
    assert.equal(error, `route not found: GET ${path.slice(0, MAX_ECHOED_PATH_LENGTH)}…`);
  });

  test("a client error from the body parser is returned as JSON without being logged", async () => {
    const errorLog = mock.method(console, "error", () => {});
    try {
      const res = await fetch(`${baseUrl}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=latin1" },
        body: JSON.stringify({ query: "hello" }),
      });
      assert.equal(res.status, 415);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await res.json(), { error: 'unsupported charset "LATIN1"' });
      assert.equal(errorLog.mock.callCount(), 0);
    } finally {
      errorLog.mock.restore();
    }
  });
});

describe("isValidJson", () => {
  test("accepts any valid JSON text, including top-level scalars", () => {
    for (const body of ['{"query":"hi"}', "[]", '"hello"', "42", "true", "null", " {} "]) {
      assert.equal(isValidJson(body), true, body);
    }
  });

  test("rejects malformed JSON and empty text", () => {
    for (const body of ["{", "{'query':'hi'}", "undefined", "", "   "]) {
      assert.equal(isValidJson(body), false, JSON.stringify(body));
    }
  });

  test("rejects a body that is not a string", () => {
    for (const body of [undefined, null, 42, {}, Buffer.from("{}")]) {
      assert.equal(isValidJson(body), false);
    }
  });
});

describe("truncatePath", () => {
  test("leaves a path at or under the limit unchanged", () => {
    assert.equal(truncatePath("/chat"), "/chat");
    assert.equal(truncatePath("/abcd", 5), "/abcd");
  });

  test("cuts a longer path at the limit and marks it with an ellipsis", () => {
    assert.equal(truncatePath("/abcdef", 5), "/abcd…");
  });

  test("does not cut a percent-escape in half", () => {
    assert.equal(truncatePath("/ab%E2%9C%93", 4), "/ab…");
    assert.equal(truncatePath("/ab%E2%9C%93", 5), "/ab…");
    assert.equal(truncatePath("/ab%E2%9C%93", 6), "/ab%E2…");
    assert.equal(truncatePath("/ab%e2%9c%93", 8), "/ab%e2…");
  });
});
