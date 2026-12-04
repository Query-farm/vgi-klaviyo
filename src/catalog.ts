/**
 * Assemble the functions into the catalog DuckDB attaches.
 *
 * Klaviyo readers and explicit asynchronous submissions share one secret type.
 */

import { type CatalogDescriptor, constraintRecord, schema, utf8, type VgiFunction } from "@query-farm/vgi";
import { API_SECRET } from "./klaviyo/client.ts";
import { READ_FUNCTIONS, READ_SPECS } from "./klaviyo/read.ts";
import { WRITE_FUNCTIONS } from "./klaviyo/write.ts";
import {
  CATALOG_COMMENT,
  CATALOG_NAME,
  CATALOG_TAGS,
  column,
  SCHEMA_COMMENT,
  SCHEMA_TAGS,
  SOURCE_URL,
} from "./meta.ts";

export const FUNCTIONS: VgiFunction[] = [...READ_FUNCTIONS, ...WRITE_FUNCTIONS];

interface Example {
  description: string;
  sql: string;
}

/**
 * Publish each function's examples as `vgi.example_queries` (with descriptions).
 *
 * Overloads share one SQL name, so their examples are merged per name.
 * Returns every example, for the schema-level list.
 */
function stampExampleQueries(functions: VgiFunction[]): Example[] {
  const byName = new Map<string, Example[]>();
  for (const fn of functions) {
    const bucket = byName.get(fn.meta.name) ?? [];
    byName.set(fn.meta.name, bucket);
    for (const ex of fn.meta.examples ?? []) {
      if (!bucket.some((e) => e.sql === ex.sql)) bucket.push({ description: ex.description, sql: ex.sql });
    }
  }
  for (const fn of functions) {
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(byName.get(fn.meta.name)) };
  }
  return [...byName.values()].flat();
}

const ALL_EXAMPLES = stampExampleQueries(FUNCTIONS);
const accounts = READ_FUNCTIONS.find((f) => f.meta.name === "accounts");
const accountSpec = READ_SPECS.find((s) => s.name === "accounts");
if (!accounts || !accountSpec) throw new Error("Accounts reader must be registered");

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [API_SECRET],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tables: [
        {
          name: "accounts",
          function: accounts,
          exposeScan: true,
          comment: "Klaviyo account organization details available to the configured API key.",
          columns: schema(accountSpec.columns.map((c) => column(c.name, utf8(), c.doc, c.name !== "id"))),
          columnComments: Object.fromEntries(accountSpec.columns.map((c) => [c.name, c.doc])),
          tags: {
            ...accounts.meta.tags,
            domain: "marketing",
            "vgi.example_queries": JSON.stringify([
              {
                description: "Read connected account identifiers and names",
                sql: "SELECT id, organization_name FROM klaviyo.main.accounts ORDER BY id",
              },
            ]),
          },
          constraints: [
            constraintRecord({
              schemaPath: ["main"],
              table: "accounts",
              id: "id_not_null",
              kind: "NOT_NULL",
              columns: [["id"]],
              enforcement: "ENFORCED",
              validation: "ALL_ROWS",
            }),
            constraintRecord({
              schemaPath: ["main"],
              table: "accounts",
              id: "pk",
              kind: "PRIMARY_KEY",
              columns: [["id"]],
              enforcement: "ENFORCED",
              validation: "ALL_ROWS",
            }),
          ],
        },
      ],
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(ALL_EXAMPLES) },
    },
  ],
};
