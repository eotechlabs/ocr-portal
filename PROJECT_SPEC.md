# AI Review Hub - Project Specification

## Overview

AI Review Hub is a self-hosted web portal for running AI-powered code reviews on Git repositories.

The portal provides a simple UI where users can:

- Select a repository
- Select two branches (base branch and feature branch)

OR

- Select a Merge Request / Pull Request

Then choose the LLM provider and launch a review using Alibaba Open Code Review (OCR).

The application is deployed as a Docker container.

The system must support:

- GitHub
- GitHub Enterprise
- GitLab
- Self-hosted GitLab

through configuration.

---

# Goals

The main goal is to provide a centralized interface for AI code reviews.

Users should not need to:

- clone repositories manually
- run OCR manually
- remember OCR parameters
- interact with LLM APIs directly

Everything should be available through the web UI.

---

# High-Level Architecture

## Components

### Web Portal

Responsibilities:

- authentication
- repository selection
- branch selection
- review launch
- review history
- review results visualization

### PostgreSQL

Stores:

- users
- sessions
- review jobs
- review results
- repository metadata
- audit logs

### Redis

Stores:

- review queue
- background jobs

PostgreSQL is the source of truth for delivery. A job and its confirmation
log are inserted together. The dispatcher reconciles pending jobs and expired
worker leases with BullMQ at startup, on reconnect and every 15 seconds.
Each review has a stable queue ID. Workers renew the lease every 20 seconds
and can reclaim it after 90 seconds without renewal. Only the current attempt
may commit a result and final status, in one atomic operation. Cancellation
prevents subsequent writes of results. Limit interrupted runs to three attempts.

### OCR Runner

Runs inside the same container initially.

Responsibilities:

- clone repository
- update local repository cache
- execute OCR
- save results

Future versions may move OCR Runner into a dedicated worker container.

---

# Supported Git Providers

## GitHub

Configuration:

env GIT_PROVIDER=github GIT_HOST=https://github.com GIT_TOKEN=...

## GitHub Enterprise

env GIT_PROVIDER=github GIT_HOST=https://github.company.com GIT_TOKEN=...

## GitLab

env GIT_PROVIDER=gitlab GIT_HOST=https://gitlab.com GIT_TOKEN=...

## Self-hosted GitLab

env GIT_PROVIDER=gitlab GIT_HOST=https://gitlab.company.com GIT_TOKEN=...

---

# Repository Cache

Repositories must be cached locally.

Directory:

text /data/repos

Example:

text /data/repos/ github/ backend-api/ frontend/ gitlab/ payments/

The system must:

- clone repository on first usage
- perform git fetch on subsequent runs
- reuse cached repository

Never clone a fresh repository for every review.

---

# Review Creation Flow

## Selector Search / Filtering

Repositories may contain hundreds of branches and dozens of open
PRs / MRs, so plain dropdowns are not usable.

On the New Review page all three selectors must be searchable
comboboxes with type-to-filter:

- repository selector
- base / feature branch selectors
- pull request / merge request selector

Requirements:

- the user types a query and the list is filtered as they type
  (debounced)
- filtering is performed server-side via the `search` query parameter
  on the corresponding API endpoints
- providers use native API search where available (GitLab projects,
  GitLab branches); otherwise the provider paginates through the
  listing API and filters results server-side (GitHub)
- matching is case-insensitive substring match; for PRs / MRs the
  query matches number, title, source branch and target branch

## Diff preview and pre-launch confirmation

Before confirmation, the UI shows the Git diff from the common ancestor
to the head commit for the selected branches or PR/MR. Show both commit
SHAs, the merge base if different, file and line counts, and a highlighted
patch. Mark partial output at 256 KiB or 3,000 lines. Show the full counts
even when the patch is truncated. Hide the launch action for an empty diff.
Preview requires admin or user access and does not create a job or run OCR.

Users must confirm the base branch has already been merged into the feature
branch. Warn when the base tip is not an ancestor of the selected head.

Before launching a review the portal must:

- show a warning explaining this requirement
- require the user to explicitly confirm it every time

The review job is created only after this confirmation. The API rejects
review creation requests without the confirmation flag, and the
confirmation is recorded in the review job logs.

## Branch Comparison Mode

User selects:

- repository
- base branch
- feature branch

Example:

text Repository: backend-api Base branch: main Feature branch: feature/user-search

The portal resolves both branch tips through the provider and stores their
full commit SHAs when creating the job. The worker checks out the saved head
in detached mode and passes both SHAs to OCR.

---

## Pull Request / Merge Request Mode

User selects:

- repository
- pull request / merge request

The portal automatically resolves:

- source repository and branch
- target branch
- source and target commit SHAs

The worker can fetch the PR/MR head through the target repository, including
for forks. If either pinned commit cannot be obtained, the job must fail.
Only jobs queued before the migration may resolve revisions at execution time.

---

# OCR Integration

OCR is installed inside Docker image.

Installation:

