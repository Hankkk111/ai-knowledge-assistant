# AI Knowledge Assistant

A RAG-based (Retrieval-Augmented Generation) Q&A assistant. Upload documents, ask questions in plain English, and get answers grounded in the source material, with citations attached.

**Live demo:**
- Frontend: http://ai-knowledge-assistant-frontend-415400464254.s3-website-us-east-1.amazonaws.com
- API: https://xum7phmpeg.execute-api.us-east-1.amazonaws.com

## Stack

**Backend**
- Node.js + TypeScript + Express
- PostgreSQL + pgvector for vector similarity search
- AWS Bedrock (Claude + Titan Embeddings) for retrieval and generation
- Deployed as AWS Lambda behind API Gateway (via serverless-http)

**Frontend**
- React + TypeScript + Vite
- Tailwind CSS v4
- Deployed to S3 static website hosting

**Infrastructure**
- Terraform: all AWS resources (Lambda, API Gateway, S3, IAM) are defined as code, not created manually

## Local development

Requires Node.js 20 or newer, the version the Lambda runtime (nodejs20.x) and the EC2 host use; CI builds and tests the backend on both Node 20 and 22. The frontend's Vite 8 needs Node 20.19+ or 22.12+; both package.json files declare this in `engines`, so npm warns on an older version.

Backend, runs on localhost:3000:

    npm install
    npm run dev

Frontend, runs on localhost:5173:

    cd frontend
    npm install
    npm run dev

In dev mode the frontend sends /chat and /health to the Vite dev server, which proxies them to the local backend on localhost:3000 (set API_PROXY_TARGET to proxy elsewhere). Production builds (npm run build) call the deployed API. Set VITE_API_BASE to point either mode at a specific API URL instead (e.g. `VITE_API_BASE=http://localhost:4000 npm run dev`); surrounding whitespace and trailing slashes are ignored, and an empty value makes requests use relative paths.

Database, requires Docker:

    docker run -d --name ai-knowledge-pg -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ai_knowledge_assistant -p 5433:5432 pgvector/pgvector:pg16

Then create the pgvector extension, the document_chunks table and its index (give the container a few seconds to start first). The script only creates what is missing, so it is safe to run again:

    docker exec -i ai-knowledge-pg psql -U postgres -d ai_knowledge_assistant < src/db/schema.sql

/chat answers "I couldn't find any indexed documents relevant to that question." until document_chunks contains rows with an embedding.

Configuration, all optional (defaults match the local setup above):

| Variable | Default | Used for |
| --- | --- | --- |
| PORT | 3000 | Local dev server port |
| DB_HOST / DB_PORT | localhost / 5433 | Postgres connection |
| DB_NAME | ai_knowledge_assistant | Postgres database |
| DB_USER / DB_PASSWORD | postgres / postgres | Postgres credentials |
| DB_POOL_MAX | 10 | Most Postgres connections one API process (or Lambda instance) opens (1 to 100) |
| PGSSLMODE | unset (no TLS) | TLS for the Postgres connection, read by node-postgres itself |
| BEDROCK_REGION | us-east-1 | Region for Bedrock embedding and generation calls |
| ANSWER_MODEL_ID | anthropic.claude-3-5-sonnet-20241022-v2:0 | Bedrock model (or inference profile) that writes the answers |
| CHUNK_LIMIT | 5 | Number of chunks retrieved and sent to the model per question (1 to 20) |
| MAX_CHUNK_DISTANCE | unset (no cut-off) | Largest cosine distance (0 to 2) a retrieved chunk may have from the question |
| CORS_ALLOWED_ORIGINS | unset (any origin) | Comma-separated browser origins allowed to call the API |

PORT and DB_PORT must be a plain decimal number from 1 to 65535. Any other value (blank, `abc`, `70000`, `0x1538`, `5432.0`) is ignored and the default is used, with a warning in the log that names the ignored value (a blank value is used as unset, without a warning). A blank BEDROCK_REGION also falls back to the default, and letter case is ignored (`US-WEST-2` is used as `us-west-2`). A BEDROCK_REGION that is not shaped like an AWS region name (e.g. `us_west_2`, `us-west` or an endpoint URL) is ignored too, with a warning, and us-east-1 is used.

