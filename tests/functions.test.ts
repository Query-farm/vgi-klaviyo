import { describe, expect, test } from "bun:test";
import { type Config, checkedUrl, configFromSecrets, object, request, retryDelay } from "../src/klaviyo/client.ts";
import { page, READ_SPECS, valueAt } from "../src/klaviyo/read.ts";
import { makeBody, parsePayload } from "../src/klaviyo/write.ts";

const cfg: Config = {
  key: "fixture-secret",
  base: "https://a.klaviyo.com",
  revision: "2026-10-15",
  allowWrites: false,
};
const p = { type: "profile", attributes: { external_id: "customer-1", properties: { tier: "gold" } } };
const event = {
  type: "event",
  attributes: {
    profile: { data: p },
    metric: { data: { type: "metric", attributes: { name: "Placed Order" } } },
    unique_id: "order-1",
    time: "2026-01-01T00:00:00Z",
    properties: { order_id: "order-1" },
  },
};

test("credentials prefer the secret; writes require an explicit secret capability", () => {
  const saved = process.env.KLAVIYO_API_KEY;
  process.env.KLAVIYO_API_KEY = "environment-key";
  try {
    expect(configFromSecrets({}).key).toBe("environment-key");
    const c = configFromSecrets({ named: { type: "klaviyo", api_key: "secret-key", allow_writes: true } });
    expect(c.key).toBe("secret-key");
    expect(c.allowWrites).toBe(true);
    expect(configFromSecrets({}).allowWrites).toBe(false);
    expect(() => configFromSecrets({ a: { type: "klaviyo", api_key: "x", base_url: "http://example.com" } })).toThrow(
      /HTTPS/,
    );
  } finally {
    if (saved === undefined) delete process.env.KLAVIYO_API_KEY;
    else process.env.KLAVIYO_API_KEY = saved;
  }
});

test("pagination cannot forward credentials to another origin or path", () => {
  expect(checkedUrl(cfg, "/api/profiles/?page%5Bcursor%5D=abc").origin).toBe(cfg.base);
  for (const link of [
    "https://evil.invalid/api/profiles/",
    "//evil.invalid/api/profiles/",
    "/oauth/",
    "https://user:pass@a.klaviyo.com/api/profiles/",
    "/api/../oauth/",
  ]) {
    expect(() => checkedUrl(cfg, link)).toThrow(/Refusing/);
  }
});

test("Retry-After supports seconds and HTTP dates", () => {
  expect(retryDelay("2", 0)).toBe(2000);
  expect(retryDelay("0.1", 0)).toBe(100);
  expect(retryDelay("Thu, 01 Jan 1970 00:00:03 GMT", 0, 1000)).toBe(2000);
  expect(retryDelay(null, 2)).toBe(4000);
});

test("JSON:API data and links retain missing attributes as NULL", () => {
  expect(page({ data: [], links: { next: null } })).toEqual({ rows: [], next: "" });
  expect(page({ data: { id: "job-1" } }).rows).toEqual([{ id: "job-1" }]);
  expect(() => page({ errors: [] })).toThrow(/missing data/);
  expect(() => page({ data: [], links: { next: {} } })).toThrow(/string/);
  const columns = READ_SPECS.find((s) => s.name === "profiles")?.columns ?? [];
  const row = { id: "p1", attributes: { created: "2026-01-01T00:00:00Z", properties: { unicode: "café" } } };
  const values = Object.fromEntries(columns.map((c) => [c.name, valueAt(row, c)]));
  expect(values.email).toBeNull();
  expect(values.created_at).toBe(BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1000n);
  expect(JSON.parse(String(values.attributes_json)).properties.unicode).toBe("café");
});

test("profile payloads require identifiers and reject consent changes", () => {
  expect(parsePayload(JSON.stringify(p), "import_profiles")).toEqual(p);
  for (const invalid of [
    null,
    "[]",
    "{",
    JSON.stringify({ type: "profile", attributes: {} }),
    JSON.stringify({ ...p, attributes: { ...p.attributes, subscriptions: {} } }),
  ]) {
    expect(() => parsePayload(invalid, "import_profiles")).toThrow();
  }
  expect(() =>
    parsePayload(
      JSON.stringify({ ...p, attributes: { ...p.attributes, first_name: "x".repeat(100001) } }),
      "import_profiles",
    ),
  ).toThrow(/100 KB/);
  expect(makeBody("import_profiles", [p])).toEqual({
    data: { type: "profile-bulk-import-job", attributes: { profiles: { data: [p] } } },
  });
});

