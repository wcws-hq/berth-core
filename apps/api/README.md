# @wcws/api

The control plane: Hono HTTP server, tRPC API (`/api/trpc`), Better Auth (`/api/auth/*`), static web app,
health endpoints. Domain features live in modules. This file is the contract for adding one.

```
src/
  main.ts          process entry: logging, keyring, migrate, listen, graceful shutdown
  bootstrap.ts     createRuntime(config): db + migrations + keyring + auth (shared with tests)
  app.ts           createApp(deps): middleware order, routes, static site
  config.ts        zod-validated env -> Config
  auth.ts          Better Auth factory, exposed endpoint allowlist, createPasswordUser
  context.ts       per-request context: who is calling, active org, permission set
  trpc.ts          procedure builders, audit export, meta rules
  audit.ts         audit.record(ctx, entry, tx?)
  errors.ts        AppError / Postgres error -> TRPCError mapping
  pagination.ts    PageInput, cursor helpers, toPage
  rate-limit.ts    in-memory limiter used by HTTP middleware and procedure meta
  router.ts        appRouter + AppRouter, composed from modules/index.ts
  modules/<name>/  index.ts, router.ts, service.ts, *.test.ts
test/              harness.ts (real Postgres per test file), invariants test
```

## Run it

```bash
bash scripts/db-up.sh          # dev Postgres (container wcws-postgres), writes data/.env
pnpm --filter @wcws/api dev    # tsx watch; needs nothing else
```

`data/.env` supplies `DATABASE_URL` when it is not in the environment. On first run with no users the API writes
`data/.setup-token` (0600) and logs `http://127.0.0.1:4100/setup#token=...`. `pnpm wcws setup-token`
prints it again. Setup closes permanently when it completes.

Environment: `WCWS_DATA_DIR`, `DATABASE_URL`, `WCWS_BASE_URL`, `WCWS_GATEWAY_URL`, `WCWS_SECRET_KEY` (optional base64 32 bytes,
otherwise `data/keys/master.keys.json`), `WCWS_LOG_LEVEL`, `WCWS_BIND`, `WCWS_PORT` (4100), plus
`WCWS_TRUSTED_ORIGINS` (extra browser origins, e.g. a Vite dev server), `WCWS_TRUST_PROXY`,
`WCWS_ALLOW_INSECURE_HTTP` (the API refuses to start on a non-loopback `WCWS_BIND` with an http `WCWS_BASE_URL` unless this is `true`), `WCWS_WEB_DIST`,
`WCWS_MIGRATIONS_DIR`, `BETTER_AUTH_SECRET` (else generated into `data/keys/auth.secret`).

## Adding a module

1. Create `src/modules/<name>/` with `index.ts`, `router.ts`, `service.ts` (logic that is not just wiring) and tests.
2. `index.ts`:

   ```ts
   import { defineModule } from "../../module";
   import { fooRouter } from "./router";

   export const module = defineModule({
   	name: "foo",                      // router key; web calls trpc.foo.*
   	router: fooRouter,
   	health: async () => { /* optional, throw when unhealthy; shown by system.health */ },
   });
   ```

   `defineModule` keeps the literal name and router type so `AppRouter` stays fully typed. Do not annotate the
   constant as `ApiModule`, that widens it.
3. Append one import and one entry in `src/modules/index.ts`. Nothing else changes: `AppRouter` is derived from that tuple.
4. Modules may import another module's `service.ts` (for example `settings/service.ts`), never its router.

Existing modules: `compose` (stacks), `tag`, `setup`, `me`, `org`, `passwordReset`, `role`, `project`, `environment`, `service`, `secret`, `certificate`, `audit`, `settings`,
`logs`, `system`. Still to add (names are a contract): `deployment`, `node`, `registry`, `gitProvider`, `database`,
`backup`, `template`, `metrics`. Tables for all of them already exist in `@wcws/db`.

Automation modules: `notification` (channels, rules, delivery history; the pipeline starts with `startNotifications` from `main.ts`) and
`schedule` (per-service cron jobs; `startScheduleScheduler`). They talk to the rest of the API only through the in-process bus in
`src/events.ts`: publish with `publishPlatformEvent`, never import the notification module from a source.

There is no bare `service.delete`: a service is removed with `service.remove`, which takes the workload off its node
first (a plain row delete would leave it running). Projects and environments still refuse to be deleted while they
contain services. `backup.restore` returns as soon as the restore has started (`restoreStatus: "running"` on the run);
the outcome is the run's `restoreStatus` and a `restore` event on `backup.events`.

## Procedure builders

Every procedure is built from one of three builders. Each sets the required access meta; a middleware rejects
anything that does not carry exactly one of `perm`, `public`, `authenticated` (fail closed), and
`src/router.test.ts` enumerates the router to prove it.