ANSWER_MODEL_ID is trimmed, and a blank value falls back to the default. It can be a model ID, a cross-region inference profile ID (e.g. `us.anthropic.claude-3-5-sonnet-20241022-v2:0`) or an ARN. The answer request uses the Anthropic Messages format, so the model must be a Claude model that is enabled in BEDROCK_REGION; a value that names no Anthropic model and is not an ARN (e.g. `amazon.nova-pro-v1:0`) is ignored, with a warning in the log at startup, and the default is used. The embedding model is fixed, since the `vector(1024)` column in src/db/schema.sql depends on it.

DB_HOST, DB_NAME and DB_USER are trimmed, so a stray space or newline (e.g. from an .env file) doesn't break the connection, and a blank value falls back to the default. DB_PASSWORD is used exactly as given.

Every Lambda instance and the EC2 server keep a connection pool of their own, so on a small database a handful of them can reach `max_connections` and Postgres starts refusing logins with "too many clients already" (the API answers 503 with Retry-After). Lowering DB_POOL_MAX (e.g. to `2`) leaves more room. It must be a plain whole number from 1 to 100; any other value is ignored, with a warning in the log at startup, and 10 is used.

The connection is unencrypted unless PGSSLMODE is set, which a database that only accepts TLS (e.g. RDS with `rds.force_ssl` on, the default from PostgreSQL 15) needs. node-postgres reads it directly and understands only `disable`, `prefer`, `require`, `verify-ca`, `verify-full` and `no-verify`, written exactly like that; any other value (`required`, `REQUIRE`, `allow`) is ignored, so the API connects without TLS and logs a warning at startup that names the value. Unlike libpq, `prefer`, `require`, `verify-ca` and `verify-full` all mean TLS with full certificate and host name checks, so for a server whose certificate is not signed by a CA Node trusts (such as the Amazon RDS CA), point NODE_EXTRA_CA_CERTS at its CA bundle, or use `no-verify` to encrypt without checking the certificate.

CHUNK_LIMIT must be a plain whole number from 1 to 20; any other value is ignored, with a warning in the log at startup, and 5 is used.

By default /chat always uses the 5 nearest chunks, even when none of them is about the question, so the model is handed unrelated context and lists it as sources. Set MAX_CHUNK_DISTANCE to drop chunks further away than that cosine distance (0 means identical direction, 2 opposite); if no chunk is close enough, /chat returns the "couldn't find" answer instead. It must be a plain decimal number greater than 0 and at most 2 (e.g. `0.6`); any other value is ignored, with a warning in the log at startup, and no cut-off is applied. A good value depends on the indexed documents, so try a few questions they do and don't cover before settling on one.

