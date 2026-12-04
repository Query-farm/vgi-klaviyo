# Klaviyo VGI worker

Read Klaviyo marketing data from DuckDB and submit profile upserts and commerce events.
Written in TypeScript with Bun, using Klaviyo API revision **2026-10-15**.

This initial connector exposes 12 paginated readers and two explicit submission functions.
It does not run an ongoing synchronization service or send campaigns. Source checkpoints,
identity mapping, scheduling and reconciliation belong in the calling pipeline.

## Run

Install Bun, Python and uv, then run:

```sh
make build
make check
```

Use a VGI-enabled DuckDB matching the starter's SDK 0.52 / protocol 3.4 pins.
Stock DuckDB 2.0.1 with the Query.Farm VGI extension is supported:

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY query_farm
  WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'klaviyo' (TYPE vgi, LOCATION '/absolute/path/vgi-klaviyo/bin/vgi-klaviyo-worker');
CREATE SECRET klaviyo_test (TYPE klaviyo, API_KEY '<private-api-key>');

SELECT id, external_id, updated_at
FROM klaviyo.main.profiles(filter := 'greater-than(updated,2026-01-01T00:00:00Z)')
ORDER BY updated_at, id;
```

Supply the key through your application's secret manager without saving it in SQL files
or shell history. `KLAVIYO_API_KEY` in the worker environment is a fallback for self-hosting only.
Orchard hosted mode requires a per-caller DuckDB secret and ignores that fallback. The Square
application ID is not a credential needed by this worker. For a hosted worker, configure
transport authentication and keep credentials on a trusted host.

## Read functions

All functions are in `klaviyo.main`. Optional `filter := '...'` uses the provider's
endpoint-specific filter language, not SQL. A SQL WHERE clause filters locally; explicitly
pass a supported API filter to bound incremental extraction. Persist a checkpoint only after
the downstream load succeeds; use an overlap window and deduplicate identifiers for updates.
Pagination follows provider cursor links and keeps credentials out of cursor state.

| Function | Key columns | Read scope | Page size |
| --- | --- | --- | --- |
| `profiles()` | id, email, external_id, phone_number, created_at, updated_at | profiles:read | 1–100 |
| `events()` | id, occurred_at, profile_id, metric_id | events:read | 1–100 (worker limit) |
| `metrics()` | id, name, created_at, updated_at | metrics:read | Provider controlled |
| `lists()` | id, name, created_at, updated_at | lists:read | 1–10 |
| `segments()` | id, name, created_at, updated_at | segments:read | 1–10 |
| `flows()` | id, name, status, created_at, updated_at | flows:read | 1–50 |
| `campaigns()` | id, name, builder, created_at, updated_at | campaigns:read | 1–100 |
| `accounts()` | id, organization_name | accounts:read | Unpaged; no filter |
| `profiles_in_list('list-id')` | Profile columns | lists:read, profiles:read | 1–100 |
| `profiles_in_segment('segment-id')` | Profile columns | segments:read, profiles:read | 1–100 |
| `profile_import_errors('job-id')` | id, code, title, detail, source_pointer | profiles:read | 1–100; no filter |
| `profile_import_jobs(job_id := '')` | id, status, created_at, updated_at | profiles:read | 1–100; job ID selects one |

Every reader also returns `attributes_json` as VARCHAR for additional vendor fields.
Missing attributes are NULL, timestamps are UTC, identifiers remain strings. For import
jobs, `updated_at` is the completion timestamp and is NULL before completion.
Profiles and raw attributes can contain personal data. Campaigns use the current API filters
(e.g. archived or created_at); the removed messages.channel filter is not sent. Accounts
are also available as the browsable table `klaviyo.main.accounts`.

## Profile imports and events

`import_profiles` and `submit_events` take a relation with a **payload VARCHAR** column
containing one complete JSON:API resource per row. They return one row per batch with
`status`, `submitted_rows`, and nullable `job_id`. Defaults are `dry_run := true` and
`batch_size := 100`; the maximum batch size is 1000. Batches also follow Arrow input
boundaries and must fit 4.9 MB. Reduce batch size when resources are large.

A dry run checks the worker's local structural rules. It does not validate account-specific
values, permissions or every provider field rule. It makes no network requests:

```sql
SELECT status, submitted_rows
FROM klaviyo.main.import_profiles((
  SELECT '{"type":"profile","attributes":{"external_id":"square:customer-1","properties":{"source":"square"}}}' AS payload
))
ORDER BY status;
```

Actual submission requires both `dry_run := false` and a secret with `ALLOW_WRITES true`.
Enable write scopes only on a dedicated test account while developing. The profile import
endpoint documents `profiles:write` and `lists:write`; event submission needs `events:write`.
The worker does not add profiles to lists, subscribe contacts, or infer consent.

```sql
CREATE OR REPLACE SECRET klaviyo_test (
  TYPE klaviyo, API_KEY '<private-api-key>', ALLOW_WRITES true
);

CREATE TEMP TABLE submitted_jobs AS
SELECT status, submitted_rows, job_id
FROM klaviyo.main.import_profiles((
  SELECT '{"type":"profile","attributes":{"external_id":"square:customer-1","properties":{"source":"square"}}}' AS payload
), dry_run := false);

