import type { NextFunction, Request, Response } from "express";

/** Origins allowed to call the API from a browser: any ("*") or an explicit list. */
export type AllowedOrigins = "*" | string[];

// How long a browser may cache a preflight result, so a chat session doesn't
// send an extra OPTIONS request before every question.
export const CORS_MAX_AGE_SECONDS = 600;

/**
 * Reduces one CORS_ALLOWED_ORIGINS entry to the form a browser sends in its
 * Origin header. An http(s) URL is parsed and only its origin kept, so the
 * scheme and host are lowercased, a default port (`:443` for https, `:80`
 * for http) is dropped and any path is removed: `https://app.example.com:443`
 * or `https://app.example.com/index.html` would otherwise never equal the
 * browser's `https://app.example.com`, and every request from it would be
 * blocked. Anything that doesn't parse as an http(s) URL is only trimmed,
 * stripped of trailing slashes and lowercased, as before.
 */
export function normalizeOrigin(entry: string): string {
  const trimmed = entry.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.origin;
    }
  } catch {
    // Not a URL; fall through to the plain normalization.
  }
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

/**
 * Reads CORS_ALLOWED_ORIGINS, a comma-separated list of origins such as
 * `https://example.cloudfront.net,http://localhost:5173`. Unset, blank or
 * `*` allows any origin: the API is public, takes no cookies or credentials,
 * and the deployed frontend is served from a different origin (S3/CloudFront)
 * than API Gateway. Entries are trimmed and a trailing slash is dropped,
 * because a browser's Origin header never has one. They are also lowercased:
 * browsers always send the scheme and host in lowercase, so an entry such as
 * `https://App.example.com` would otherwise never match and its requests
 * would be blocked. A `*` anywhere in the list also allows any origin: no
 * browser sends `Origin: *`, so as a plain entry it would never match and
 * `http://localhost:5173,*` would still block every other origin.
 */
export function resolveAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn
): AllowedOrigins {
  const raw = env.CORS_ALLOWED_ORIGINS?.trim();
  if (!raw || raw === "*") return "*";

  const origins = raw
    .split(",")
    .map(normalizeOrigin)
    .filter((origin) => origin.length > 0);

  if (origins.length === 0 || origins.includes("*")) return "*";

  for (const origin of origins) {
    if (!looksLikeOrigin(origin)) {
      warn(
        `CORS_ALLOWED_ORIGINS entry ${JSON.stringify(origin)} has no scheme, so it will never match a browser's Origin header; write it as e.g. "https://${origin}".`
      );
    }
  }

  return origins;
}

/**
 * True for an entry shaped like a value a browser can send in its Origin
 * header: `scheme://host[:port]`, or the literal `null` (sandboxed iframes,
 * file:// pages). An entry such as `app.example.com` or `localhost:5173`,
 * written without its scheme, can never match, and every request from that
 * site would be blocked with no hint why, so resolveAllowedOrigins warns
 * about it at startup.
 */
export function looksLikeOrigin(entry: string): boolean {
  return entry === "null" || /^[a-z][a-z0-9+.-]*:\/\/[^/]+$/.test(entry);
}

/**
 * Adds CORS headers so the browser frontend can read API responses, and
 * answers preflight requests. The frontend sends `Content-Type:
 * application/json`, which makes every /chat call preflighted with an
 * OPTIONS request; without this, that OPTIONS fell through to the 405
 * handler and the browser blocked the real request, so the UI could only
 * report "Couldn't reach the knowledge base". `Retry-After` is exposed so a
 * client can read it from a 503.
 *
 * Must be registered before express.json(), so JSON errors raised while
 * parsing the body (400, 413) also carry the headers and stay readable.
 */
export function createCorsMiddleware(allowed: AllowedOrigins) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    let allowOrigin: string | undefined;

    if (allowed === "*") {
      allowOrigin = "*";
    } else {
      // The response depends on the Origin header, so caches must key on it.
      res.vary("Origin");
      if (origin !== undefined && allowed.includes(origin)) {
        allowOrigin = origin;
      }
    }

    if (allowOrigin !== undefined) {
      res.set("Access-Control-Allow-Origin", allowOrigin);
      res.set("Access-Control-Expose-Headers", "Retry-After");
    }

    // A preflight is an OPTIONS request with Access-Control-Request-Method.
    // A plain OPTIONS request still reaches the routes, which answer it
    // with their Allow header (see methodNotAllowed in src/app.ts).
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined) {
      if (allowOrigin !== undefined) {
        res.set({
          "Access-Control-Allow-Methods": "GET, HEAD, POST",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": String(CORS_MAX_AGE_SECONDS),
        });
      }
      res.status(204).end();
      return;
    }

    next();
  };
}
