# Free demo deployment

The frontend, Fastify API, SSE gateway and asynchronous BullMQ worker run together in one Render Docker web service. Neon supplies PostgreSQL. Render Key Value supplies the Redis-compatible queue, GEO index and Pub/Sub. There is one HTTPS application URL, so a separate frontend host, CORS setup and frontend secrets are unnecessary.

`render.yaml` defines only Free Render resources and disables automatic application deployments. It contains no credentials. Provisioning is separate from editing this file. You perform every Git push yourself.

## Singapore preparation status

The local Blueprint targets Singapore for the app and Redis, with distinct names `tomato-live-singapore` and `tomato-live-redis-singapore`. PostgreSQL uses the existing **Singapore** Neon Free project `tomato-live-singapore`, database `tomato`, with compute capped at 0.25 CU. All selected services are in Singapore. The Frankfurt PostgreSQL project `tomato-live-demo` is retained separately and is not selected. Do not create another PostgreSQL database or delete either existing Neon project.

The Frankfurt Redis instance `tomato-live-redis` has been deleted following explicit authorization. Its Free replacement `tomato-live-redis-singapore` is available in **My Workspace**, with external access blocked and `noeviction` enabled. Frankfurt PostgreSQL remains intact. The existing unapproved Render Blueprint still describes Frankfurt; do not approve its old plan.

Render permits only one Free Key Value instance per workspace. Reuse the existing Singapore instance through Blueprint adoption (`existingResources: adopt` when using the Render connector), rather than trying to create a duplicate. Review the plan to ensure it captures the intended Singapore Redis and creates or adopts only the intended app. Do not select a paid plan to get past a limit.