```ts
import { audit, authedProcedure, orgProcedure, publicProcedure, router } from "../../trpc";

export const fooRouter = router({
	// Needs resource:action in the active organization. ctx.org and ctx.repo are guaranteed.
	list: orgProcedure("service", "read").input(PageInput).query(({ ctx, input }) => { ... }),

	// Any signed-in user, no organization needed.
	whoami: authedProcedure.query(({ ctx }) => ctx.user),

	// No session. Needs an entry in PUBLIC_ALLOWLIST in router.test.ts. Rate limit it.
	status: publicProcedure.meta({ rateLimit: { name: "foo.status", max: 30, windowSec: 60 } }).query(() => ...),
});
```

Context (`ctx`): `deps` (db, handle, keyring, config, auth, limiter, modules), `requestId`, `ip`, `userAgent`, `user`,
`session`, `via` (`"session"` or `"apiKey"`), `org` (`{ orgId, slug, name, role }`), `perms` (resolved permission set).
`orgProcedure` adds `ctx.repo` (org-scoped repository) and `ctx.withTx`.

`meta.rateLimit` works on any builder: `.meta({ rateLimit: { name, max, windowSec } })`, keyed by user (or IP when
public). Use it for expensive or abusable procedures (secret reveal, chain verification, deploy, terminal).

### Mutations: one transaction, audit included

```ts
create: orgProcedure("project", "create")
	.input(z.object({ name: z.string() }))
	.mutation(({ ctx, input }) =>
		ctx.withTx(async (tx, repo) => {
			const row = await repo.insert(project, { id: newId("prj"), name: input.name, slug: ... });
			await audit.record(ctx, { action: "project.create", resourceType: "project", resourceId: row.id, resourceName: row.name }, tx);
			return toDto(row);
		}),
),
```

- `repo` (`scoped(tx, orgId)` from `@wcws/db`) forces `organization_id` on every select, insert, update and delete. Never
  query an org-owned table without it. Joins and aggregates use `repo.where(table, ...conds)` to get the org filter.
- Passing `tx` to `audit.record` makes the change and its audit entry commit or roll back together. The entry joins the
  global hash chain under an advisory lock, so keep transactions short.
- Audit actions come from `AUDIT_ACTIONS` in `@wcws/shared`. Never put secret values in `metadata`.
- Reading a missing or foreign row must look the same: `found(row, "Thing")` throws `NOT_FOUND`.

### Errors

Throw `new AppError(code, message, details?)` from `@wcws/shared`. `message` reaches the client, `details` is logged only.
Postgres unique/foreign-key violations map to `CONFLICT`. Anything else becomes a generic 500 and is logged with the
request id. The client sees `error.data.appCode` and, for bad input, `error.data.issues[{ path, message }]`.
drizzle wraps driver errors, so the Postgres message is on `error.cause`.

### Pagination

Every list takes `PageInput` (`limit` 1..200, default 50, optional `cursor`) and returns `{ items, nextCursor }`.
Newest-first lists use `keysetBefore(createdAt, id, cursor)`, fetch `limit + 1` rows and call `toPage`.
Cursors are opaque.

### Output rules

Plain JSON, no tRPC transformer. Return ISO strings (`iso(date)` from `util.ts`), never `Date`. Return DTOs, not rows:
secret and token columns must never be selected into a response.

### Secrets

Store envelopes only: `toEnvelope(keyring.encrypt(value, "table.column:<rowId>"))` from `@wcws/db`. The AAD must match the
entry in `ENVELOPE_COLUMNS` (`packages/db/src/envelope-columns.ts`), which key rotation walks. Add new secret columns to it;
a test fails if you forget.

### Subscriptions

Use `.subscription(async function* ({ ctx, input, signal }) { ... })` (tRPC SSE). Stop when `signal.aborted`.
See `modules/logs/router.ts` for a polling tail.

## Auth model

- Better Auth owns users, sessions, passwords (scrypt), TOTP, passkeys and API keys. Cookie prefix `wcws`, `HttpOnly`,
  `SameSite=Strict`, `Secure` when `WCWS_BASE_URL` is https. Sessions last 7 days and slide daily.
- Only an allowlist of Better Auth endpoints is reachable over HTTP (`auth.ts`, `isExposedAuthPath`). Sign-up, organization
  management and API key management are closed there; they go through audited tRPC procedures instead.
- Accounts come from `setup.complete` (first owner) and `org.registerWithInvitation` (invitation id is the join secret).
- Roles: `owner`, `admin`, `developer`, `viewer` or a `custom_role` id stored in `member.role`. A caller can only hand out
  permissions they hold themselves; only owners create owners; the last owner cannot be removed.
- API keys (`me.apiKeys.*`, sent as `Authorization: Bearer wcws_...` or `x-api-key`) are bound to one organization, carry
  a permission subset of their creator, and stop working when the owner leaves the organization.
- Login success and failure, logout, 2FA enrolment and passkey registration are audited from Better Auth hooks.
- Password recovery has no email and no Better Auth reset endpoint (`/api/auth/*` stays closed for it). `passwordReset.create`
  (`member:reset_password`) issues a one time link, `passwordReset.check` and `passwordReset.redeem` are public and rate limited
  per address and per token; both take the token in a POST body. The token is `<id>.<secret>`, only a hash of the secret is stored,
  and `redeem` claims it, writes the password, ends sessions and trusted devices and audits in one transaction. The shared
  logic (issue, hash compare, disabling 2FA) lives in `packages/db/src/account-recovery.ts` so the CLI (`wcws reset-password`,
  `wcws reset-2fa`) uses the same code.

