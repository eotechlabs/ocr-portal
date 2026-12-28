# AI Review Hub

Self-hosted web portal for running AI-powered code reviews on Git repositories using
[Alibaba Open Code Review (OCR)](https://github.com/alibaba/open-code-review).

Select a repository and two branches or an open PR/MR. Preview the changes, confirm
the selection and launch a review. The portal runs OCR against those exact commits
and stores statuses, logs and results in PostgreSQL.

## Features (MVP)

- Local authentication (email + password), default admin seeded from env
- GitHub / GitHub Enterprise / GitLab / self-hosted GitLab via env configuration
- Repository, branch and PR/MR selection in the UI
- Branch comparisons and PR/MR reviews, including forks, pinned to exact commits
- Anthropic and OpenAI with one model per provider and a saved choice per user
- Background review queue (Redis + BullMQ), OCR runs inside the app container
- Repository cache in `/data/repos` (clone once, fetch afterwards)
- Review history, live logs and OCR results in the UI
- Admin page: users, known repositories, provider settings (read-only)

## Quick start

1. Create your environment file:

```bash
cp .env.example .env
```

2. Edit `.env` and set at minimum:

| Variable | Description |
| --- | --- |
| `APP_SECRET` | Random secret for the app |
| `POSTGRES_PASSWORD` | PostgreSQL password |
| `GIT_PROVIDER` | `github` or `gitlab` |
| `GIT_HOST` | e.g. `https://github.com`, `https://gitlab.company.com` |
| `GIT_TOKEN` | Personal access token with repo read scope |
| `LLM_DEFAULT_PROVIDER` | Initial choice of `anthropic` or `openai` |
| `LLM_ANTHROPIC_API_KEY`, `LLM_ANTHROPIC_MODEL` | Enable Anthropic with a key and one model ID |
| `LLM_OPENAI_API_KEY`, `LLM_OPENAI_MODEL` | Enable OpenAI with a key and one model ID |
| `LLM_ANTHROPIC_URL`, `LLM_OPENAI_URL` | Optional full Messages, Responses or Chat Completions endpoint |
| `GIT_TIMEOUT_MINUTES`, `OCR_TIMEOUT_MINUTES` | Optional time limits per git command (default 15) and per OCR run (default 60) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Default admin user (seeded/synced on startup) |
| `SLACK_ENABLED` | Optional: `true` to send Slack notifications when reviews finish |
| `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | Slack bot token (`chat:write` scope) and target channel |
| `SLACK_NOTIFY_ON_SUCCESS`, `SLACK_NOTIFY_ON_FAILURE`, `SLACK_NOTIFY_ON_CANCELLED` | Per-status notification toggles |

Keep `.env` out of Git. The worker passes only the selected provider's credentials
to OCR, using a fresh home directory for each invocation. The database stores
the provider ID and model. Redis receives the review ID.

3. Build and start:

```bash
docker compose up -d --build
```

4. Open http://localhost:8080 and sign in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.

### Review providers

Set a key and one model per provider in `.env`. Use a model available to your
account. Leave a key blank to
disable that provider. Apply changes with `npm run docker:rebuild`.

For GPT-6.3 Astra, use `LLM_OPENAI_URL=https://api.openai.com/v1/responses`.
OCR needs function tools for reviews. The portal selects the Responses protocol
for endpoints ending in `/responses`. For GPT-6 Astra models, it also switches
the original OpenAI `https://api.openai.com/v1/chat/completions` URL to Responses
automatically, including when the URL is omitted. Other models retain Chat
Completions when the URL is omitted. Custom gateways keep their configured
URL and must expose a compatible endpoint.

On **New Review**, choose a provider such as **OpenAI (gpt-5.4)**. You can
change it after previewing the diff. Creating a review saves the provider for
your account across sessions and devices. If your choice is unavailable, the
form uses `LLM_DEFAULT_PROVIDER` or the first available provider (Anthropic,
then OpenAI). With neither configured you can still view history and preview diffs.

Each job keeps its original provider and model across retries. The worker uses
the current API key and endpoint for that provider. Disabling a provider causes
its queued jobs to fail without sending code to the other provider.

**Upgrading from 0.4.0** — the old `OCR_LLM_TOKEN`, `OCR_LLM_MODEL`,
`OCR_LLM_URL`, `OCR_USE_ANTHROPIC` and `OCR_LLM_AUTH_HEADER` still work together.
To keep a legacy Anthropic setup, just add `LLM_OPENAI_API_KEY` and
`LLM_OPENAI_MODEL`. To migrate fully, move the existing token, model and URL
to the matching `LLM_ANTHROPIC_*` or `LLM_OPENAI_*` variables and remove those
five legacy settings. Any nonempty key, model or URL in the new format replaces
the entire legacy block for that provider. The portal sets the protocol and
authentication header automatically.

## How it works

```
Browser ── REST API ── Express (Node.js)
                          │
                          ├─ PostgreSQL  users, sessions, repositories,
                          │              review_jobs, review_results
                          │
                          ├─ Redis       BullMQ review queue
                          │
                          └─ Worker (same container)
                               ├─ RepoCache   /data/repos/<provider>/<repo>
                               │              clone on first use, fetch after
                               └─ OcrRunner   ocr review --from <base-sha>
                                              --to <head-sha> --format json --audience agent
```

- Migrations run automatically on startup; the default admin is seeded (and its
  password is kept in sync with `ADMIN_PASSWORD`).
- OCR is the only review engine; all CLI interaction is isolated in
  `src/services/ocrRunner.js`.
- Review statuses: `pending`, `running`, `completed`, `failed`, `cancelled`.

### Preview and review revisions

**Preview diff** shows the Git changes from the merge base to the selected head.
It uses the shared repository cache and makes no LLM calls. The counts cover the
entire diff. The displayed patch is limited to 256 KiB and 3,000 lines. OCR may
filter files further. A new push before confirmation requires a fresh preview.
The portal still asks you to confirm that the base is merged. A warning appears
when the base tip differs from the merge base.

Admins and users can preview code from repositories accessible to the configured
Git token. Limit that token to projects all these users may read. Viewers cannot
preview or launch reviews.

The server resolves both commits through the Git provider when creating a job.
Review details show the saved SHAs and the source repository for forks. The worker
fetches missing PR/MR commits through the target repository's
[GitHub PR ref](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/checking-out-pull-requests-locally)
or [GitLab MR ref](https://docs.gitlab.com/user/project/merge_requests/merge_request_troubleshooting/).
It checks out the saved head in detached mode. If a pinned commit is unavailable
after a force push, the job fails and you can launch a new review.

### Delivery and database upgrades

Run one portal instance per repository cache. Git operations on the same
repository are serialized inside the process. The Docker image pins OCR 1.15.4
and disables automatic CLI updates.

Migrations run at startup. Migration 007 leaves provider and model unknown for
past reviews. Older queued jobs pin the system default on their first run.
Jobs queued without SHAs resolve and save them on the first checkout. A running
job that already has a saved result is finalized during the upgrade.

PostgreSQL records each launch before the API responds. Redis uses a persistent
volume and an append-only file. The dispatcher checks pending jobs on launch,
on Redis connection and every 15 seconds. Workers renew a 90-second lease every
20 seconds. An interrupted attempt can be reclaimed after the lease expires.
After three interrupted attempts the job fails. Results and terminal status
are written atomically. If the worker dies after contacting the LLM and before
committing the result, recovery may still incur another model call.

## REST API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/auth/login` | Sign in |
| POST | `/api/auth/logout` | Sign out |
| GET | `/api/auth/me` | Current user |
| GET | `/api/llm-providers` | Available providers and models, system default and the user's effective selection |
| GET | `/api/repositories` | List repositories from the Git provider |
| GET | `/api/repositories/:id/branches` | List branches |
| GET | `/api/repositories/:id/pull-requests` | List open PRs / MRs |
| POST | `/api/reviews/preview` | Preview a Git diff without creating a job |
| POST | `/api/reviews` | Create a review job |
| GET | `/api/reviews` | List all reviews (visible to every user) |
| GET | `/api/reviews/:id` | Review details, logs and result |
| POST | `/api/reviews/:id/cancel` | Cancel a pending/running review (owner or admin) |
| GET | `/api/admin/users` | List users (admin) |
| GET | `/api/admin/repositories` | List known repositories (admin) |
| GET | `/api/admin/settings` | Provider settings and key availability (admin) |

### Launch contract

Send `repositoryId` and either `mode: "pr"` with `prNumber` or `mode: "branches"`
with `baseBranch` and `featureBranch` to the preview endpoint. Send the same
selection to the launch endpoint after confirmation, for example

```json
{
  "repositoryId": "org/app",
  "mode": "pr",
  "prNumber": 42,
  "llmProvider": "openai",
  "expectedLlmModel": "gpt-5.4",
  "baseMergedConfirmed": true,
  "previewBaseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "previewHeadSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "requestId": "110f4b24-7f6a-4a36-8a19-8ecefa733d04"
}
```

Use the preview response's `baseSha` and `headSha` and a fresh UUID per launch.
Choose `llmProvider` from the catalog. Omitting it uses `selectedProvider`.
The optional `expectedLlmModel` checks the displayed model against the
server configuration. A change returns HTTP 409 with `LLM_PROVIDER_CHANGED`.
Retry the same request with that UUID to get the existing job (HTTP 200).
A new job returns 201. Changed commits or conflicting reuse of the UUID return
409. Existing API clients may omit the SHA pair and UUID. In that case the
server pins the current selection on creation and each POST creates a job.

## Local development

Requires Node.js >= 20, Git >= 2.41.0, PostgreSQL and Redis.

```bash
npm install
DATABASE_URL=postgresql://user:pass@localhost:5432/ocr_portal \
QUEUE_URL=redis://localhost:6379/0 \
REPOS_CACHE_DIR=./data/repos REVIEWS_DIR=./data/reviews LOGS_DIR=./data/logs \
GIT_PROVIDER=github GIT_HOST=https://github.com GIT_TOKEN=... \
LLM_OPENAI_API_KEY=... LLM_OPENAI_MODEL=gpt-6.3-astra \
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=secret \
npm run dev
```

Running reviews locally also requires the OCR CLI
(`npm install -g @alibaba-group/open-code-review@1.15.4`). Use `OCR_NO_UPDATE=1`
to keep that version.

### Tests

After `npm ci`, run `npm test` with Node.js and Git. The tests use temporary
repositories, simulated provider responses and a local stand-in for the OCR CLI.
To include the queue integration suite, supply both test URLs in the environment.

```bash
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/ocr_test \
TEST_QUEUE_URL=redis://localhost:6379/1 npm test
```

Use test services. The integration suite creates and removes a unique PostgreSQL
schema and BullMQ queue. It needs permission to create schemas. It does not use
the portal's database or queue URLs as defaults.

## Project structure

```
src/
  server.js            entrypoint: migrations, seed, HTTP server, worker
  config.js            env-driven configuration
  db.js                PostgreSQL pool
  migrate.js           SQL migration runner
  migrations/          schema migrations
  seed.js              default admin seeding
  auth.js              sessions, login/logout/me
  providers/           GitHub / GitLab API clients
  services/
    repoCache.js       repository cache in /data/repos
    llmProviders.js    provider catalog, preferences and worker configuration
    ocrRunner.js       isolated OCR CLI execution
    reviewService.js   review job persistence and logs
    slackNotifier.js   optional Slack notifications
  queue/               BullMQ queue and worker
  routes/              repositories, reviews, admin endpoints
public/                web UI (vanilla JS SPA)
```
