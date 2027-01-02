# Knowledge Assistant frontend

React 19 + TypeScript + Tailwind CSS 4 chat UI for the AI Knowledge Assistant API, built with Vite.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the Vite dev server with hot reload |
| `npm run build` | Type-check (`tsc -b`) and build the production bundle into `dist/` |
| `npm run preview` | Serve the built `dist/` locally (proxies `/chat` and `/health` like the dev server) |
| `npm test` | Run the Vitest unit tests (`src/*.test.ts`) |
| `npm run lint` | Lint with Oxlint (`.oxlintrc.json`) |

## Which API it talks to

The base URL is chosen in `src/api.ts`:

- `VITE_API_BASE`, when set, is always used (trailing slashes are removed).
- Otherwise `npm run dev` uses relative paths, and the dev server proxies `/chat` and `/health` to the local backend (`http://localhost:3000`, or `API_PROXY_TARGET` if set, with surrounding whitespace ignored; see `vite.config.ts`). Start the backend with `npm run dev` in the repo root first.
- Production builds call the deployed API Gateway URL.

Example, pointing a local build at another backend:

    VITE_API_BASE=http://localhost:4000 npm run build

## Source layout

- `src/App.tsx` – the chat page: message list, sources under each answer, input with a remaining-characters hint near the 2000-character limit.
- `src/api.ts` – `sendMessage()` for `POST /chat`, with a 45-second timeout, `ApiError` for non-2xx responses and validation of the response body.
- `src/errors.ts` – picks the error message shown to the user (API reason for 400/413, a "couldn't reach" message for other 4xx such as a wrong API path, a "busy, try again" message for 429/503, an "appear to be offline" message when a request fails with no network connection, timeout and generic failure messages).
- `src/messages.ts` – removes a question that failed from the conversation, so retrying it from the input box doesn't show it twice, `restoreFailedQuestion()`, which puts it back in the box unless the user has already typed a new question, and `isBlankQuery()`, which keeps the Ask button disabled for a question of only whitespace or zero-width characters (the API would reject it as `query is required`).
- `src/motion.ts` – picks smooth or instant scrolling to the latest message, honouring `prefers-reduced-motion`.
- `src/text.ts` – `isBlankText()`, which treats text of only whitespace, control characters or invisible format characters (e.g. zero-width spaces) as blank; used for questions, answers, source snippets and API error text, matching the backend's `src/text.ts`.
- `src/format.ts` – small display helpers (message count, characters left, short document labels).
- `src/types.ts` – the `Message` and `Source` types shared by the UI and the API client.
- `src/main.tsx` – mounts `App` into `#root`.
