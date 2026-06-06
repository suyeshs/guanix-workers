# Tail Consumer Worker

A Cloudflare [Tail Worker](https://developers.cloudflare.com/workers/observability/logs/tail-workers/)
that receives execution traces from producer Workers, keeps the **failing**
ones (exception outcomes, thrown exceptions, and `console.error`/`console.warn`
logs), stores them in R2, and serves an **error dashboard**.

## How it works

```
 tenant-router ─┐
 tenant-worker ─┼──(tail_consumers)──▶ handsfree-tail-consumer ──▶ R2 (handsfree-tail-logs)
 tenant-<id>   ─┘                              │
                                               └──▶ GET / (dashboard) + /api/errors/*
```

The `tail(events, env, ctx)` handler filters each batch to failures only, then
writes one JSON object per batch to R2 under `errors/<date>/<hour>/...`.

## Routes

| Route | Description |
|-------|-------------|
| `GET /` or `/dashboard` | Error dashboard UI |
| `GET /api/errors/recent?limit=&date=` | Recent stored errors (date defaults to today UTC) |
| `GET /api/errors/dashboard` | Summary stats + recent errors |
| `GET /api/errors/script/:name` | Errors for one producer script |
| `GET /health` | Health probe |

If `DASHBOARD_TOKEN` is set, all routes except `/health` require it via
`?token=...` or an `Authorization: Bearer ...` header.

## Deploy

```bash
cd workers/tail-consumer
npm install

# One-time: create the R2 bucket the worker writes to
wrangler r2 bucket create handsfree-tail-logs

# Optional secrets
wrangler secret put DASHBOARD_TOKEN
wrangler secret put SLACK_WEBHOOK_URL

wrangler deploy
```

## Wiring producers

A producer streams here when it lists this worker under `tail_consumers`:

- `workers/tenant-router/wrangler.jsonc` (handsfree-tenant-router)
- `workers/tenant-router/tenant-worker/wrangler.jsonc` (tenant-worker-template)
- `workers/tenant-router/scripts/deploy-tenant.ts` — adds `tail_consumers` to the
  upload metadata so each per-tenant dispatch worker (`tenant-<id>`) reports too.

After editing those configs, redeploy each producer for the change to take
effect. The tail consumer itself must be deployed **first** so the `service`
reference resolves.

> Tail Workers require the Workers Paid or Enterprise plan and are billed by CPU
> time. To keep R2 volume down, only failing invocations are persisted. Add an
> R2 lifecycle rule on `handsfree-tail-logs` if you want automatic expiry.