-- Use each returned job_id to check completion. Inspect attributes_json for counts/errors.
SELECT id, status, attributes_json
FROM klaviyo.main.profile_import_jobs(job_id := '<returned-job-id>');
```

For events, supply a stable source-derived `unique_id`, explicit occurrence `time`,
`profile.data`, `metric.data`, and `properties`. Keep the same profile, metric and unique ID
when reconciling a repeated source event. Event submission can create or update profiles
and trigger flows. The following example only validates:

```sql
SELECT status, submitted_rows
FROM klaviyo.main.submit_events((
  SELECT '{"type":"event","attributes":{"profile":{"data":{"type":"profile","attributes":{"external_id":"square:customer-1"}}},"metric":{"data":{"type":"metric","attributes":{"name":"Placed Order"}}},"unique_id":"square:order-123","time":"2026-01-01T12:00:00Z","properties":{"order_id":"order-123","currency":"USD"},"value":19.99}}' AS payload
))
ORDER BY status;
```

**`accepted` is asynchronous acceptance, not completion.** Event jobs return no pollable job
ID; reconcile through event reads. Profile job completion can include per-record errors; inspect them with
`SELECT id, code, detail, source_pointer FROM klaviyo.main.profile_import_errors('<job-id>')
ORDER BY id`. Its attributes_json includes the original payload, which can contain personal data.
There is no cross-system transaction: SQL rollback cannot undo an accepted request, and
an error can occur after earlier batches were submitted. Fully consume write results; do
not put LIMIT on submissions. GETs retry temporary failures; POSTs retry rate limits only.
A POST transport failure or 5xx is reported as an uncertain outcome and is not blindly retried.
Do not rerun a failed import until its prior submissions have been reconciled.

HTTP calls have 30-second timeouts. Retry-After values over 60 seconds return a retry-later
error, and smaller values are respected within a four-attempt limit. API error bodies are
not logged. Pagination and redirects cannot forward the key to a different origin.

## Verification

`make check` runs unit tests, SQL integration tests over stdio/launch/HTTP, and discovery
metadata lint. Fixtures validate real API shapes, cursor continuation, rate limiting,
missing fields, scopes/authentication errors, dry runs, batching and submission controls.
Live API examples are excluded from automatic metadata execution because they require
account credentials. Deterministic validation examples run separately in SQL tests.

The optional live smoke test is read-only and prints counts, never profile data or keys:

```sh
uv run --no-project --with duckdb==2.0.1 python ci/verify-live.py \
  --credentials-file /path/outside/the/repository/commerce-credentials.json
```

The JSON file should contain `{"klaviyo":{"api_key":"..."}}`; make it readable only by its
owner. No fixture test needs this file. Live writes require a separate, explicit test against
a dedicated account; passing fixtures does not establish live write scope availability.

## Orchard release readiness

Run `make check` and `make verify-release`. The second command builds the native archive,
extracts it into a temporary directory outside this checkout and tests the standalone
executable with stock DuckDB 2.0.1 / VGI 3.4. Reports and SHA-256 digests are in `dist/`.
CI repeats this on Linux amd64/arm64, macOS arm64 and Windows amd64. Those remote jobs
must pass before a release; local results do not establish Windows or Linux amd64 compatibility.

On a Linux Docker host, build and verify the image:

```sh
docker build --build-arg VERSION=0.1.0 -t vgi-klaviyo:candidate .
make verify-image IMAGE=vgi-klaviyo:candidate
```

The image check uses disposable API fixtures and signed test passes. It verifies SQL
through authenticated HTTP, credential isolation, rejection of missing/expired/wrong-audience
passes, the unprivileged container user, and the anonymous `HEAD /health` probe.
No vendor credentials are needed for these release checks.

Orchard supplies `VGI_ORCHARD_HOSTED=1`, a stable `VGI_SIGNING_KEY`, `VGI_JWT_ISSUER`,
`VGI_JWT_AUDIENCE`, `VGI_JWT_JWKS_URI` and `PORT`. Hosted startup refuses missing
configuration. Use a caller's Orchard Pass for transport authentication and a separate
`klaviyo` DuckDB secret for the vendor API. Do not bake vendor credentials into images.

The release workflows publish signed native archives and
`ghcr.io/query-farm/vgi-klaviyo:0.1.0` after CI passes. Make the repository and GHCR package
public, publish a stable release, then harvest its actual release metadata and rerun the
Orchard Provisioner's hosted smoke tests before exporting the site's hosted catalog.
The site's pending inventory and curation entries alone do not enable a hosted connector.

The dependency lock resolves SDK 0.52.1 and RPC 0.30.1.

## Provenance and support

Generated from Query.Farm's official TypeScript starter 1.4.1, commit
`0df9d374915bde9ed9608b9cce1952443a203676`. The unmodified baseline passed `make check`
before adaptation. Dependency minor-version pins are retained from that starter.

Source and release artifacts are published at
[Query-farm/vgi-klaviyo](https://github.com/Query-farm/vgi-klaviyo).

## Support

Report reproducible issues with the API revision, transport and redacted SQL. Exclude keys,
customer records and HTTP response bodies. This worker follows the Klaviyo API's documented
limits and account permissions; it does not provide marketing delivery guarantees.

License: 0BSD.