test("events have stable IDs and explicit times, and move profiles to bulk groups", () => {
  expect(parsePayload(JSON.stringify(event), "submit_events")).toEqual(event);
  for (const attributes of [
    { ...event.attributes, unique_id: "" },
    { ...event.attributes, time: undefined },
    { ...event.attributes, properties: null },
  ]) {
    expect(() => parsePayload(JSON.stringify({ ...event, attributes }), "submit_events")).toThrow();
  }
  const d = object(makeBody("submit_events", [event]).data);
  const groups = object(object(d.attributes)["events-bulk-create"]).data as {
    attributes: { profile: unknown; events: { data: { attributes: Record<string, unknown> }[] } };
  }[];
  expect(groups[0]?.attributes.profile).toEqual({ data: p });
  expect(groups[0]?.attributes.events.data[0]?.attributes.unique_id).toBe("order-1");
  expect(groups[0]?.attributes.events.data[0]?.attributes.profile).toBeUndefined();
});

describe("HTTP behavior", () => {
  test("sends authentication and revision and retries 429", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => {
        calls++;
        expect(r.headers.get("authorization")).toBe("Klaviyo-API-Key fixture-secret");
        expect(r.headers.get("revision")).toBe("2026-10-15");
        return calls === 1
          ? new Response("", { status: 429, headers: { "Retry-After": "0" } })
          : Response.json({ data: [] });
      },
    });
    try {
      expect(await request({ ...cfg, base: server.url.origin }, "/api/profiles/")).toEqual({ data: [] });
      expect(calls).toBe(2);
    } finally {
      server.stop(true);
    }
  });
  test("writes disabled before a request; POST 5xx never retried or leaked", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        calls++;
        return new Response("fixture-secret customer@example.invalid", { status: 503 });
      },
    });
    const local = { ...cfg, base: server.url.origin };
    try {
      await expect(request(local, "/api/profile-bulk-import-jobs/", makeBody("import_profiles", [p]))).rejects.toThrow(
        /ALLOW_WRITES/,
      );
      expect(calls).toBe(0);
      try {
        await request(
          { ...local, allowWrites: true },
          "/api/profile-bulk-import-jobs/",
          makeBody("import_profiles", [p]),
        );
        throw new Error("expected rejection");
      } catch (error) {
        expect(String(error)).toContain("outcome unknown");
        expect(String(error)).not.toContain("fixture-secret");
        expect(String(error)).not.toContain("customer@");
      }
      expect(calls).toBe(1);
    } finally {
      server.stop(true);
    }
  });
  test("does not follow redirects or retry before a long Retry-After", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => {
        calls++;
        return r.url.includes("long")
          ? new Response("", { status: 429, headers: { "Retry-After": "120" } })
          : new Response("", { status: 302, headers: { Location: "https://evil.invalid/api/" } });
      },
    });
    try {
      await expect(request({ ...cfg, base: server.url.origin }, "/api/long/")).rejects.toThrow(/120 seconds/);
      expect(calls).toBe(1);
      await expect(
        request(
          { ...cfg, base: server.url.origin, allowWrites: true },
          "/api/profiles/",
          makeBody("import_profiles", [p]),
        ),
      ).rejects.toThrow(/HTTP 302/);
      expect(calls).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

test("Orchard never falls back to a shared environment API key", () => {
  const oldKey = process.env.KLAVIYO_API_KEY;
  const oldMode = process.env.VGI_ORCHARD_HOSTED;
  process.env.KLAVIYO_API_KEY = "shared-environment-key";
  process.env.VGI_ORCHARD_HOSTED = "1";
  try {
    expect(() => configFromSecrets({})).toThrow(/Create a klaviyo secret/);
    expect(configFromSecrets({ a: { type: "klaviyo", api_key: "caller-key" } }).key).toBe("caller-key");
  } finally {
    if (oldKey === undefined) delete process.env.KLAVIYO_API_KEY;
    else process.env.KLAVIYO_API_KEY = oldKey;
    if (oldMode === undefined) delete process.env.VGI_ORCHARD_HOSTED;
    else process.env.VGI_ORCHARD_HOSTED = oldMode;
  }
});

test("microsecond timestamps preserve incremental checkpoint precision", () => {
  const col = { name: "updated_at", path: "attributes.updated", doc: "test", time: true };
  expect(valueAt({ attributes: { updated: "2026-01-01T00:00:00.123456Z" } }, col)).toBe(1767225600123456n);
  expect(valueAt({ attributes: { updated: "1970-01-01T01:00:00.000001+01:00" } }, col)).toBe(1n);
  expect(valueAt({ attributes: { updated: "1969-12-31T23:59:59.999999Z" } }, col)).toBe(-1n);
});