The Free web service `tomato-live-singapore` is now live at [the frontend](https://tomato-live-singapore.onrender.com) and [API documentation](https://tomato-live-singapore.onrender.com/docs). It was created directly through Render using the already-pushed application commit `af171b2`, so no local changes needed to be pushed to deploy it. The application source is unchanged by the later region-only configuration edits. The service runs the Dockerfile, uses the Singapore Neon project over verified TLS and Singapore Redis over the private network, and has automatic deployments disabled.

These local configuration edits have not been pushed. They do not automatically manage the live service yet. After your next push, an optional Singapore Blueprint must **adopt both existing Singapore resources**, with automatic sync disabled. Review the plan carefully to avoid duplicate Free resources or resetting environment values. Keep the old Frankfurt Blueprint unapplied. The live database URL and random JWT signing key are stored only in Render environment settings; they are absent from this repository.

Public checks passed for health/readiness, frontend assets and OpenAPI; all four browser regression tests passed against the public origin, including the full order lifecycle, moving rider, pause/resume, SSE tracking and mobile layout. Separate API checks passed for idempotency, ownership, payment signatures and replay rejection. Regular browser tests stub AI replies. After the existing local Gemini key was securely configured in Render and the service redeployed, the separate opt-in live browser test passed two real Gemini support requests with `mode=ai_tools`, no fallback, moving GPS/ETA and a complete order through delivery. It reported zero browser errors. The sanitized report is under ignored `test-results/`; the provider key is absent from source control. Configure future key changes directly in Render's Environment page and redeploy.

## What “free” covers

This is a demonstration deployment, not an always-on production service. Check each dashboard still shows Free before creating resources. Keep paid upgrades, auto-upgrades and paid add-ons disabled. Existing account-wide usage can reduce your available allowance.

- Render's Free web service sleeps after 15 minutes without inbound activity and may take about a minute to wake. While asleep, its in-process dispatch worker does not run. Open the frontend and wait for Connected before demonstrating dispatch; do not promise assignment within seconds while the service sleeps.
- Free Render Key Value is Redis-compatible (new instances use Valkey). Its contents are lost on restart. PostgreSQL retains orders and assignments; reconciliation can recreate dispatch work and expire outstanding offers after the application wakes. GPS needs fresh rider pings, and SSE clients reconnect. This does not make the free queue durable.
- Neon Free has storage, compute and transfer quotas. The one-second reconciliation loop queries PostgreSQL while the app is awake, so it can keep Neon compute active. Free does not mean unlimited compute. Avoid unattended simulators and keep-alive services.
- Render's own free PostgreSQL expires after 30 days, so this setup uses Neon instead.
- Gemini has separate model/account quotas and billing. Free infrastructure does not guarantee free Gemini calls. Leave its key unset for the labelled factual fallback, or use an API project whose quota/billing you have checked. No Gemini model/provider change is required for deployment.

Official limits: [Render Free](https://render.com/docs/free), [Render Key Value](https://render.com/docs/key-value), [Neon Free](https://neon.com/docs/introduction/plans). Plan details can change.

## 1. Create PostgreSQL on Neon

1. Sign in at [Neon Console](https://console.neon.tech/). Reuse the existing **Free** project `tomato-live-singapore`, database `tomato`.
2. PostgreSQL is in **AWS Singapore** (`aws-ap-southeast-1`), matching the app and Redis. Keep the app and Redis together for Render private networking; PostgreSQL connects separately over verified TLS.
3. Use a dedicated, empty database for this application. Do not reuse a production database: the app creates its schema automatically at startup.
4. Open **Connect**, choose the intended database/role, and copy the PostgreSQL connection URL privately. Use the direct URL for this single-instance demo; the migration uses transaction-scoped locks and the pool is limited to ten connections.
5. Use `sslmode=verify-full` in that URL. If the console provides `sslmode=require`, replace only that query parameter with `sslmode=verify-full`, preserving the hostname, credentials and other parameters. This enables server-certificate verification. Never disable TLS certificate verification to fix a connection error.

Put this URL only in Render's `DATABASE_URL` secret setting. Do not put it in `render.yaml`, the README, screenshots, chat or frontend JavaScript.

## 2. Review and push the prepared source yourself

The deployment files are prepared locally. After reviewing the changes, perform your own final push to your GitHub repository. The hosting service cannot build unpushed local changes. No command here pushes automatically, and the Blueprint does not contain a hardcoded repository URL.

Your existing walkthrough Word/PDF/Markdown files remain locally excluded from Git. `.env`, `.env.*` and local deployment credentials remain ignored and excluded from the Docker build. Check `git status --short` before pushing. Commit only files you intend to publish.

## 3. Import the Render Blueprint

1. Sign in at [Render](https://dashboard.render.com/). Use a workspace with a Free web-service allowance and no existing Free Key Value instance, or reuse your existing compatible instance through manual configuration instead of creating a second one.
2. Choose **New → Blueprint**, connect your repository and select the branch you just pushed. Use `render.yaml` from the repository root.
3. For this existing deployment, adopt the existing Singapore web service and Key Value instance instead of creating duplicates. For a fresh deployment, confirm the plan lists **one Free web service** and **one Free Key Value instance**. Do not approve a paid plan if the Free option is unavailable.
4. Provide the prompted environment values using the table below. For optional Gemini, leave the value empty if the form allows; otherwise omit that variable from the initial creation form and add it in the web service's Environment page later.
5. Apply the Blueprint. Render builds the Dockerfile and starts the API. SQL migrations run automatically before the server listens; there is no paid pre-deploy job or shell command to run.
6. Open the assigned `https://…onrender.com` URL. The frontend lives at `/`, API docs at `/docs`, and API endpoints under `/api`.

### Environment variables

| Variable | How it is supplied |
| --- | --- |
| `DATABASE_URL` | Private Neon connection URL with `sslmode=verify-full`; entered in the Render dashboard |
| `REDIS_URL` | Private connection string injected from the Blueprint's Key Value service |
| `JWT_SECRET` | Cryptographically random signing key in Render environment settings; keep stable across deployments. The live service received a separately generated random key; a future Blueprint preserves it with `generateValue: true`. |
| `PAYMENT_WEBHOOK_SECRET` | For a private/general deployment, generate a new random secret of at least 32 characters and configure your mock provider to use it |
| `GEMINI_API_KEY` | Optional server-only Gemini key; enter directly into Render, never into the frontend |
| `GEMINI_MODEL` | Existing configured model, `gemini-3.5-flash-lite` |
| `ENABLE_EVAL_ENDPOINTS` | `true` for the current challenge demonstration; see evaluation mode below |
| `RUN_WORKER` | `true`; dispatch still runs asynchronously outside HTTP handlers |
| `DB_POOL_MAX` | `10`, reducing connections on the free PostgreSQL tier |
| `DB_CONNECT_TIMEOUT_MS` | `15000`, allowing more time for a sleeping database to resume |
| `PORT` | Supplied automatically by Render; do not copy your local port setting |

The Blueprint sets non-secret runtime values. For secrets marked `sync: false`, later changes must be made directly on the Render service's Environment page; re-importing the Blueprint does not overwrite those values. Never export a populated environment group to Git.

### Redis-compatible storage security

The Blueprint blocks external access with `ipAllowList: []` and uses `noeviction` because evicting queue keys can corrupt job processing. The application and datastore are in the same workspace and region and communicate over Render's private network. The private `redis://` URL is not a public TLS connection; external database URLs require authenticated TLS.

For additional isolation from other services in your Render workspace, enable **Internal Authentication** on the Key Value service, then sync/redeploy the Blueprint so the injected connection string includes credentials. On a new empty instance, do this before creating demo data. Enabling it restarts the free datastore and clears its contents. Never open public access to `0.0.0.0/0` just to connect locally. If you override `REDIS_URL` manually, copy the complete authenticated internal URL into Render's secret environment settings and keep it out of source control.

### Evaluation and frontend demo mode

The current public challenge deployment enables unauthenticated synthetic actor creation and the signed mock-payment helper so that the evaluator and **Create demo workspace** button work. The required Render settings are:

```text
ENABLE_EVAL_ENDPOINTS=true
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
```

The webhook value above is the public fixture specified by the challenge, not a production secret. Evaluation mode lets visitors create synthetic actors and confirm mock payments. Use only fake orders and data; disable evaluation mode when the assessment ends. Real payment credentials must use a different deployment. Do not change the JWT signing key just to enable demo mode.

## 4. Verify the deployment

Run these from your local checkout after Render shows a successful deploy:

```sh
npm run deploy:smoke -- https://YOUR-SERVICE.onrender.com
```

This performs read-only checks of health, PostgreSQL/Redis readiness, frontend assets and OpenAPI. It does not ask for secrets, create actors or consume Gemini quota. The first request allows up to two minutes for a sleeping service to wake. A pass does not prove dispatch, SSE or provider tool calling; verify those in the browser next.

For a demo deployment with evaluation enabled:

1. Open the frontend, wait for Connected and create a demo workspace.
2. Place an order, pay it with the mock helper, then accept and mark it ready as the restaurant.
3. Accept the offer as the rider and follow the animated position and ETA. Confirm pickup, then delivery.
4. Ask support where the order is. A real Gemini result should show `ai_tools`; `tool_fallback` is explicit fallback, not proof of a real provider call.
5. Reload and confirm the delivered order is still present. Share the HTTPS frontend URL and `/docs` URL for assessment.

You can also run `npm run test:live` with `FRONTEND_BASE_URL` set to the deployed origin, after reviewing that test's synthetic writes and Gemini usage. It requires evaluation mode and a working Gemini key on the **server**. The key never needs to be set in the browser.

## Optional private configuration check

If you want a local check before entering values in Render, place cloud-only settings in the ignored `.env.deploy.local`. Do not overwrite your working `.env`. Include `NODE_ENV=production`, `RUN_WORKER=true`, `DB_POOL_MAX=10`, the selected evaluation flag and the required secret variables. This file is optional; Render remains the source of deployed secrets.

```sh
npm run deploy:check
```

This checks formatting and required values without connecting or printing them. It cannot verify credentials, dashboard network rules, plan prices or server availability. A Render private Redis hostname will not be reachable from your laptop, which is expected.

## Troubleshooting and updates

- **First load is slow:** allow the free web service to wake. Do not add an uptime pinger to evade its idle policy.
- **Startup fails before HTTP listens:** check the Neon URL, verified TLS, region and secret configuration in Render. Share sanitized error codes, not environment screenshots or connection URLs.
- **`/health` succeeds but `/ready` fails:** the process is running, but PostgreSQL or Redis is unavailable. Check free-plan limits, connection strings and internal authentication. Liveness health checks intentionally avoid querying a sleeping database.
- **No demo button:** enable evaluation mode and redeploy as described above. The default is intentionally off.
- **No dispatch after waking:** keep the page open, resume rider pings and allow reconciliation to run. Old offers may have expired while the worker slept.
- **Redis reports OOM:** stop the simulator, wait for job/location cleanup and inspect memory usage. `noeviction` deliberately rejects writes instead of silently deleting queue keys; the free plan is not sized for the full load benchmark.
- **Gemini fallback:** check the provider's quota and key in Render, then redeploy. Hosting PostgreSQL and Redis for free does not remove provider limits.
- **Updates do not appear after your next push:** auto-deploys are off. In Render select **Manual Deploy → Deploy latest commit** after reviewing the new commit.
- **Secrets were exposed elsewhere:** rotate the affected provider credential and replace the dashboard value. Deleting a key from a current file does not remove it from an already published history.

Public verification establishes the demo behavior recorded above, not production capacity. The full 300-order load benchmark has not been repeated on these free cloud resources.
