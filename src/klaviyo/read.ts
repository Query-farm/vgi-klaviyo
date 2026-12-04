import {
  batchFromColumns,
  defineTableFunction,
  int64,
  schema,
  timestampMicros,
  utf8,
  type VgiFunction,
} from "@query-farm/vgi";
import { column, objectTags } from "../meta.ts";
import { checkedUrl, configFromSecrets, type JsonObject, object, request, SECRET_TYPE } from "./client.ts";

type Col = { name: string; path: string; doc: string; time?: boolean };
const id: Col = { name: "id", path: "id", doc: "Stable Klaviyo resource identifier." };
const name: Col = { name: "name", path: "attributes.name", doc: "Resource display name." };
const created: Col = {
  name: "created_at",
  path: "attributes.created",
  doc: "Resource creation time in UTC, when returned by this API.",
  time: true,
};
const updated: Col = {
  name: "updated_at",
  path: "attributes.updated",
  doc: "Resource update time in UTC, when returned by this API.",
  time: true,
};
const raw: Col = {
  name: "attributes_json",
  path: "attributes",
  doc: "Complete attributes as JSON text; preserves vendor-specific fields.",
};
const profileCols: Col[] = [
  id,
  { name: "email", path: "attributes.email", doc: "Profile email address, if present." },
  {
    name: "external_id",
    path: "attributes.external_id",
    doc: "External customer identifier used to join commerce/CRM records.",
  },
  { name: "phone_number", path: "attributes.phone_number", doc: "Profile phone number, if present." },
  created,
  updated,
  raw,
];
const status: Col = { name: "status", path: "attributes.status", doc: "Vendor workflow or asynchronous job status." };
export const READ_SPECS: {
  name: string;
  endpoint: string;
  columns: Col[];
  idArg?: string;
  idSuffix?: string;
  noFilter?: boolean;
  optionalId?: boolean;
  unpaged?: boolean;
  pageMax?: number;
  fixedPage?: boolean;
}[] = [
  { name: "profiles", endpoint: "profiles", columns: profileCols },
  {
    name: "events",
    endpoint: "events",
    columns: [
      id,
      { name: "occurred_at", path: "attributes.datetime", doc: "Event occurrence time in UTC.", time: true },
      { name: "profile_id", path: "relationships.profile.data.id", doc: "Profile associated with the event." },
      { name: "metric_id", path: "relationships.metric.data.id", doc: "Metric defining the event type." },
      raw,
    ],
  },
  { name: "metrics", endpoint: "metrics", columns: [id, name, created, updated, raw], fixedPage: true },
  { name: "lists", endpoint: "lists", columns: [id, name, created, updated, raw], pageMax: 10 },
  { name: "segments", endpoint: "segments", columns: [id, name, created, updated, raw], pageMax: 10 },
  { name: "flows", endpoint: "flows", columns: [id, name, status, created, updated, raw], pageMax: 50 },
  {
    name: "campaigns",
    endpoint: "campaigns",
    columns: [
      id,
      { ...name, path: "attributes.definition.name" },
      {
        name: "builder",
        path: "attributes.definition.builder",
        doc: "Campaign builder type from the current campaign definition.",
      },
      { ...created, path: "attributes.created_at" },
      { ...updated, path: "attributes.updated_at" },
      raw,
    ],
  },
  {
    name: "accounts",
    endpoint: "accounts",
    columns: [
      id,
      {
        name: "organization_name",
        path: "attributes.contact_information.organization_name",
        doc: "Account organization name.",
      },
      raw,
    ],
    unpaged: true,
  },
  { name: "profiles_in_list", endpoint: "lists", idArg: "list_id", columns: profileCols },
  { name: "profiles_in_segment", endpoint: "segments", idArg: "segment_id", columns: profileCols },
  {
    name: "profile_import_jobs",
    endpoint: "profile-bulk-import-jobs",
    idArg: "job_id",
    optionalId: true,
    columns: [
      id,
      status,
      { ...created, path: "attributes.created_at" },
      { ...updated, path: "attributes.completed_at" },
      raw,
    ],
  },
  {
    name: "profile_import_errors",
    endpoint: "profile-bulk-import-jobs",
    idArg: "job_id",
    idSuffix: "import-errors/",
    noFilter: true,
    columns: [
      id,
      { name: "code", path: "attributes.code", doc: "Provider error classification." },
      { name: "title", path: "attributes.title", doc: "Short description of the import failure." },
      {
        name: "detail",
        path: "attributes.detail",
        doc: "Per-record error detail; can contain submitted profile values.",
      },
      {
        name: "source_pointer",
        path: "attributes.source.pointer",
        doc: "JSON pointer identifying the failed input field.",
      },
      raw,
    ],
  },
];
export function valueAt(row: JsonObject, col: Col): unknown {
  let v: unknown = row;
  for (const key of col.path.split(".")) v = v && typeof v === "object" ? (v as JsonObject)[key] : null;
  if (v == null) return null;
  if (col.time) {
    const ms = Date.parse(String(v));
    if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp in Klaviyo ${col.name}`);
    const fraction = String(v).match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i)?.[1] ?? "";
    return BigInt(ms) * 1000n + BigInt(fraction.slice(3, 6).padEnd(3, "0"));
  }
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
export function page(body: JsonObject): { rows: JsonObject[]; next: string } {
  const data = body.data;
  if (!Array.isArray(data) && (!data || typeof data !== "object")) throw new Error("Klaviyo response is missing data");
  const rows = (Array.isArray(data) ? data : [data]).map(object);
  if (rows.some((r) => typeof r.id !== "string" || !r.id))
    throw new Error("Klaviyo resource is missing its identifier");
  const next = body.links && typeof body.links === "object" ? (body.links as JsonObject).next : null;
  if (next != null && typeof next !== "string") throw new Error("Klaviyo pagination link must be a string");
  return { rows, next: next ?? "" };
}
export const READ_FUNCTIONS: VgiFunction[] = READ_SPECS.map((spec) => {
  const columns = schema(
    spec.columns.map((c) => column(c.name, c.time ? timestampMicros("UTC") : utf8(), c.doc, c.name !== "id")),
  );
  const positional = spec.idArg && !spec.optionalId ? `'example-id'` : "";
  const example = `SELECT id, ${spec.columns[1]?.name} FROM klaviyo.main.${spec.name}(${positional}) ORDER BY id LIMIT 20`;
  const hasPageSize = !spec.unpaged && !spec.fixedPage;
  const hasFilter = !spec.unpaged && !spec.noFilter;
  const maxPage = spec.pageMax ?? 100;
  return defineTableFunction<Record<string, string | bigint>, { next: string; started: boolean; done: boolean }>({
    name: spec.name,
    description: `Read Klaviyo ${spec.name.replaceAll("_", " ")} with cursor pagination`,
    args: {
      ...(spec.idArg ? { [spec.idArg]: utf8() } : {}),
      ...(hasFilter ? { filter: utf8() } : {}),
      ...(hasPageSize ? { page_size: int64() } : {}),
    },
    argDefaults: {
      ...(hasFilter ? { filter: "" } : {}),
      ...(hasPageSize ? { page_size: maxPage } : {}),
      ...(spec.optionalId ? { job_id: "" } : {}),
    },
    argDocs: {
      ...(hasFilter
        ? {
            filter:
              "Optional Klaviyo filter expression, passed unchanged; supported fields depend on the endpoint. Use time filters for incremental extraction. Ignored when selecting one import job.",
          }
        : {}),
      ...(hasPageSize ? { page_size: `Requested page size, 1–${maxPage}; ignored for a single import job.` } : {}),
      ...(spec.idArg
        ? {
            [spec.idArg]: spec.optionalId
              ? "Import job ID; empty lists jobs."
              : spec.idArg === "job_id"
                ? "Profile import job identifier whose record errors to inspect."
                : "List or segment identifier.",
          }
        : {}),
    },
    argConstraints: {
      ...(hasPageSize ? { page_size: { ge: 1, le: maxPage } } : {}),
    },
    onBind: (p) => ({
      outputSchema: columns,
      ...(!p.resolvedSecretsProvided ? { lookupSecretTypes: [SECRET_TYPE] } : {}),
    }),
    initialState: () => ({ next: "", started: false, done: false }),
    process: async (p, state, out) => {
      if (state.done) return out.finish();
      const cfg = configFromSecrets(p.secrets);
      let path = `/api/${spec.endpoint}/`;
      const resourceId = spec.idArg ? String(p.args[spec.idArg] ?? "") : "";
      if (spec.idArg && !spec.optionalId && !resourceId) throw new Error(`${spec.idArg} must not be empty`);
      if (resourceId)
        path += `${encodeURIComponent(resourceId)}/${spec.optionalId ? "" : (spec.idSuffix ?? "profiles/")}`;
      const url = checkedUrl(cfg, state.started ? state.next : path);
      if (!state.started) {
        if (hasPageSize && !(spec.optionalId && resourceId))
          url.searchParams.set("page[size]", String(p.args.page_size));
        const filter = spec.optionalId && resourceId ? "" : String(p.args.filter ?? "");
        if (filter) url.searchParams.set("filter", filter);
      }
      let current = url;
      for (let emptyPages = 0; emptyPages < 20; emptyPages++) {
        const result = page(await request(cfg, current.href));
        if (result.next && checkedUrl(cfg, result.next).href === current.href)
          throw new Error("Klaviyo returned a repeated pagination cursor");
        state.started = true;
        state.next = result.next;
        state.done = !result.next;
        if (result.rows.length) {
          out.emit(
            batchFromColumns(
              Object.fromEntries(spec.columns.map((c) => [c.name, result.rows.map((r) => valueAt(r, c))])),
              columns,
            ),
          );
          return;
        }
        if (state.done) return out.finish();
        current = checkedUrl(cfg, state.next);
      }
      throw new Error("Klaviyo returned too many consecutive empty pages");
    },
    tags: {
      ...objectTags({
        title: `Klaviyo ${spec.name.replaceAll("_", " ")}`,
        category: "api",
        keywords: `klaviyo, ${spec.name}, marketing, pagination, incremental`,
        docLlm: `Read ${spec.name} from Klaviyo. Requires a klaviyo secret or KLAVIYO_API_KEY and endpoint read scopes. Returns typed identifiers and timestamps plus attributes_json. Optional filter is the provider's filter syntax, not SQL; supply date predicates for bounded incremental reads. Missing attributes are NULL. Every page is streamed. Read-only; makes no subscription or campaign changes.`,
        docMd: `Read ${spec.name} with the [Klaviyo API](https://developers.klaviyo.com/en/reference). Authenticate with a klaviyo secret. Use filter for supported date/identifier filters; attributes_json preserves additional fields. Missing fields are NULL.`,
      }),
      "vgi.result_columns_schema": JSON.stringify(
        spec.columns.map((c) => ({
          name: c.name,
          type: c.time ? "TIMESTAMP WITH TIME ZONE" : "VARCHAR",
          description: c.doc,
        })),
      ),
    },
    examples: [{ sql: example, description: `Inspect ${spec.name} identifiers and selected attributes` }],
  });
});