`npm install -g @alibaba-group/open-code-review@1.15.4` with `OCR_NO_UPDATE=1`.

OCR is executed through child process execution.

Example:

`ocr review --from <base-sha> --to <head-sha> --format json --audience agent`

The application must capture:

- stdout
- stderr
- exit code

and store results.

---

# Suggestion Diff Rendering

OCR findings contain code suggestion blocks:

text EXISTING CODE: ... SUGGESTION CODE: ...

Example OCR output:

text EXISTING CODE: <img src="logo.png" width="120" height="40"> SUGGESTION CODE: <img src="logo.png" alt="Company logo" width="120" height="40">

The portal must display such suggestions as git-style diffs:

text - <img src="logo.png" width="120" height="40"> + <img src="logo.png" alt="Company logo" width="120" height="40">

Implementation:

- diffs are generated server-side with the `diff` npm package when the
  review result is saved
- suggestion blocks are taken from parsed OCR JSON findings
  (`existing_code` / `suggestion_code`); when JSON parsing fails, the
  raw OCR output is scanned for `EXISTING CODE:` / `SUGGESTION CODE:`
  text blocks
- unified diffs are generated per suggestion

The system must store:

- raw OCR output
- parsed suggestions
- generated diff (unified format)

When rendering suggestions, the UI must strip all unified diff
metadata lines and show only the actual diff content lines:

- lines starting with `--- `
- lines starting with `+++ `
- lines starting with `@@`

If suggestion parsing or diff generation fails, the UI falls back to
the raw OCR output. Diff generation failures must never fail the
review job.

Keep diffs out of Slack notifications. Include the provider and model
recorded on the review when known.

---

# LLM Configuration

Each provider has one server-configured model. The portal supports Anthropic
Messages, OpenAI Responses and OpenAI Chat Completions through OCR 1.15.4.
Use Responses for GPT-6 Astra on the official OpenAI endpoint. A custom
gateway selects Responses by specifying a URL ending in `/responses`.
Report the HTTP status and recognized failure identifiers when available.
Keep raw provider error messages and private OCR session files out of the logs.

| Provider | API key | Model | Optional endpoint |
| --- | --- | --- | --- |
| Anthropic | `LLM_ANTHROPIC_API_KEY` | `LLM_ANTHROPIC_MODEL` | `LLM_ANTHROPIC_URL` |
| OpenAI | `LLM_OPENAI_API_KEY` | `LLM_OPENAI_MODEL` | `LLM_OPENAI_URL` |

Offer providers with a key, a single model and a valid endpoint. Use the
user's last launched provider, then `LLM_DEFAULT_PROVIDER`, then the first
available provider. Keep the legacy OCR settings as a unit for a provider
without new settings.

Save the provider preference and create the job in one transaction. Replays
and failed launches leave preferences unchanged. Pin the provider and model
on the job. Fetch credentials at execution time and pass only that provider's
settings to OCR. A disabled provider must fail its existing jobs. Preserve
unknown historical values and pin the system default for pre-007 jobs at
their first execution.

---

# Authentication

Initial version:

- local authentication
- email + password

Future:

- GitHub OAuth
- GitLab OAuth
- SSO

---

# User Roles

## Admin

Can:

- configure providers
- view all reviews
- manage users

## User

Can:

- run reviews
- view all reviews on the dashboard (including who started each review)
- cancel only own reviews

## Viewer

Read-only role.

Can:

- view the dashboard and all reviews (including who started each review)
- view review details, logs and results

Cannot:

- create reviews (the New Review page is hidden in the UI and
  `POST /api/reviews` returns 403)
- cancel reviews

---

# User Management

User management is available only to admins.

Admins can:

- create users (email, password, role)
- change user roles
- reset user passwords
- delete users

Rules:

- an admin cannot change their own role
- an admin cannot delete their own account
- a user with existing reviews cannot be deleted
- passwords are stored only as bcrypt hashes, never raw

---

# Review Statuses

Possible states:

text pending running completed failed cancelled

---

# Review Result Storage

Store:

- repository
- branch names, source repository and pinned commit SHAs when available
- LLM provider and model pinned at launch
- pull request information
- OCR output (raw)
- parsed suggestions with generated diffs
- token usage (input / output / total tokens), when reported by OCR
- execution logs
- execution time
- user

Token usage is optional: if it is not present in the OCR output the
UI shows "Tokens: N/A". Token parsing failures must never fail the
review job; a warning is logged and the raw OCR output is kept.

Example:

json { "repository": "backend-api", "baseBranch": "main", "featureBranch": "feature/login", "status": "completed", "durationSeconds": 42 }

---

# Database Schema

## users

text id email password_hash role preferred_llm_provider created_at

## repositories

text id name provider external_id created_at

## review_jobs

text id repository_id user_id status base_sha head_sha source_repository llm_provider llm_model request_id attempt lease_until created_at started_at finished_at

## review_results