The deployed frontend is served from a different origin than the API, so browsers preflight every /chat call with an OPTIONS request. The API answers preflights itself (204 with `Access-Control-Allow-Methods: GET, HEAD, POST`, `Access-Control-Allow-Headers: Content-Type`, cached for 10 minutes) and adds `Access-Control-Allow-Origin` to every response, errors included, and exposes `Retry-After`. By default any origin is allowed, since the API is public and uses no cookies or credentials. To restrict it, set CORS_ALLOWED_ORIGINS to a comma-separated list of exact origins (e.g. `https://d111111abcdef8.cloudfront.net,http://localhost:5173`, trailing slashes, letter case, default ports such as `:443` and any path are ignored, since a browser's Origin header has none of them); other origins then get no allow-origin header and the browser blocks their requests. A `*` entry anywhere in the list allows any origin; wildcards inside an entry (`https://*.example.com`) are not supported. An entry written without its scheme (e.g. `app.example.com` or `localhost:5173`) can never match a browser's Origin header, so it is reported with a warning in the log at startup.

Postgres connections time out after 5 seconds and individual queries after 10 seconds (DB_CONNECTION_TIMEOUT_MS and DB_QUERY_TIMEOUT_MS in src/db/client.ts), so an unreachable database makes /chat return a 502, and a query that runs past its 10 seconds (or past a shorter `statement_timeout` set on the database) a 504, well within the 30-second Lambda timeout instead of hanging until API Gateway gives up.

The API's connections log in with `application_name` set to `ai-knowledge-assistant` (DB_APPLICATION_NAME in src/db/client.ts), so when Postgres refuses new connections with "too many clients already" you can see how many of them come from the API, as opposed to psql sessions or other clients:

```sql
SELECT application_name, state, count(*)
FROM pg_stat_activity
WHERE datname = 'ai_knowledge_assistant'
GROUP BY application_name, state;
```

Bedrock calls are limited too, SDK retries included: 5 seconds for the embedding and 22 seconds for the answer (EMBEDDING_TIMEOUT_MS and ANSWER_TIMEOUT_MS in src/services/bedrockClient.ts). A call that takes longer is aborted and /chat returns a 504. When the embedding and the database search were slow, the answer gets less than 22 seconds, so that the whole request stays within 28 seconds (CHAT_TIME_BUDGET_MS in src/handlers/chat.ts) and the 504 is sent before the 30-second Lambda timeout. If less than a second of that budget is left once the search finishes (MIN_ANSWER_TIMEOUT_MS), /chat returns the 504 straight away instead of starting an answer that could only be cut off.

Stopping the dev server with Ctrl+C (SIGINT) or SIGTERM stops accepting new connections, lets in-flight requests finish and closes the Postgres pool before exiting with code 0. If that takes longer than 10 seconds (SHUTDOWN_TIMEOUT_MS in src/shutdown.ts), for example because a request is stuck on a stalled Bedrock call, the process logs a message and exits with code 1 instead of hanging. If the server or the pool fails to close, the other is still closed and the process exits with code 1. A second Ctrl+C while shutting down is ignored.

Unit tests, no AWS or database needed (Bedrock and Postgres are stubbed):

    npm test

Some of these tests also keep values that live in separate files in step, so changing one without the other fails `npm test` instead of a deployment:

- the `embedding vector(N)` column in src/db/schema.sql must equal EMBEDDING_DIMENSIONS in src/services/embedding.ts
- MAX_QUERY_LENGTH in frontend/src/api.ts must equal the API's in src/handlers/chat.ts
- EMBEDDING_TIMEOUT_MS + ANSWER_TIMEOUT_MS (src/services/bedrockClient.ts) must be under the Lambda `timeout` in infra/lambda.tf, and the frontend's REQUEST_TIMEOUT_MS must be longer than it
- CHAT_TIME_BUDGET_MS (src/handlers/chat.ts) must be under that Lambda `timeout` too, and leave time for an answer after the slowest possible embedding and database search
- infra/ansible/roles/app/files/health-check.sh must be identical to scripts/health-check.sh
- every environment variable read in src/ must appear in the configuration table above, and the table must not list one that is no longer read

Type-check the backend and its unit tests (tsx runs the tests without type-checking them):

    npm run typecheck

Frontend unit tests (Vitest, with `fetch` stubbed) and lint:

    cd frontend
    npm test
    npm run lint

## API

All responses, including errors, are JSON. Errors have the shape `{ "error": "<message>" }`. Every response carries `X-Content-Type-Options: nosniff`, so browsers treat it strictly as JSON and never render an error body (some echo the request path) as HTML.

### POST /chat

Request:

    { "query": "How do I rotate the API keys?" }

The query is trimmed and must be non-empty and at most 2000 characters. Soft hyphens, zero-width spaces and byte order marks in it (e.g. from text copied out of a PDF) are removed before it is embedded and sent to the model, so `re\u00ADfund` is searched as `refund`.

Response (200):

    {
      "answer": "…",
      "sources": [
        { "documentId": "<uuid>", "snippet": "preview of the matching chunk…" }
      ]
    }

Each `snippet` is a one-line preview of the chunk: soft hyphens, zero-width spaces and byte order marks (common leftovers from PDF and web page extraction) are removed, runs of whitespace (line breaks, indentation) are collapsed to single spaces, and text longer than 150 characters is cut at the end of a word (or mid-word if no space is close to the limit, e.g. in a long URL), never inside a character, and ends with `…`. A document appears once per matching chunk, so the same `documentId` can be listed more than once, but never twice with the same snippet: when two chunks of one document have identical previews (e.g. both start with the same long title), only the first is listed, although both are still sent to the model.

Up to 5 (CHUNK_LIMIT) of the most similar chunks are retrieved. Chunks with no visible text (empty, whitespace only, or only invisible characters such as zero-width spaces or control characters) are skipped, and so are exact repeats of an earlier chunk from the same document (ignoring whitespace differences and the invisible characters removed from snippets), e.g. after a document was ingested twice. The remaining chunks are trimmed and passed to the model separated by a `---` line, and the system prompt tells the model that each such line starts a separate passage, so passages from different chunks don't run together. A line inside a chunk that contains only `---` (e.g. a Markdown horizontal rule or front matter delimiter) is sent as `- - -` so it isn't mistaken for a passage boundary. If no chunks are left, the model is not called and the answer says no relevant documents were found, with an empty `sources` array.

The `answer` is trimmed of surrounding blank lines. An answer the model cut off at its 1000-token limit (ANSWER_MAX_TOKENS in src/services/bedrock.ts), or because its context window ran out (stop reason `model_context_window_exceeded`, returned by newer Claude models), ends with `…`, so it doesn't read as complete. If the model declines to answer (stop reason `refusal`, which newer Claude models selected with ANSWER_MODEL_ID can return), the answer is `The assistant declined to answer that question.` instead of the empty or half-finished text the model produced, and `sources` is empty, since the retrieved chunks did not go into an answer. A response with no visible answer text at all is reported as a 502.

| Status | When |
| --- | --- |
| 400 | `query` missing or blank, including one made only of invisible characters such as zero-width spaces or control characters such as `\u0000` (`query is required`), not a string (`query must be a string`), contains half of a UTF-16 surrogate pair without the other half, e.g. a `\uD83D` escape cut from an emoji (`query must be valid Unicode text`), or longer than 2000 characters (`query must be at most 2000 characters (got N)`, where N is the length after trimming and removing those invisible characters); body is not valid JSON (`request body must be valid JSON`) or is valid JSON but not a JSON object (`request body must be a JSON object`, e.g. a top-level array, string or `null`) |
| 413 | Request body is larger than the 16 KB JSON limit, far above the largest valid query (`request body is too large (limit 16kb)`) |
| 415 | Non-empty body sent without a `Content-Type: application/json` header (a request with no body at all gets the 400 `query is required` instead), or with a charset that is not a UTF encoding (`unsupported charset "LATIN1"` for `application/json; charset=latin1`) |
| 404 | Unknown route (`route not found: <METHOD> <path>`, with a path longer than 200 characters cut short and ending in `…`) |
| 405 | Known route called with the wrong method (e.g. `GET /chat`); the `Allow` header lists the supported ones (`POST, OPTIONS` for /chat, `GET, HEAD, OPTIONS` for /health). A plain OPTIONS request, i.e. not a CORS preflight, gets a 204 with the same `Allow` header and no body instead |
| 502 | Bedrock or Postgres failed while answering, including a database that could not be reached within the connection timeout |
| 503 | Bedrock throttled the request (rate or quota limit, including `ServiceQuotaExceededException`, which Bedrock sends as a 400), the model was not ready to serve requests yet (`ModelNotReadyException`), Bedrock was temporarily unavailable (`ServiceUnavailableException` or HTTP 503), or Postgres refused the connection for a temporary reason (too many connections, SQLSTATE 53300, the server starting up or shutting down, 57P03, or a connection closed by a server restart or failover, 57P01, or while the server recovers from a crashed backend, 57P02, or after it sat idle past the server's `idle_session_timeout`, 57P05, or dropped mid-query without a SQLSTATE, `Connection terminated unexpectedly`, or reset mid-query, `ECONNRESET`, or already closed when the query was sent, `EPIPE`), or every connection in the API's Postgres pool stayed busy for the whole 5-second connection timeout; the `Retry-After` header says how many seconds to wait before retrying |
| 504 | The Bedrock model took too long to answer (`ModelTimeoutException`, or no response within the API's own limit), or a Postgres query got no result within the 10-second query timeout or was cancelled by the server's own `statement_timeout` (SQLSTATE 57014), or the embedding and search left too little of the 28-second budget to start an answer; retrying usually works |

### GET /health

Returns `{ "status": "ok" }` when the API is up. It does not check Bedrock or the database. The response has `Cache-Control: no-store`, so browsers and proxies never answer a check from cache.

## Frontend error handling

The chat UI gives up on a /chat request after 45 seconds (REQUEST_TIMEOUT_MS in frontend/src/api.ts, well above the 30-second Lambda timeout), including when the response headers arrive but the body stalls. A failed question is taken out of the conversation and put back in the input box so it can be retried. The message shown depends on the failure (describeChatError in frontend/src/errors.ts):

| Failure | Message shown |
| --- | --- |
| 400 or 413 | The API's own `error` text, e.g. `query must be at most 2000 characters (got N)`; if the response has none (e.g. a non-JSON body from a proxy, or error text made only of whitespace or invisible characters such as zero-width spaces), the knowledge base couldn't accept the question, edit it and try again |
| 429 or 503 | The knowledge base is busy, wait N seconds and try again (N from the `Retry-After` header when it is a whole number from 1 to 300, given in whole minutes, rounded up, from 60 seconds on; otherwise "a few seconds") |
| 408 or 504, or no response within 45 seconds | The knowledge base took too long to answer |
| Other 5xx (e.g. the 502 when Bedrock or Postgres fails) | The knowledge base couldn't answer right now, try again later |
| Network failure while the browser reports no connection (`navigator.onLine` is false) | You appear to be offline, check your internet connection |
| Network failure or any other 4xx (e.g. 403/404 from a wrong VITE_API_BASE) | Couldn't reach the knowledge base, check the API |

A 200 response without a non-blank `answer` string is treated as an error too, and sources that are malformed or have a blank snippet are dropped rather than shown. The answer is trimmed before it is shown, so a leading or trailing line break (e.g. added by a proxy) doesn't appear as a blank line in the message, and each source keeps only its `documentId` and `snippet`.

## Infrastructure deployment

Terraform reads two files from infra/ that are not in the repository, and `terraform plan` fails without them:

- infra/lambda.zip, the API bundle. The Lambda handler is `lambda.handler`, so lambda.js must be at the root of the zip, next to node_modules:

      npm ci && npm run build
      rm -rf dist-package infra/lambda.zip
      cp -r dist dist-package
      cp package.json package-lock.json dist-package/
      (cd dist-package && npm ci --omit=dev && zip -qr ../infra/lambda.zip .)

- infra/ec2-key.pub, the public key for the EC2 instance: `ssh-keygen -t ed25519 -f infra/ec2-key`

The Lambda's database settings are the db_host, db_port, db_name, db_user and db_password variables (infra/variables.tf). Their defaults are the local Docker values, which a Lambda cannot reach, so set them in an infra/terraform.tfvars file (ignored by git). Then:

    cd infra
    terraform init
    terraform plan
    terraform apply

### EC2 host

The playbook in infra/ansible sets up the EC2 instance: Node.js, the firewall, log rotation and the `ai-knowledge-assistant` systemd service. It needs Ansible with the community.general collection (for the `npm` and `ufw` modules), and the instance's address (`terraform output ec2_public_ip`) in infra/ansible/inventory.ini. Run it from its own directory, where ansible.cfg and the relative path to infra/ec2-key apply:

    ansible-galaxy collection install community.general
    cd infra/ansible
    ansible-playbook -i inventory.ini site.yml

It builds the main branch it clones from GitHub, not your working copy, so push changes first. Dependencies are installed with `npm ci`, so the host gets exactly the versions in package-lock.json, and a lockfile that is out of step with package.json fails the deploy instead of being rewritten on the host. Running it again deploys the latest main and restarts the service. It ends with the health check below, retried for a few seconds while the service starts.

## Health check script

scripts/health-check.sh checks a running deployment and exits non-zero if anything is wrong, so it can gate a deploy or run from cron:

    ./scripts/health-check.sh                                    # checks http://localhost:3000
    BASE_URL=https://xum7phmpeg.execute-api.us-east-1.amazonaws.com ./scripts/health-check.sh
    ./scripts/health-check.sh --remote-service                   # on the EC2 host: also systemd and disk
    DISK_THRESHOLD_PERCENT=90 ./scripts/health-check.sh --remote-service   # fail at 90% disk usage instead of 85%

It always requests `${BASE_URL}/health` (10-second timeout; whitespace around BASE_URL and trailing slashes are ignored, and a blank BASE_URL means `http://localhost:3000`) and expects HTTP 200 with a body whose `status` is `ok`; a refused or timed-out connection is reported as HTTP 000, and a machine without curl gets `curl not found` instead. When the status is not 200, the failure message also quotes the first 200 bytes of the response body on one line (e.g. API Gateway's `{"message":"Internal server error"}`), if there is one. With `--remote-service` it also checks that the `ai-knowledge-assistant` systemd unit is active and that disk usage on `/` is below `DISK_THRESHOLD_PERCENT` (a whole number from 1 to 100, default 85); run somewhere without systemd, the service check fails with `systemctl not found` rather than reporting the unit as inactive. Ansible runs it this way after every deploy (infra/ansible/roles/app/tasks/main.yml), using the copy in infra/ansible/roles/app/files/, which must stay identical to scripts/health-check.sh (a unit test enforces this). The Deployment Health Check workflow runs it against the Lambda and EC2 deployments on every push to main and every 6 hours.

Exit codes: 0 when every check passes, 1 when any check fails (each failure is printed to stderr), 2 for an unknown argument or an invalid `DISK_THRESHOLD_PERCENT` (e.g. `85%`), so a typo such as `--remote-services` can't silently skip the host checks.

## Integration tests

tests/integration/test_deployment.py sends real requests to a running deployment: /health returns `{"status": "ok"}` within 2 seconds, /chat rejects a missing or non-string `query` with 400, and an unknown route gets a 404. None of them reach Bedrock or the database, so they also pass against a local `npm run dev` server without Postgres:

    pip install -r tests/integration/requirements.txt
    BASE_URL=http://localhost:3000 pytest tests/integration/test_deployment.py -v

BASE_URL defaults to the EC2 deployment; whitespace around it and trailing slashes are ignored. Each request times out after 10 seconds. The Integration Tests workflow runs them against the Lambda and EC2 deployments on every push to main and once a day.

## Project structure

- src/app.ts, Express app definition
- src/cors.ts, CORS headers and preflight handling
- src/index.ts, local dev entry point
- src/port.ts, dev server port selection
- src/shutdown.ts, graceful SIGTERM/SIGINT shutdown for the dev server
- src/text.ts, isBlankText, the shared check for queries, chunks and answers with no visible text
- src/lambda.ts, AWS Lambda entry point
- src/handlers/chat.ts, chat request handler
- src/services/bedrock.ts, Claude generation via Bedrock
- src/services/embedding.ts, text embedding via Titan
- src/services/bedrockClient.ts, shared Bedrock client and region config
- src/services/retrieval.ts, pgvector similarity search
- src/db/client.ts, PostgreSQL connection
- src/db/schema.sql, table and index definitions
- src/types/index.ts, document chunk and /chat request/response types
- frontend/src/main.tsx, frontend entry point (mounts App)
- frontend/src/App.tsx, chat UI
- frontend/src/api.ts, API client and base URL selection
- frontend/src/errors.ts, maps API, timeout and network errors to the message shown in the chat
- frontend/src/*.test.ts, frontend unit tests (`npm test` in frontend/, Vitest)
- frontend/src/format.ts, display text helpers (message count, characters left, source labels)
- frontend/src/messages.ts, conversation history helpers (dropping a failed question before it is retried, detecting a blank question)
- frontend/src/text.ts, isBlankText, the frontend's copy of the blank-text check (questions, answers, snippets and API error text)
- frontend/src/motion.ts, picks smooth or instant scrolling for new messages based on prefers-reduced-motion
- frontend/src/types.ts, chat message and source types
- frontend/vite.config.ts, Vite config, including the dev-server proxy of /chat and /health to the local backend (API_PROXY_TARGET)
- infra/*.tf, Terraform resource definitions
- infra/ansible/, Ansible playbook (site.yml) that sets up the EC2 host and deploys the API as a systemd service
- tests/unit/*.test.ts, backend unit tests (`npm test`)
- tests/unit/helpers/, shared test helpers (e.g. reading the Lambda timeout from infra/lambda.tf)
- tests/integration/test_deployment.py, pytest checks against a running deployment
- scripts/health-check.sh, checks a deployment's /health endpoint (run by the health-check workflow)

## Status

Built as a portfolio project to demonstrate a full-stack, cloud-native RAG implementation, from infrastructure-as-code through to a deployed, publicly accessible application.
