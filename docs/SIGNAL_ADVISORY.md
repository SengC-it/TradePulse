# TradePulse Email Signal Advisory

TradePulse is an advisory system. It reads public Binance market data, evaluates
the existing `baseline-001` Strategy Engine, validates a closed-candle snapshot,
deduplicates a deterministic signal identity, and sends an email for a valid
`LONG` or `SHORT` signal. `NO_SIGNAL` never sends email. A user makes any
manual trading decision; the repository contains no order, account, leverage,
position, or execution API.

## Email reference semantics — SQ-20261018 A1

The email labels the most recently closed 1H price as a signal close reference,
not a live quote. Close, email generation and entry-reference expiry timestamps
include the year, seconds and actual display timezone (Asia/Shanghai fallback).
Generation time is not SMTP acceptance, mailbox delivery or reading time.
Entry expiry does not instruct an existing manual holding to exit. Rule scores
are not win probabilities, and reference prices exclude fees, slippage and
funding. The user independently decides whether, how much and when to exit.
This presentation change preserves every signal identity, reference price,
score, eligibility rule and validity duration.

## Production entry points

- Scan and scheduler: `GET /api/cron/signal-advisory`
- Authentication: `Authorization: Bearer ${CRON_SECRET}`
- Production scheduler: Cloudflare Workers Cron (Free)
  - Schedules: `5 * * * *` and `10 * * * *`
  - Target: `GET https://<production-domain>/api/cron/signal-advisory`
  - Header: `Authorization: Bearer <CRON_SECRET>`
  - Configure the same `CRON_SECRET` in the Vercel Production environment and
    the Cloudflare Worker secret; never commit the secret.
- Email function: `sendSignalEmail()` in `src/lib/signal-advisory/email.ts`
- Pipeline: `runSignalAdvisoryScan()` in `src/lib/signal-advisory/scan.ts`

The scan is safe to retry at the run level. `tp_scan_runs.run_key` prevents the
same hourly cycle from running twice while its lease is active or after it has
succeeded. A deterministic SHA-256 `signal_id` is derived only from:

`symbol + direction + signalTime + strategyVersion`

An atomic insert into `tp_signal_advisories` claims the first delivery attempt.
`SENT` and `PENDING` rows always return `SKIPPED_DUPLICATE`. A `FAILED` row can
be claimed once more only while the signal is still valid and its
`attempt_count` is below two; the database compare-and-set transition moves it
back to `PENDING` and increments the attempt count. An expired or exhausted
`FAILED` row is not sent again, so SMTP recovery can repair one transient
failure without creating an unlimited retry loop.

After `evaluateStrategy()` returns, every symbol/direction evaluation is also
written to `tp_signal_evaluations` as an observability read model. The unique
key `(scan_run_id, symbol, direction)` makes the write idempotent. Evaluation
logging failure is recorded as a system event and makes the scan `PARTIAL`, but
does not alter Strategy Engine eligibility or suppress an otherwise valid email.

## Safety behavior

- Only fully closed candles from the existing market-data validator are used.
- Missing, malformed, partial, or stale snapshot data produces `NO_SIGNAL`.
- Only `LONG` and `SHORT` formal candidates can reach email delivery.
- SMTP failures are persisted as `FAILED` and returned as a partial scan result;
  one later invocation may retry the same valid signal at most once.
- Every scan writes counts, freshness, and errors to `tp_scan_runs` and
  `tp_system_events`.
- `/api/health` exposes `lastSuccessfulScan`, `lastEmailSent`, `lastError`,
  and the strategy version without returning secrets.

## Persistence

The migration `20260823000000_signal_advisory.sql` adds:

- `tp_signal_advisories`: signal log and persistent delivery registry.
- `tp_signal_evaluations`: one server-side evaluation record for each scanned
  symbol/direction pair.
- `tp_scan_runs.signals_sent` and `tp_scan_runs.signals_skipped` counters.

`tp_signal_advisories` is service-role-only and stores the advisory values,
delivery status, attempt timestamps/count, SMTP message ID, and failure reason.
It is not an execution ledger.

## Required server environment

Existing Supabase and scheduler variables:

- `NEXT_PUBLIC_SUPABASE_URL=https://jfvbikivtpfjgfsnggiz.supabase.co`
- `SUPABASE_SECRET_KEY` (server-only)
- `CRON_SECRET` (server-only)

The Supabase secret key and all scheduler secrets remain server-only. This PR
does not apply the namespace migrations to the remote project.

Gmail SMTP variables:

- `SMTP_HOST=smtp.gmail.com`
- `SMTP_PORT=587`
- `SMTP_USER`
- `SMTP_APP_PASSWORD` (Google App Password; never the account password)
- `ALERT_EMAIL_FROM`
- `ALERT_EMAIL_TO`

The Round-006 research state is independent and remains
`performance = NOT_AUTHORIZED / NOT_GENERATED`. This PR does not run research,
create evidence, freeze baseline-002, or deploy Production.

## SQ-20261018 notification reliability

The new migration `20261018014814_signal_quality_delivery_evidence.sql` and
the matching application must be released together. The old retry RPC is retired;
new advisories require a matching immutable snapshot. Do not apply this migration
under a running old sender. Local acceptance does not authorize production rollout.

`tp_advisory_snapshots` stores a content-addressed payload with the frozen
baseline-001 specification/source (LF-normalized), source revision and actual public
market snapshot. It has RLS, no browser grants and service-only insert/read access.
Advisory evidence cannot be updated or deleted. Existing history retains null
snapshot references; missing evidence is not reconstructed from today's candles.

Scan ownership uses a UUID and a 10-minute lease. Claim/start RPCs verify ownership;
delivery has a 2-minute lease and an atomic start marker. All external SMTP calls
occur outside database transactions. Before SMTP, expiry is checked again, including
after the start RPC response. Default connection/DNS/greeting timeouts are 10 seconds,
socket idle timeout 30 seconds and the overall send deadline is 45 seconds.

Only explicit SMTP rejection, authentication/configuration or environment errors
are definite non-delivery. Definite rejection retains the existing maximum-two-claims
retry policy within validity. A retry with changed immutable reference geometry is
blocked. Expired unstarted claims may be reclaimed safely. Unknown SMTP errors,
timeouts and abandoned started sends become `UNKNOWN`; SMTP success followed by
persistence failure retries only the same SENT write once, then marks UNKNOWN.
If that write also fails, the started marker prevents automatic resend after lease
expiry. An already persisted SENT row is never downgraded to UNKNOWN.

UNKNOWN requires checking the mailbox/provider evidence; the system offers no blind
resend or automatic promotion to SENT. SMTP acceptance is not proof of delivery or
reading. For preview/development Vercel environments both sender and diagnostic
email paths fail before transport creation; default scan dependencies also fail
before database access. Local tests inject fake transports and never send mail.

The dashboard discloses UNKNOWN counts and marks the system as needing attention,
while review metrics still use only SENT advisories. Missing scan hours count the
24 complete UTC hours before the current hour with no matching hourly run key;
they do not prove why a scheduler failed, and newly enabled installations also
show gaps. These are read-time checks, not an external outage alarm.

Repeat the isolated database gate with `node scripts/verify-signal-quality-db.mjs`
only after creating the documented dedicated Docker container. It checks container
identity, no network, no published ports and no host bind mounts before creating
a fresh synthetic database. It applies all migrations, checks legacy behavior,
permissions/immutability/recovery and real concurrent SQL requests. It does not
connect to Supabase cloud or verify hosted Auth/PostgREST/SMTP delivery.