text id review_job_id ocr_output_json suggestions_json input_tokens output_tokens total_tokens summary created_at

---

# REST API

## Authentication

http POST /api/auth/login POST /api/auth/logout GET /api/auth/me

## Repositories

http GET /api/repositories GET /api/repositories/:id/branches GET /api/repositories/:id/pull-requests

All three endpoints accept an optional `search` query parameter for
server-side filtering (case-insensitive substring match):

http GET /api/repositories?search=backend GET /api/repositories/:id/branches?search=feature/login GET /api/repositories/:id/pull-requests?search=login

## Reviews

Authenticated `GET /api/llm-providers` returns `providers` (ID, name, model),
`defaultProvider` and `selectedProvider`. On launch, the optional `llmProvider`
selects a configured provider. The optional `expectedLlmModel` guards against
configuration changes with HTTP 409. Only the server sets the model and credentials.

http POST /api/reviews/preview POST /api/reviews GET /api/reviews GET /api/reviews/:id POST /api/reviews/:id/cancel

Preview and launch resolve the selected commits through the configured
provider. The UI sends the preview's SHAs as `previewBaseSha` and
`previewHeadSha` on launch. Reject stale previews with HTTP 409. Require
`baseMergedConfirmed: true` on launch. A `requestId` UUID identifies a
single launch per user, including retries. API clients may omit both
preview SHAs and may omit the UUID for backwards compatibility.

`GET /api/reviews` supports server-side pagination via optional query
parameters:

- `page` — 1-based page number (default: `1`)
- `limit` — page size (default: `20`)

The response must include both the current page of reviews and pagination
metadata (`total`, `page`, `limit`) so the UI can render page controls
without loading every review at once.

## Administration (admin only)

http GET /api/admin/users POST /api/admin/users PATCH /api/admin/users/:id DELETE /api/admin/users/:id GET /api/admin/repositories GET /api/admin/settings

---

# UI Pages

All dates are displayed in European format with 24-hour time, using a
single shared formatter:

text 11/06/2026, 17:19:21

## Sidebar

All authenticated pages share a left sidebar with navigation links and a
user box pinned to the bottom (email, role, sign-out button).

The sidebar must always span the full viewport height (100%). Only the
main page content area scrolls; the sidebar itself must not scroll.

Below the user box, display installed versions in muted small text:

- **ocr-portal** — application version from `package.json` (`version` field)
- **open-code-review** — installed version of the global
  `@alibaba-group/open-code-review` package (read at runtime from the OCR
  CLI, e.g. `ocr --version`)

Both versions must be visible on every authenticated page.

## Login

Email/password authentication.

## Dashboard

Available to all authenticated users. Every user sees all reviews
and who started each of them.

Displays:

- review statistics (counts across all reviews, not only the current page)
- paginated reviews list with the saved provider, model and total token usage

The reviews table must not load every review at once. Use server-side
pagination with page controls (previous / next and current page indicator).
Default page size: 20 reviews.

## New Review

Allows selecting:

- repository
- branch mode
- PR/MR mode
- review provider with the model in parentheses

and previewing the changes before confirming the launch.

Switching providers preserves the Git preview and changes the launch UUID.
Show the selected provider and model again at confirmation. If no provider
is configured, allow previews and disable launching.

Repository, branch and PR/MR selectors are searchable comboboxes:
the user types a query and matching items are loaded from the server
(see "Selector Search / Filtering").

## Review Details

Displays:

- status
- provider and model recorded at launch, when available
- base and head SHAs when recorded, plus the source repository for forks
- logs
- OCR output (suggestions rendered as git-style diffs, raw output as
  fallback)
- execution metadata
- token usage next to duration ("Tokens: N/A" when unavailable)

## Administration

Available only to admins.

Displays:

- users
- repositories
- read-only Git and LLM settings including key availability and default provider

User management:

- create users
- change user roles
- reset user passwords
- delete users

---

# Slack Notifications

The system must support optional Slack notifications.

When a code review finishes, fails or is cancelled, the system may send a
notification to a configured Slack channel.

Configuration must be done through environment variables:

- `SLACK_ENABLED`
- `SLACK_BOT_TOKEN`
- `SLACK_CHANNEL_ID`
- `SLACK_NOTIFY_ON_SUCCESS`
- `SLACK_NOTIFY_ON_FAILURE`
- `SLACK_NOTIFY_ON_CANCELLED`

Slack notifications must be optional.

If `SLACK_ENABLED=false`, the system must not send Slack messages.

If Slack variables are missing, the application must still start normally,
but Slack notifications should be disabled or skipped with a clear log
message.

Notification failures must never affect the review job itself.

---

# Logging

All operations must be logged.

Examples:

text User started review Repository cloned OCR started OCR finished Review failed

Logs must be visible in UI.

---

# Future Enhancements

- Multiple review engines
- Claude Code integration
- Codex integration
- Gemini integration
- Scheduled reviews
- Webhooks
- PR comment publishing
- Email notifications
- Review templates
