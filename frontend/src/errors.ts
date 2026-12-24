import { ApiError, RequestTimeoutError } from "./api";

export const TIMEOUT_MESSAGE = "The knowledge base took too long to answer. Please try again.";
export const BUSY_MESSAGE =
  "The knowledge base is busy right now. Please wait a few seconds and try again.";
export const UNREACHABLE_MESSAGE =
  "Couldn't reach the knowledge base. Check the API and try again.";
export const SERVER_ERROR_MESSAGE =
  "The knowledge base couldn't answer that right now. Please try again later.";
export const OFFLINE_MESSAGE =
  "You appear to be offline. Check your internet connection and try again.";
export const REJECTED_QUESTION_MESSAGE =
  "The knowledge base couldn't accept that question. Please edit it and try again.";

/**
 * Busy message for a throttled request whose response said how long to wait
 * (Retry-After), so the user knows when a retry is worth trying. Waits of a
 * minute or more (parseRetryAfter accepts up to 300 seconds) are given in
 * whole minutes, rounded up so a retry is never suggested too early: "wait 5
 * minutes" is easier to act on than "wait 300 seconds".
 */
export function formatBusyMessage(seconds: number): string {
  const wait =
    seconds < 60
      ? `${seconds} ${seconds === 1 ? "second" : "seconds"}`
      : formatMinutes(Math.ceil(seconds / 60));
  return `The knowledge base is busy right now. Please wait ${wait} and try again.`;
}

function formatMinutes(minutes: number): string {
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * Turns an error from sendMessage into the message shown under the chat.
 * 400 and 413 responses carry a specific reason from the API about the
 * question itself (e.g. the query is too long), so it is shown as is to tell
 * the user what to change; when the response gave no reason (e.g. a
 * non-JSON body from a proxy), a generic "edit it and try again" message is
 * shown instead of "Request failed: 400". Other 4xx statuses (401/403 from API Gateway, a
 * 404 or 405 when VITE_API_BASE points at the wrong path, 415) mean the app
 * is misconfigured, not that the question is wrong; their text ("Not Found",
 * "Forbidden", "route not found: POST /chat") means nothing to the user, so
 * they get the generic "couldn't reach" message instead. 429 (API
 * Gateway throttling) and 503 (the API reporting Bedrock throttling) are
 * temporary, so they get a "busy, try again" message rather than API
 * Gateway's terse "Too Many Requests" or the generic failure; when the
 * response carried a Retry-After, the message says how long to wait. A 504 means
 * the API was reached but the model took too long to answer (the API reports
 * a Bedrock model timeout that way), so it is reported like a client-side
 * timeout rather than as an unreachable API. A 408 is a timeout too: the
 * Node server on the EC2 deployment answers 408 when a request doesn't
 * finish arriving within its request timeout, so it is reported the same way
 * instead of as a misconfiguration. Other 5xx statuses (the API's
 * 502 when Bedrock or Postgres fails, or a 500) mean the API was reached but
 * could not answer, so they get a "try again later" message instead of
 * telling the user to check the API; the server's own text is still not
 * shown. Anything else (a network failure) gets the "couldn't reach" message,
 * unless the browser reports that it has no network connection at all
 * (`online` is navigator.onLine): then "check the API" would send the user
 * looking for a server problem, so they are told they appear to be offline.
 */
export function describeChatError(err: unknown, online: boolean = true): string {
  if (err instanceof ApiError && (err.status === 429 || err.status === 503)) {
    return err.retryAfterSeconds !== undefined
      ? formatBusyMessage(err.retryAfterSeconds)
      : BUSY_MESSAGE;
  }
  if (err instanceof ApiError && (err.status === 400 || err.status === 413)) {
    return err.hasServerMessage ? err.message : REJECTED_QUESTION_MESSAGE;
  }
  if (
    err instanceof RequestTimeoutError ||
    (err instanceof ApiError && (err.status === 408 || err.status === 504))
  ) {
    return TIMEOUT_MESSAGE;
  }
  if (err instanceof ApiError && err.status >= 500 && err.status < 600) {
    return SERVER_ERROR_MESSAGE;
  }
  if (!online && !(err instanceof ApiError)) {
    return OFFLINE_MESSAGE;
  }
  return UNREACHABLE_MESSAGE;
}
