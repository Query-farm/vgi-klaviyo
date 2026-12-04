import { bool, field, hostedModeEnabled, type SecretTypeDescriptor, schema, secretOfType, utf8 } from "@query-farm/vgi";

export const REVISION = "2026-10-15";
export const SECRET_TYPE = "klaviyo";
export const API_SECRET: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "Klaviyo private API key, API revision, and explicit write capability.",
  schema: schema(
    [
      field(
        "api_key",
        utf8(),
        true,
        new Map([
          ["redact", "true"],
          ["vgi_doc", "Private API key; never a public site ID."],
        ]),
      ),
      field("revision", utf8(), true, new Map([["vgi_doc", `API revision, default ${REVISION}.`]])),
      field(
        "base_url",
        utf8(),
        true,
        new Map([
          ["vgi_doc", "API origin; defaults to https://a.klaviyo.com. Only loopback HTTP is allowed for fixtures."],
        ]),
      ),
      field(
        "allow_writes",
        bool,
        true,
        new Map([["vgi_doc", "Enable explicitly requested profile/event submissions. Defaults to false."]]),
      ),
    ],
    new Map([["vgi_doc_url", "https://developers.klaviyo.com/en/docs/get_started"]]),
  ),
};
export interface Config {
  key: string;
  base: string;
  revision: string;
  allowWrites: boolean;
}
export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as JsonObject;
}
export function configFromSecrets(secrets: Record<string, Record<string, unknown>>): Config {
  const s = secretOfType(secrets, SECRET_TYPE);
  const key =
    typeof s?.api_key === "string" ? s.api_key : hostedModeEnabled() ? undefined : process.env.KLAVIYO_API_KEY;
  if (!key)
    throw new Error(
      "Create a klaviyo secret with API_KEY (KLAVIYO_API_KEY is a fallback only outside Orchard hosted mode)",
    );
  const base = new URL(typeof s?.base_url === "string" ? s.base_url : "https://a.klaviyo.com");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/" ||
    !(base.protocol === "https:" || (base.protocol === "http:" && loopback))
  ) {
    throw new Error("base_url must be an HTTPS origin, or loopback HTTP for fixtures");
  }
  const revision = typeof s?.revision === "string" ? s.revision : REVISION;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(revision)) throw new Error("revision must be YYYY-MM-DD");
  return { key, base: base.origin, revision, allowWrites: s?.allow_writes === true };
}
export function checkedUrl(cfg: Config, path: string): URL {
  const url = new URL(path, cfg.base);
  if (url.origin !== cfg.base || !url.pathname.startsWith("/api/") || url.username || url.password || url.hash) {
    throw new Error("Refusing an API or pagination URL outside the configured Klaviyo origin and /api/ path");
  }
  return url;
}
export function retryDelay(value: string | null, attempt: number, now = Date.now()): number {
  if (value && /^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  if (value && Number.isFinite(Date.parse(value))) return Math.max(0, Date.parse(value) - now);
  return Math.min(1000 * 2 ** attempt, 16000);
}
export async function request(cfg: Config, path: string, body?: JsonObject): Promise<JsonObject> {
  const url = checkedUrl(cfg, path);
  const method = body ? "POST" : "GET";
  if (body && !cfg.allowWrites) throw new Error("Writes require ALLOW_WRITES true in the klaviyo secret");
  const payload = body ? JSON.stringify(body) : undefined;
  if (payload && Buffer.byteLength(payload) > 4_900_000)
    throw new Error("Batch exceeds the 4.9 MB worker payload limit; reduce batch_size");
  for (let attempt = 0; attempt < 4; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        body: payload,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Klaviyo-API-Key ${cfg.key}`,
          revision: cfg.revision,
          Accept: "application/vnd.api+json",
          ...(body ? { "Content-Type": "application/vnd.api+json" } : {}),
        },
      });
    } catch {
      // A transport failure after POST may mean the job was accepted. Never retry it blindly.
      if (body || attempt === 3)
        throw new Error(
          `${method} ${url.pathname}: transport failure${body ? "; submission outcome unknown; reconcile before retrying" : ""}`,
        );
      await Bun.sleep(retryDelay(null, attempt));
      continue;
    }
    if (response.ok) {
      try {
        const text = await response.text();
        return text ? object(JSON.parse(text)) : {};
      } catch {
        throw new Error(
          `${method} ${url.pathname}: invalid JSON response${body ? "; submission outcome unknown; reconcile before retrying" : ""}`,
        );
      }
    }
    const canRetry = response.status === 429 || (!body && response.status >= 500);
    if (canRetry && attempt < 3) {
      const delay = retryDelay(response.headers.get("Retry-After"), attempt);
      await response.body?.cancel();
      if (delay > 60_000)
        throw new Error(
          `${method} ${url.pathname}: HTTP ${response.status}; retry after ${Math.ceil(delay / 1000)} seconds`,
        );
      await Bun.sleep(delay);
      continue;
    }
    await response.body?.cancel();
    // Response bodies can contain customer data or echo request values.
    throw new Error(
      `${method} ${url.pathname}: HTTP ${response.status}${response.status === 403 ? "; check API key scopes and account entitlements" : ""}${body && response.status >= 500 ? "; submission outcome unknown; reconcile before retrying" : ""}`,
    );
  }
  throw new Error("Klaviyo retry budget exhausted");
}
