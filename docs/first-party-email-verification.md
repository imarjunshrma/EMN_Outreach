# First-party email verification

This module reuses EMN's PostgreSQL/Prisma, Express, BullMQ/Redis, object storage, suppression list, and workspace permission model. It does not use paid verification APIs.

## Results and accuracy

Syntax, IDN normalization, DNS/MX, disposable/free-provider/role attributes, and an explainable operational risk indicator are recorded. DNS records and SMTP responses do not prove mailbox existence or inbox placement. An SMTP RCPT 250 is `ACCEPTED_BUT_UNCONFIRMED`; only a recipient server's explicit 550 5.1.1/user-unknown response is treated as invalid. SMTP never sends `DATA` or a message. Disposable and role-based signals yield a RISKY result when definitive invalid, catch-all or temporary failure evidence does not apply. Technical mailbox evidence remains in the attempt history.

SMTP is disabled by default. If enabled, probes connect only to public IPs resolved from the target domain's MX records, use the configured `MAIL FROM`, serialize probes per destination domain, and use global and per-domain limits. Catch-all comparison is separately disabled by default and, when enabled, makes one randomized control-recipient probe; an accepted control produces `SUSPECTED`, not confirmed catch-all. The administrator diagnostic checks an SMTP greeting/EHLO against the MX for the configured `MAIL FROM` domain and sends no recipient command.

## Available flows and APIs

Open **Workspace → Verification & enrichment**. The page supports individual checks, JSON email lists, CSV upload, batch progress/control, CSV export, SMTP/worker diagnostics, disposable-domain overrides, and workspace role-pattern overrides.

- `POST /api/v1/w/{workspaceId}/email-verification/verify` — `{ "email": "person@example.com", "leadId": "optional-workspace-lead-uuid", "force": false }`
- `POST /api/v1/w/{workspaceId}/email-verification/bulk` — `{ "emails": ["person@example.com"] }`, up to 1,000 input entries
- `POST /api/v1/w/{workspaceId}/email-verification/bulk.csv` — multipart field `file`, plus optional `emailColumn` (header name or zero-based index) and `hasHeader` (`true`/`false`)
- `GET /api/v1/w/{workspaceId}/email-verification/history?email=...&page=1&pageSize=25`
- `GET /api/v1/w/{workspaceId}/email-verification/{id}`
- `GET /api/v1/w/{workspaceId}/email-verification/{id}/attempts` (workspace ADMIN)
- `GET /api/v1/w/{workspaceId}/email-verification/batches?page=1&pageSize=25`
- `GET /api/v1/w/{workspaceId}/email-verification/batches/{id}?page=1&pageSize=100`
- `GET /api/v1/w/{workspaceId}/email-verification/batches/{id}/export.csv`
- `POST /api/v1/w/{workspaceId}/email-verification/batches/{id}/pause|resume|retry|cancel`
- `POST /api/v1/w/{workspaceId}/email-verification/diagnostics` (workspace ADMIN)
- `GET /api/v1/w/{workspaceId}/email-verification/domain-intelligence?domain=example.com` (workspace ADMIN)
- `GET /api/v1/w/{workspaceId}/email-verification/datasets` (workspace VIEWER or higher)
- `POST /api/v1/w/{workspaceId}/email-verification/datasets/refresh` (workspace ADMIN)
- `POST /api/v1/w/{workspaceId}/email-verification/domain-overrides` and `DELETE /api/v1/w/{workspaceId}/email-verification/domain-overrides/{id}` (workspace ADMIN)
- `POST /api/v1/w/{workspaceId}/email-verification/role-patterns` (workspace ADMIN)

Every API query is tenant-scoped. Batch CSV parsing runs in the worker from the existing object storage adapter. Uploads are bounded to 10 MB and 500,000 non-empty rows; oversized files are rejected, not truncated. CSV exports stream database pages and escape spreadsheet formula cells. XLSX is not supported. Pausing stops pending checks; an active SMTP check may finish. Cancellation marks pending work and cannot interrupt a network call already in progress.

## SMTP configuration

No SMTP probe runs unless all of these are configured on API and worker services:

```env
EMAIL_VERIFY_SMTP_ENABLED=true
EMAIL_VERIFY_MAIL_FROM=verification@your-controlled-domain.example
# Optional; defaults shown
EMAIL_VERIFY_SMTP_TIMEOUT_MS=5000
EMAIL_VERIFY_DNS_TIMEOUT_MS=2500
EMAIL_VERIFY_DNS_CACHE_TTL_SECONDS=300
EMAIL_VERIFY_CSV_CHUNK_SIZE=250
EMAIL_VERIFY_VALID_TTL_DAYS=30
EMAIL_VERIFY_CATCH_ALL_TTL_DAYS=7
EMAIL_VERIFY_UNCERTAIN_TTL_DAYS=3
EMAIL_VERIFY_CATCH_ALL_ENABLED=true
EMAIL_VERIFY_WORKER_CONCURRENCY=2
EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE=5
EMAIL_VERIFY_GLOBAL_PER_MINUTE=60
EMAIL_VERIFY_RETRY_DELAYS_MS=300000,1800000,7200000
```

