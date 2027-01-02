import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ApiError,
  RequestTimeoutError,
  parseChatResponse,
  parseRetryAfter,
  resolveApiBase,
  sendMessage,
} from "./api";

describe("parseChatResponse", () => {
  test("returns the answer and sources of a valid body", () => {
    const body = {
      answer: "Paris",
      sources: [{ documentId: "doc-1", snippet: "Paris is the capital" }],
    };

    expect(parseChatResponse(body)).toEqual(body);
  });

  test("defaults to no sources when the field is missing", () => {
    expect(parseChatResponse({ answer: "Paris" })).toEqual({ answer: "Paris", sources: [] });
  });

  test("trims blank lines and spaces around the answer", () => {
    expect(parseChatResponse({ answer: "\n\n  Paris\n\n", sources: [] }).answer).toBe("Paris");
  });

  test("keeps the indentation and line breaks inside the answer", () => {
    const answer = "Steps:\n1. Open settings\n   - choose Keys\n2. Rotate";
    expect(parseChatResponse({ answer: `\n${answer}\n` }).answer).toBe(answer);
  });

  test("drops malformed source entries", () => {
    const result = parseChatResponse({
      answer: "Paris",
      sources: [
        { documentId: "doc-1", snippet: "ok" },
        { documentId: 42, snippet: "bad id" },
        null,
        "doc-2",
      ],
    });

    expect(result.sources).toEqual([{ documentId: "doc-1", snippet: "ok" }]);
  });

  test("keeps only documentId and snippet on each source", () => {
    const result = parseChatResponse({
      answer: "Paris",
      sources: [{ documentId: "doc-1", snippet: "ok", score: 0.12, content: "full chunk text" }],
    });

    expect(result.sources).toEqual([{ documentId: "doc-1", snippet: "ok" }]);
    expect(Object.keys(result.sources[0])).toEqual(["documentId", "snippet"]);
  });

  test("drops sources whose snippet has no visible text", () => {
    const result = parseChatResponse({
      answer: "Paris",
      sources: [
        { documentId: "doc-1", snippet: "" },
        { documentId: "doc-2", snippet: " \n\t" },
        { documentId: "doc-4", snippet: "\u200b\u200b" },
        { documentId: "doc-5", snippet: "\u0000\u0000" },
        { documentId: "doc-3", snippet: "Paris is the capital" },
      ],
    });

    expect(result.sources).toEqual([{ documentId: "doc-3", snippet: "Paris is the capital" }]);
  });

  test.each([
    ["null", null],
    ["an empty object", {}],
    ["a non-string answer", { answer: 42 }],
    ["an empty answer", { answer: "" }],
    ["a whitespace-only answer", { answer: "  \n " }],
    ["an answer of only zero-width spaces", { answer: "\u200b\u200b" }],
    ["an answer of only control characters", { answer: "\u0000\n\u0007" }],
  ])("throws on %s", (_name, body) => {
    expect(() => parseChatResponse(body)).toThrow("API response did not contain an answer");
  });
});

describe("parseRetryAfter", () => {
  test.each([
    ["5", 5],
    [" 30 ", 30],
    ["1", 1],
    ["300", 300],
  ])("reads %j as %d seconds", (value, seconds) => {
    expect(parseRetryAfter(value)).toBe(seconds);
  });

  test.each([null, "", "0", "301", "-1", "2.5", "abc", "Wed, 21 Oct 2026 07:28:00 GMT"])(
    "ignores %j",
    (value) => {
      expect(parseRetryAfter(value)).toBeUndefined();
    }
  );
});

