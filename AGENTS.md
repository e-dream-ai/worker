# AGENTS.md — worker

## Overview

Worker service that takes generation jobs (video, image, upscaling, animation) from BullMQ queues, runs them on RunPod or fal.ai, and passes the results on to the video service. It also serves the Bull Board dashboard and has command-line tools for marketing emails and RunPod endpoints.

Setup, environment variables, adding a model, and the command-line tools are described in `README.md`.

## Stack

- **Language:** TypeScript, ES modules (imports of local files end in `.js`)
- **Runtime:** Node.js 26 (`engines` sets it for Heroku)
- **Package manager:** pnpm 12, not npm. Settings are in `pnpm-workspace.yaml`
- **Job queue:** BullMQ on Redis. `backend` puts the jobs on the queues, so queue names must match there
- **Web server:** Express, for Bull Board only
- **Tests:** Vitest. Providers are mocked, so no keys or Redis are needed

## Commands

```bash
pnpm install              # Install dependencies
pnpm build                # Compile TypeScript to dist/
pnpm lint                 # ESLint, including Prettier formatting
pnpm typecheck            # Type check, tests included
pnpm test                 # Unit tests
pnpm marketing:send       # Send marketing emails (run pnpm build first)
pnpm marketing:clean      # Show what the email queue holds; with --yes, delete all of it
pnpm runpod               # Status of the RunPod endpoints (needs RUNPOD_API_KEY)
```

Pass options directly, without an extra `--`: `pnpm marketing:send --template-id tpl_123 --dry-run`.

**Do not run `pnpm dev` or `pnpm start` against the stage or alpha Redis.** The worker starts taking real jobs from the deployed one. Check `REDISCLOUD_URL` and `REDIS_HOST` in `.env` first, and use a local Redis.

## Project structure

```
src/
  index.ts             # Entry point: registers the workers, serves Bull Board
  config/              # RunPod endpoints, models and per-model settings
  providers/           # fal.ai provider
  workers/
    worker.factory.ts  # Creates BullMQ workers and reports failed jobs
    job-handlers.ts    # RunPod job handlers
    fal-handlers.ts    # fal.ai job handlers
    image-normalize.handler.ts
    marketing-email.worker.ts
  services/            # RunPod jobs and status, R2 uploads, images, video service client
  shared/              # env.ts (all environment variables), Redis and R2 clients
  utils/
  runpod-admin/        # Code behind runpod-cli.ts
  marketing-cli.ts, marketing-clean.ts, marketing-worker.ts, runpod-cli.ts
```

## CI

`.github/workflows/test.yml` runs lint, type check and tests, then starts the worker with production packages only. That last step catches packages that fail when they are loaded, which types and tests do not.

## Deployment

Heroku deploys on push: `stage` to the stage worker and `main` to production (alpha). A deploy restarts the worker. Open pull requests into `stage`, test there, then release with a `stage` → `main` pull request, merged with a merge commit and not squashed.

Bull Board is at `/admin/queues` (user `admin`, password `ADMIN_PASS`).