`EMAIL_VERIFY_MAIL_FROM` must be an address controlled by the operator. Port 25 outbound access depends on the host. Run the admin diagnostics after deployment. `CONNECTED` proves only that the configured sender-domain MX answered a greeting and EHLO; it does not prove arbitrary destination SMTP access. Production port 25 connectivity has not been tested in this development environment.

Set `EMAIL_VERIFY_CATCH_ALL_ENABLED=true` only if you want the worker to issue one randomized `RCPT TO` control after a target is accepted. This is a second probe per address and is subject to the same limits. If the target is accepted and the random control is rejected as an unknown user, the result becomes `VALID`; if both are accepted, the result becomes `CATCH_ALL` (suspected from one control); other outcomes remain `UNKNOWN`. A target explicitly rejected as an unknown user becomes `INVALID`. These SMTP responses are operational signals, not guarantees of delivery. The probe never issues `DATA` and never sends a message. Both SMTP feature flags must be configured on the worker; restart the worker after changing them. For a verification that already completed, queue a fresh/forced check to apply the new settings.

## Dataset and caching

The daily worker refreshes the pinned plain-text source from [disposable-email-domains/disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains). The worker also refreshes the [UserCheck public list](https://github.com/tompec/disposable-email-domains). Each source retains its last successful import through an outage. The first repository describes its list as disposable/temporary domains and says its entries are not guaranteed to remain disposable; classifications remain explainable flags rather than proof of mailbox invalidity. The list's published license page permits commercial use, but operators should review the source's current terms and provenance. A bundled set remains as fallback. Dataset metadata includes the source URL, last refresh, count, checksum, status, and error. Refresh is size-bounded and runs transactionally so a bad download does not replace the existing dataset. Workspace admins can add or exclude domains and add/disable exact role local-part tokens.

Per-email cache duration is capped by the workspace freshness setting. Default cache lifetimes are 30 days for VALID, seven for CATCH_ALL, and three for uncertain results. Definitive INVALID results use the workspace freshness window. Forced checks bypass the verification cache. The worker caches stable DNS observations in memory and positive catch-all observations in Redis by MX and verification configuration. A cached positive control can support only CATCH_ALL after a fresh target response.

## Campaign safety

Campaign enrollment and submission use the shared verification and suppression gate. The campaign verification field and the legacy unknown preference remain readable for compatibility. Unknown, pending, risky, temporary failure and invalid recipients are held. Catch-all is held by default and requires a workspace opt-in. Confirmed invalid-recipient bounces create a workspace suppression. Temporary delivery failures are recorded separately and can defer a recipient under the workspace cooldown and rolling limit. Platform operators with data-write permission can manage audited global suppressions with `PUT /api/v1/platform/email-suppression`. Workspace actions affect their own suppression list. Provider submission is an external action, so an opt-out arriving after submission begins cannot recall that message.

## Deploy

Apply migrations with `npm run db:migrate`, run Prisma Client generation if deployment does not run `postinstall`, then deploy API, worker, and frontend together. The `20261203120000_verification_attempt_history` migration adds pending and temporary-failure statuses and append-only attempt evidence. The `20261203121000_disposable_dataset_sources` migration keys list entries by source and domain. The `20261203122000_global_email_suppression` migration adds the platform-level registry. The migrations were applied on local isolated test databases.

## Production readiness checks

- From the deployed worker service environment, run `node dist/worker/src/verify-smtp-connectivity.js verify@your-controlled-domain.example`. Alternatively, run the workspace diagnostic and poll the worker job from the Verification page. The check performs MX and address resolution, TCP connect, SMTP greeting and EHLO, followed by certificate-validated STARTTLS when offered. It sends no envelope commands. A successful result covers the reported host at the time of the check.
- Set `EMAIL_VERIFY_BENCHMARK_DOMAINS` to dedicated, verified workspace domains. Provision known-present and known-absent addresses and record the ground truth independently. Run fresh checks and send their IDs and expected states to `POST /api/v1/w/{workspaceId}/email-verification/benchmark`. Keep inconclusive results in the denominator for coverage. Accuracy is calculated over decided cases and applies to the supplied benchmark set.
- For Gmail, configure authenticated Pub/Sub push using all four `GMAIL_PUSH_*` variables. Grant Gmail publish permission and configure the push service account, audience, and endpoint. Push wakes the same authenticated mailbox sync used by polling. Microsoft Graph uses subscription client state. Generic SMTP/IMAP processes delivery status notifications from the authenticated mailbox, and provider-specific HTTP events require a separately documented signing contract.
- Smartlead reconciliation covers addresses recorded after deployment. Use a dedicated test campaign to confirm add, lookup, block, and campaign removal with your plan and client configuration. A pending or ambiguous export is reconciled by email and campaign membership rather than automatically reposted. Campaign removal is forward-only. Neither local suppression removal nor export retries automatically resubscribe leads.
- Browser fixture setup uses `outvexa_browser_e2e_v2` and leaves the previous fixture database untouched. Use `scripts/setup-browser-e2e.sh` and the isolated browser launcher for those tests.