describe("sendMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(response: Response) {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  test("posts the query as JSON to /chat", async () => {
    const fetchMock = stubFetch(Response.json({ answer: "Paris", sources: [] }));

    await expect(sendMessage("capital of France?")).resolves.toEqual({
      answer: "Paris",
      sources: [],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/chat$/);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "capital of France?" }),
    });
  });

  test("throws an ApiError with the server's error message", async () => {
    stubFetch(Response.json({ error: "query is required" }, { status: 400 }));

    const error = await sendMessage("").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: "query is required" });
  });

  test("reads Retry-After from a throttled response", async () => {
    stubFetch(
      Response.json({ error: "busy" }, { status: 503, headers: { "Retry-After": "5" } })
    );

    await expect(sendMessage("hi")).rejects.toMatchObject({ status: 503, retryAfterSeconds: 5 });
  });

  test("uses API Gateway's message field when there is no error field", async () => {
    stubFetch(Response.json({ message: "Too Many Requests" }, { status: 429 }));

    await expect(sendMessage("hi")).rejects.toMatchObject({
      status: 429,
      message: "Too Many Requests",
    });
  });

  test("skips a blank error field in favour of the message field", async () => {
    stubFetch(Response.json({ error: "  ", message: "Forbidden" }, { status: 403 }));

    await expect(sendMessage("hi")).rejects.toMatchObject({ status: 403, message: "Forbidden" });
  });

  test("trims surrounding whitespace from the server's error message", async () => {
    stubFetch(Response.json({ error: "  query is required\n" }, { status: 400 }));

    await expect(sendMessage("")).rejects.toMatchObject({
      status: 400,
      message: "query is required",
    });
  });

  test.each([
    ["blank error and message fields", { error: "", message: " \n" }],
    ["error and message fields of only zero-width spaces", { error: "\u200b", message: " \u200b\n" }],
    ["non-string error and message fields", { error: { code: 1 }, message: 42 }],
    ["a JSON null body", null],
  ])("falls back to the status code for %s", async (_name, body) => {
    stubFetch(Response.json(body, { status: 500 }));

    await expect(sendMessage("hi")).rejects.toMatchObject({
      status: 500,
      message: "Request failed: 500",
    });
  });

  test("falls back to the status code when the error body is not JSON", async () => {
    stubFetch(new Response("<html>Bad Gateway</html>", { status: 502 }));

    await expect(sendMessage("hi")).rejects.toMatchObject({
      status: 502,
      message: "Request failed: 502",
      hasServerMessage: false,
    });
  });

  test("marks an error whose body gave a reason as carrying the server's message", async () => {
    stubFetch(Response.json({ error: "query is required" }, { status: 400 }));

    await expect(sendMessage("hi")).rejects.toMatchObject({
      status: 400,
      hasServerMessage: true,
    });
  });

  test("rejects a successful response that is not JSON", async () => {
    stubFetch(new Response("<html>ok</html>", { status: 200 }));

    await expect(sendMessage("hi")).rejects.toThrow("API response was not valid JSON");
  });

  test("passes an abort signal so a hung request can time out", async () => {
    const fetchMock = stubFetch(Response.json({ answer: "Paris", sources: [] }));

    await sendMessage("hi");

    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  test("throws a RequestTimeoutError when the API does not respond in time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })
      )
    );

    const error = await sendMessage("hi", 10).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RequestTimeoutError);
    expect(error).toMatchObject({ message: "The request timed out after 0.01 seconds" });
  });

  test("throws a RequestTimeoutError when the response body stalls past the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const res = new Response("{}", { status: 200 });
        // Headers arrived in time, but reading the body is cut off by the
        // same timeout signal.
        vi.spyOn(res, "json").mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            })
        );
        return res;
      })
    );

    const error = await sendMessage("hi", 10).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RequestTimeoutError);
  });
});

describe("resolveApiBase", () => {
  test("uses relative paths in dev mode when VITE_API_BASE is unset", () => {
    expect(resolveApiBase(undefined, true)).toBe("");
  });

  test("uses the deployed API in production builds when VITE_API_BASE is unset", () => {
    expect(resolveApiBase(undefined, false)).toMatch(/^https:\/\/[^/\s]+$/);
  });

  test("prefers VITE_API_BASE in either mode", () => {
    expect(resolveApiBase("http://localhost:4000", false)).toBe("http://localhost:4000");
    expect(resolveApiBase("http://localhost:4000", true)).toBe("http://localhost:4000");
  });

  test("trims surrounding whitespace and trailing slashes", () => {
    expect(resolveApiBase("  https://api.example.com/prod//\n", false)).toBe(
      "https://api.example.com/prod"
    );
  });

  test("treats a whitespace-only value like an empty one (relative paths)", () => {
    expect(resolveApiBase(" ", false)).toBe("");
  });
});
