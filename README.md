# guanix-workers

Cloudflare Workers for the handsfree / guanix platform. Split out of the
application monorepo so the app and worker code live in separate repos.

Each top-level directory is an independently deployable Worker (or, for
`tenant-router/tenant-worker`, a Workers-for-Platforms dispatch script).

## Workers

| Directory | Deployed name |
|---|---|
| `tenant-router` | `handsfree-tenant-router` (router) |
| `tenant-router/tenant-worker` | per-tenant dispatch scripts in the `handsfree-tenants` namespace (e.g. `tenant-coorg-food-company-1413`) |
| `restaurant-client` | `handsfree-restaurant-client` |
| `restaurant` | `handsfree-restaurant` |
| `restaurant-provisioning` | `handsfree-restaurant-provisioning` |
| `tenant-management` | `handsfree-tenant-management` |
| `token-manager` | `handsfree-token-manager` |
| `domain-service` | `handsfree-domain-service` |
| `plugin-registry` | `handsfree-plugin-registry` |
| `tax-nomenclature` | `handsfree-tax-nomenclature` |
| `telemetry` | `handsfree-telemetry` |
| `tail-consumer` | `handsfree-tail-consumer` |
| `msg91-verify` | `handsfree-msg91-verify` |
| `twilio-verify` | `handsfree-twilio-verify` |
| `whatsapp-verify` | `handsfree-whatsapp-verify` |
| `google-places` | `handsfree-google-places` |
| `handsfree-proxy` | `handsfree-proxy` |
| `geolocation-service` | `geolocation-service` |
| `filesearch-sync` | `filesearch-sync` |
| `recipe-ai` | `recipe-ai` |
| `business-intelligence-ai` | `business-intelligence-ai` |
| `theme-edge-worker` | `theme-edge-worker` |

## Secrets

No secrets are committed to this repo. Worker secrets must be provided at
deploy time, e.g.:

```sh
wrangler secret put TABLE_SESSION_SECRET   # tenant-worker
```

Any value in a `wrangler*.jsonc` `vars` block shown as
`__SET_VIA_wrangler_secret_put_*__` (or `change-this-...`) is a placeholder —
replace it with a real secret via `wrangler secret put`, not by committing it.

## Deploy

```sh
# router
cd tenant-router && npx wrangler deploy

# a tenant (dispatch namespace)
cd tenant-router/tenant-worker
npx wrangler deploy -c wrangler-deploy-<tenant>.jsonc --dispatch-namespace handsfree-tenants
```
