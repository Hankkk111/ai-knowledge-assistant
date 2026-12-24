import { describe, expect, it } from "vitest";
import { ApiError, RequestTimeoutError } from "./api";
import {
  BUSY_MESSAGE,
  describeChatError,
  REJECTED_QUESTION_MESSAGE,
  formatBusyMessage,
  OFFLINE_MESSAGE,
  SERVER_ERROR_MESSAGE,
  TIMEOUT_MESSAGE,
  UNREACHABLE_MESSAGE,
} from "./errors";

describe("describeChatError", () => {
  it("shows the API's reason for a 400 response", () => {
    expect(describeChatError(new ApiError(400, "query must be at most 2000 characters"))).toBe(
      "query must be at most 2000 characters"
    );
  });

  it("shows the API's reason when the request body is too large", () => {
    expect(describeChatError(new ApiError(413, "request body is too large"))).toBe(
      "request body is too large"
    );
  });

  it("does not show a bare status code when a 400 or 413 gave no reason", () => {
    for (const status of [400, 413]) {
      expect(
        describeChatError(new ApiError(status, `Request failed: ${status}`, undefined, false))
      ).toBe(REJECTED_QUESTION_MESSAGE);
    }
  });

  it("does not show routing or auth errors from the gateway as if the question were wrong", () => {
    for (const [status, message] of [
      [401, "Unauthorized"],
      [403, "Forbidden"],
      [404, "Not Found"],
      [404, "route not found: POST /api/chat"],
      [405, "method POST not allowed on /health; use GET, HEAD"],
      [415, "Content-Type must be application/json"],
    ] as const) {
      expect(describeChatError(new ApiError(status, message))).toBe(UNREACHABLE_MESSAGE);
    }
  });

  it("asks the user to retry when the request was throttled", () => {
    expect(describeChatError(new ApiError(429, "Too Many Requests"))).toBe(BUSY_MESSAGE);
    expect(
      describeChatError(
        new ApiError(503, "The assistant is busy right now. Please try again in a few seconds.")
      )
    ).toBe(BUSY_MESSAGE);
  });

  it("says how long to wait when a throttled response had a Retry-After", () => {
    expect(describeChatError(new ApiError(503, "busy", 5))).toBe(
      "The knowledge base is busy right now. Please wait 5 seconds and try again."
    );
    expect(describeChatError(new ApiError(429, "Too Many Requests", 1))).toBe(formatBusyMessage(1));
    expect(formatBusyMessage(1)).toBe(
      "The knowledge base is busy right now. Please wait 1 second and try again."
    );
  });

  it("gives a Retry-After of a minute or more in whole minutes, rounded up", () => {
    expect(formatBusyMessage(59)).toBe(
      "The knowledge base is busy right now. Please wait 59 seconds and try again."
    );
    expect(formatBusyMessage(60)).toBe(
      "The knowledge base is busy right now. Please wait 1 minute and try again."
    );
    expect(formatBusyMessage(61)).toBe(
      "The knowledge base is busy right now. Please wait 2 minutes and try again."
    );
    expect(describeChatError(new ApiError(429, "Too Many Requests", 300))).toBe(
      "The knowledge base is busy right now. Please wait 5 minutes and try again."
    );
  });

  it("explains a timeout", () => {
    expect(describeChatError(new RequestTimeoutError(45_000))).toBe(TIMEOUT_MESSAGE);
  });

  it("treats a 504 gateway timeout as a timeout, not an unreachable API", () => {
    expect(describeChatError(new ApiError(504, "The assistant took too long to answer. Please try again."))).toBe(
      TIMEOUT_MESSAGE
    );
  });

  it("treats a 408 request timeout as a timeout, not an unreachable API", () => {
    expect(describeChatError(new ApiError(408, "Request Timeout"))).toBe(TIMEOUT_MESSAGE);
  });

  it("does not show the server's text for a 5xx response", () => {
    expect(describeChatError(new ApiError(500, "Internal server error"))).toBe(SERVER_ERROR_MESSAGE);
  });

  it("does not tell the user to check the API when it answered with a 502", () => {
    expect(
      describeChatError(new ApiError(502, "Failed to generate an answer. Please try again later."))
    ).toBe(SERVER_ERROR_MESSAGE);
  });

  it("falls back to the generic message for network and unknown errors", () => {
    expect(describeChatError(new TypeError("Failed to fetch"))).toBe(UNREACHABLE_MESSAGE);
    expect(describeChatError("boom")).toBe(UNREACHABLE_MESSAGE);
  });

  it("says the user appears to be offline when a request fails without a connection", () => {
    expect(describeChatError(new TypeError("Failed to fetch"), false)).toBe(OFFLINE_MESSAGE);
  });

  it("still describes a response the API did send, even when the browser reports offline", () => {
    expect(describeChatError(new ApiError(503, "busy"), false)).toBe(BUSY_MESSAGE);
    expect(describeChatError(new ApiError(404, "Not Found"), false)).toBe(UNREACHABLE_MESSAGE);
  });

  it("keeps the timeout message for a timed-out request while offline", () => {
    expect(describeChatError(new RequestTimeoutError(45_000), false)).toBe(TIMEOUT_MESSAGE);
  });

  it("assumes the browser is online when not told otherwise", () => {
    expect(describeChatError(new TypeError("Failed to fetch"))).toBe(UNREACHABLE_MESSAGE);
  });
});
