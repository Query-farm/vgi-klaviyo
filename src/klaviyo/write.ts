import {
  batchFromColumns,
  bool,
  defineTableInOutFunction,
  FunctionStability,
  int64,
  schema,
  utf8,
} from "@query-farm/vgi";
import { column, objectTags } from "../meta.ts";
import { configFromSecrets, type JsonObject, object, request, SECRET_TYPE } from "./client.ts";

export type Operation = "import_profiles" | "submit_events";
function nonempty(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}
export function profile(value: unknown): JsonObject {
  const p = object(value);
  if (p.type !== "profile") throw new Error("Expected a profile resource with type profile");
  const a = p.attributes == null ? {} : object(p.attributes);
  if (![p.id, a.email, a.phone_number, a.external_id].some(nonempty))
    throw new Error("Profile requires id, email, phone_number, or external_id");
  if ("subscriptions" in a || "consent" in a || "relationships" in p)
    throw new Error("Profile import does not accept subscription, consent, or relationship changes");
  if (Buffer.byteLength(JSON.stringify(p)) > 100_000) throw new Error("Profile exceeds the 100 KB limit");
  return p;
}
export function parsePayload(value: unknown, operation: Operation): JsonObject {
  if (typeof value !== "string") throw new Error("payload must be non-NULL JSON text");
  let resource: JsonObject;
  try {
    resource = object(JSON.parse(value));
  } catch {
    throw new Error("payload must contain a JSON object");
  }
  if (operation === "import_profiles") return profile(resource);
  if (resource.type !== "event") throw new Error("Expected an event resource with type event");
  const a = object(resource.attributes);
  if (!nonempty(a.unique_id)) throw new Error("Events require a stable unique_id for deduplication");
  profile(object(a.profile).data);
  const metric = object(object(a.metric).data);
  if (metric.type !== "metric" || !nonempty(object(metric.attributes).name))
    throw new Error("Event requires metric.data.type metric and attributes.name");
  object(a.properties);
  if (!nonempty(a.time) || !Number.isFinite(Date.parse(String(a.time))))
    throw new Error("Event requires an explicit valid time for repeatable submissions");
  return resource;
}
export function makeBody(operation: Operation, resources: JsonObject[]): JsonObject {
  if (operation === "import_profiles")
    return { data: { type: "profile-bulk-import-job", attributes: { profiles: { data: resources } } } };
  return {
    data: {
      type: "event-bulk-create-job",
      attributes: {
        "events-bulk-create": {
          data: resources.map((r) => {
            const { profile: p, ...attributes } = object(r.attributes);
            return {
              type: "event-bulk-create",
              attributes: { profile: p, events: { data: [{ type: "event", attributes }] } },
            };
          }),
        },
      },
    },
  };
}
const outputSchema = schema([
  column("status", utf8(), "dry_run means locally validated; accepted means submitted, not completed.", false),
  column(
    "submitted_rows",
    int64(),
    "Rows validated or submitted in this batch; not a count of completed imports.",
    false,
  ),
  column("job_id", utf8(), "Profile import job identifier for polling; NULL for event submissions and dry runs."),
]);
const sampleProfile = JSON.stringify({ type: "profile", attributes: { external_id: "example-customer" } });
const sampleEvent = JSON.stringify({
  type: "event",
  attributes: {
    profile: { data: JSON.parse(sampleProfile) },
    metric: { data: { type: "metric", attributes: { name: "Placed Order" } } },
    unique_id: "example-order-1",
    time: "2026-01-01T00:00:00Z",
    properties: { order_id: "example-order-1" },
  },
});
export const WRITE_FUNCTIONS = (["import_profiles", "submit_events"] as const).map((name) => {
  const sample = name === "import_profiles" ? sampleProfile : sampleEvent;
  return defineTableInOutFunction<{ dry_run: boolean; batch_size: bigint }>({
    name,
    description:
      name === "import_profiles"
        ? "Validate or submit asynchronous profile upsert batches"
        : "Validate or submit commerce events with stable deduplication identifiers",
    namedArgs: { dry_run: bool, batch_size: int64() },
    argDefaults: { dry_run: true, batch_size: 100 },
    argDocs: {
      data: "Input records in a payload column, each containing a complete JSON:API resource.",
      dry_run:
        "Defaults to true: validate locally without API calls. Set false and enable ALLOW_WRITES in the secret to submit.",
      batch_size:
        "Maximum resources per request, 1–1000; batches also obey a 4.9 MB limit. Boundaries follow input Arrow batches.",
    },
    argConstraints: { batch_size: { ge: 1, le: 1000 } },
    requiredSecrets: [SECRET_TYPE],
    stability: FunctionStability.VOLATILE,
    maxWorkers: 1,
    onBind: (p) => {
      if (!p.bindCall.input_schema?.fields.some((f) => f.name === "payload"))
        throw new Error("Input relation must contain a payload column with JSON text");
      return { outputSchema };
    },
    process: async (p, _state, batch, out) => {
      const input = batch.getChild("payload");
      if (!input) throw new Error("Input relation must contain a payload column");
      // Validate this input batch before sending any of it. Earlier batches may already be accepted.
      const resources = Array.from({ length: batch.numRows }, (_, i) => parsePayload(input.get(i), name));
      const cfg = p.args.dry_run ? null : configFromSecrets(p.secrets);
      const statuses: string[] = [];
      const counts: bigint[] = [];
      const jobs: (string | null)[] = [];
      for (let offset = 0; offset < resources.length; offset += Number(p.args.batch_size)) {
        const chunk = resources.slice(offset, offset + Number(p.args.batch_size));
        const body = makeBody(name, chunk);
        if (Buffer.byteLength(JSON.stringify(body)) > 4_900_000)
          throw new Error("Batch exceeds the 4.9 MB worker payload limit; reduce batch_size");
        let job: string | null = null;
        if (cfg) {
          const result = await request(
            cfg,
            name === "import_profiles" ? "/api/profile-bulk-import-jobs/" : "/api/event-bulk-create-jobs/",
            body,
          );
          if (name === "import_profiles") {
            const data = object(result.data);
            if (typeof data.id !== "string")
              throw new Error("Accepted profile import returned no job ID; reconcile before retrying");
            job = data.id;
          }
        }
        statuses.push(cfg ? "accepted" : "dry_run");
        counts.push(BigInt(chunk.length));
        jobs.push(job);
      }
      out.emit(batchFromColumns({ status: statuses, submitted_rows: counts, job_id: jobs }, outputSchema));
    },
    tags: {
      ...objectTags({
        title: name === "import_profiles" ? "Import Klaviyo profiles" : "Submit Klaviyo events",
        category: "write",
        keywords: `klaviyo, ${name}, marketing, commerce, dry run, batch`,
        docLlm: `${name} consumes a TABLE relation with a payload \`VARCHAR\` column containing full JSON:API resources (type and attributes). Defaults to dry_run=true; no API requests. Actual submissions require dry_run=false and a klaviyo secret with allow_writes=true and write scopes. Profiles require an identifier; events require profile.data, metric.data, properties, stable unique_id and explicit time. Emits one result per batch: status, submitted_rows, job_id. Accepted is asynchronous, not completed; poll profile_import_jobs. Submissions are not transactional, earlier batches can succeed before later failure, and SQL rollback cannot undo them. Drain the result; do not use LIMIT. Events can trigger flows. Do not change subscriptions or imply consent. Reconcile uncertain outcomes before retrying; the same metric/profile/unique_id deduplicates events.`,
        docMd: `Consume a relation with a payload JSON-text column. Dry runs validate resource structure locally. To submit, set dry_run := false and ALLOW_WRITES true on the secret. Requires ${name === "import_profiles" ? "profiles:write (the documented endpoint also lists lists:write)" : "events:write"}. Returns status, submitted_rows, and job_id. Jobs are asynchronous. No transaction rollback; consume every result and retain job IDs. Events may trigger flows. Profiles are upserted without subscription changes. [Klaviyo API](https://developers.klaviyo.com/en/reference).`,
      }),
      "vgi.executable_examples": JSON.stringify([
        {
          description: "Validate one resource locally without credentials or submission",
          sql: `SELECT status, submitted_rows FROM klaviyo.main.${name}((SELECT '${sample}' AS payload)) ORDER BY status`,
          expected_result: [{ status: "dry_run", submitted_rows: "1" }],
        },
      ]),
      "vgi.result_columns_schema": JSON.stringify([
        { name: "status", type: "VARCHAR", description: "dry_run or accepted; never asserts completion." },
        { name: "submitted_rows", type: "BIGINT", description: "Input rows in the batch." },
        { name: "job_id", type: "VARCHAR", description: "Profile import job ID or NULL." },
      ]),
    },
    examples: [
      {
        description: `Validate one ${name === "import_profiles" ? "profile" : "event"} without submitting it`,
        sql: `SELECT status, submitted_rows FROM klaviyo.main.${name}((SELECT '${sample}' AS payload)) ORDER BY status`,
      },
    ],
  });
});