## HTTP rules (`app.ts`)

Order: request id and logging, security headers (strict CSP, no inline script), `no-store` on `/api`, Origin/CSRF check,
per-IP rate limits, body limit, routes, static site with SPA fallback (only when `apps/web/dist` exists).

A state-changing request must carry an `Origin` from `WCWS_BASE_URL` or `WCWS_TRUSTED_ORIGINS`; without `Origin` it is
accepted only when it has no cookies (API keys, CLI, webhooks). New REST routes (webhooks, terminal, agent) go in `app.ts`
before the static site and under `/hooks/`, `/ws/` or `/agent/`, which never fall back to the SPA.

## Live streams

### `service.logs` (SSE subscription, `logs:read`)

`trpc.service.logs.subscribe({ id, tail = 200, follow = true })` opens a `stream.logs` stream on the service's node
through the hub and yields `{ channel: "stdout" | "stderr", data: string, seq: number }` (`seq` counts from 0 per
subscription; `data` is raw text, possibly containing ANSI escapes and partial lines). The stream is closed on the
node when the subscription ends. The subscription ends by itself when the node closes the stream, fails with
`AGENT_OFFLINE` when the node is offline, and with `RATE_LIMITED` when the reader falls 5000 chunks behind.

### Browser terminal: `GET /ws/terminal/:serviceId` (WebSocket upgrade)

Handled by `attachTerminal(server, deps)` (`modules/terminal`, called from `main.ts` on the node HTTP server); a plain
GET answers `426` JSON so the SPA never shadows it.

Query: `cols` (10 to 500, default 120) and `rows` (5 to 200, default 32).

Checks, in order. Each failure is a plain HTTP response to the upgrade request, not a WebSocket close:

| Status                | Reason                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 403                   | `Origin` not in `WCWS_BASE_URL`/`WCWS_TRUSTED_ORIGINS`, cookies without any `Origin`, or `Sec-Fetch-Site: cross-site` |
| 429                   | more than 60 upgrade attempts per minute from one IP                                                                  |
| 401                   | no valid session cookie or API key (`Authorization: Bearer wcws_...`, `x-api-key`)                                    |
| 403                   | no active organization, or no `terminal:exec` (owner only by default; API keys must carry it too)                     |
| 429                   | more than 30 upgrade attempts per minute for this user                                                                |
| 400 / 404 / 409 / 503 | bad size / service not in the active organization (same answer as unknown) / service has no node / node offline       |
| 429                   | 3 terminals already open for this user                                                                                |

Then `terminal.open` is audited (resource = the service, metadata `nodeId`, `cols`, `rows`, `via`) before the shell is
opened; an audit failure refuses the session. The shell is `/bin/sh`, falling back to `/bin/bash` when the container
cannot start the first. Docker reports a missing binary as the exec session's own output, so the first output is held for up
to 1.5 s (or until it does not look like a "not found" error) before `ready` is sent. A container with neither shell
(scratch or distroless images) ends the session with an `error` frame.

Frames are JSON objects, one per text frame. Binary frames are refused (close 1003).

Browser to server (max 64 KiB per frame, larger closes with 1009; malformed or unknown frames close with 1008):

```json
{ "type": "input", "data": "ls -la\n" }
{ "type": "resize", "cols": 140, "rows": 40 }
{ "type": "ping" }
```

Server to browser:

```json
{ "type": "ready", "shell": "/bin/sh", "cols": 120, "rows": 32, "idleTimeoutSec": 900, "maxSessionSec": 3600 }
{ "type": "output", "data": "/ # " }
{ "type": "exit", "reason": "shell_exit", "message": "The shell exited." }
{ "type": "error", "message": "..." }
{ "type": "pong" }
```

`input` and `resize` frames sent before `ready` are queued (up to 64). `exit.reason` is one of `shell_exit`,
`idle_timeout` (15 minutes without `input` or `resize`; `ping` does not count), `max_duration` (60 minutes, hard),
`node_lost`, `server_shutdown`, `output_backlog` (browser more than 8 MiB behind). After `exit` the server closes the
socket (1000, or 1001 on shutdown, 1013 on backlog); after `error` it closes with 1011. Whatever the reason the socket
closes, the exec stream on the node is closed.

## Tests

`test/harness.ts` creates a throwaway Postgres database per test file (from `data/.env`, dropped afterwards), a temp data
dir and a full `createApp`. Helpers: `h.createOrg`, `h.addUser(orgId, role)` (returns a caller bound to that user),
`h.addNode`, `h.anon`, `h.callerWith(headers)`, `codeOf(() => call)` for error codes. Tests that need Postgres do not skip
silently: run `bash scripts/db-up.sh` first.

When you add a module, the generic tests already cover it: `router.test.ts` (meta present, unauthenticated rejected) and
`rbac.test.ts` (every role gets exactly its permissions on every gated procedure). Add module tests for behaviour,
failure paths and org isolation.
