# CrossDrive backend

The API for the CrossDrive Missions iOS and Android apps.

Node 24, TypeScript, Hono, Postgres (Neon) with Drizzle, tested with Vitest and PGlite.

## Run it locally

1. Install Node 24.
2. `npm ci`
3. Copy `.env.example` to `.env` and fill in the values. Never commit `.env`.
4. `npm run dev` starts the API on http://localhost:3000 and restarts on changes.
5. Open http://localhost:3000/health. It should show `{"ok":true}`.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Runs every test once (each test gets its own in-memory Postgres) |
| `npm run test:watch` | Reruns tests as files change |
| `npm run typecheck` | Checks types without running anything |
| `npm run dev` | Starts the API locally with `.env` |
| `npm start` | Starts the API (used by the host) |
| `npm run db:generate` | Writes a migration from changes in `src/db/schema.ts` |

## Settings

| Name | Required | Notes |
|---|---|---|
| `DATABASE_URL` | Yes | Neon's pooled (`-pooler`) connection string |
| `DATABASE_URL_DIRECT` | For migrations | Neon's direct connection string |
| `BETTER_AUTH_SECRET` | Yes | At least 32 random characters |
| `APP_ORIGIN` | Yes | The API's public address; must be `https://` in production |
| `RESEND_API_KEY` | Yes | Resend API key (starts with `re_`); sends verification and reset emails |
| `EMAIL_FROM` | Yes | Sender, e.g. `Crossdrive <hello@your-domain>` |
| `PORT` | No | Defaults to 3000 |
| `NODE_ENV` | No | `development`, `test` or `production` |

The server refuses to start if a required setting is missing or invalid.

## Preview server

`render.yaml` describes a free server on Render. After a merge into `develop`,
GitHub Actions runs the checks, migrates the preview database, then tells
Render to deploy that commit. It needs two repository secrets, and skips the
deploy without them:

| Secret | Where it comes from |
|---|---|
| `PREVIEW_DATABASE_URL_DIRECT` | Neon, the preview branch's direct connection string |
| `RENDER_DEPLOY_HOOK_URL` | Render, the service's Settings > Deploy Hook |

The free server sleeps after 15 minutes without a request and takes about a
minute to wake. Timed jobs don't run while it sleeps; they run when it wakes.

## Branches

Work happens on a branch per story and reaches `develop` through a pull request.
Checks (type check, tests, `npm audit`) run on every pull request.
