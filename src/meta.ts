import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "klaviyo";
export const VERSION = "0.1.0";
export const SOURCE_URL = "https://github.com/Query-farm/vgi-klaviyo";
export const SCHEMA_CATEGORIES = [
  { name: "api", title: "Marketing data", description: "Read profiles, events, audiences, campaigns and jobs." },
  {
    name: "write",
    title: "Profile and event submissions",
    description: "Validate or submit asynchronous marketing data batches.",
  },
] as const;
export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}
export const CATALOG_COMMENT =
  "Query Klaviyo marketing data from SQL and submit explicitly enabled profile imports and commerce events with asynchronous job results.";
export const CATALOG_DOC_LLM =
  "Klaviyo marketing connector using API revision 2026-10-15. The main schema exposes paginated read functions for profiles, events, metrics, lists, segments, flows, campaigns, accounts, audience members and profile import jobs with per-record errors. Authenticate with a klaviyo DuckDB secret containing api_key, or KLAVIYO_API_KEY in the worker environment outside hosted mode. Use external_id to join profiles to commerce customers. Read functions return typed identifiers/timestamps and attributes_json for additional vendor fields, including personal data. Filter with endpoint-supported Klaviyo expressions for incremental reads. import_profiles and submit_events consume a relation of JSON payloads; dry_run defaults true. Actual writes also require allow_writes=true in the secret. They submit asynchronous jobs, cannot be rolled back by SQL, and may trigger marketing flows. They never subscribe contacts or grant consent. Restrict API key scopes to the required endpoints. HTTP/stdio/launch support the same operations.";
export const CATALOG_DOC_MD =
  "# Klaviyo VGI worker\n\n" +
  CATALOG_COMMENT +
  "\n\nRead profiles, events, metrics, audiences, campaigns and flows with the [Klaviyo API](https://developers.klaviyo.com/en/reference). Authenticate through a klaviyo secret. Join profile external_id to commerce customer IDs. Profile imports and event submissions default to local validation; enable both dry_run := false and ALLOW_WRITES true to submit. API acceptance does not mean processing has completed. No SQL rollback or subscription changes. Returned attributes can contain personal data. Apply endpoint-specific time filters to bound incremental extraction.";
export const SCHEMA_COMMENT = "Paginated marketing readers and explicit profile/event submission functions.";
export const AGENT_TEST_TASKS = [
  {
    name: "inspect_import_errors",
    prompt:
      "List Klaviyo profile import errors for job example-id, returning id, code and source_pointer ordered by id.",
  },
  ...[
    "profiles",
    "events",
    "metrics",
    "lists",
    "segments",
    "flows",
    "campaigns",
    "accounts",
    "profile_import_jobs",
  ].map((name) => ({
    name: `count_${name}`,
    prompt: `Using the Klaviyo worker, count the available ${name.replaceAll("_", " ")}. Return one column named total.`,
  })),
  {
    name: "count_profiles_in_list",
    prompt: "Count the profiles in Klaviyo list example-id. Return one column named total.",
  },
  {
    name: "count_profiles_in_segment",
    prompt: "Count the profiles in Klaviyo segment example-id. Return one column named total.",
  },
  {
    name: "validate_profile",
    prompt:
      "Using Klaviyo, dry-run a profile import for external_id example-customer. Return status and submitted_rows in status order. Do not submit to the API.",
  },
  {
    name: "validate_event",
    prompt:
      "Using Klaviyo, dry-run an event for profile external_id example-customer, metric Placed Order, unique_id example-order-1, time 2026-01-01T00:00:00Z and properties order_id example-order-1. Return status and submitted_rows in status order. Do not submit to the API.",
  },
];
export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Klaviyo Marketing",
  "vgi.subtitle": "Marketing analytics, profile imports and commerce events from DuckDB.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query.Farm LLC",
  "vgi.keywords": keywordsArray(
    "klaviyo, marketing automation, profiles, commerce events, audiences, campaigns, duckdb, vgi",
  ),
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}#support`,
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};
export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Klaviyo marketing functions",
  domain: "marketing",
  "vgi.keywords": keywordsArray("klaviyo, profiles, events, audiences, campaigns, pagination, jobs"),
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};
