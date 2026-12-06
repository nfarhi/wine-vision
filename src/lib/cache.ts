export type CacheSource = "memory" | "postgres";
export type CacheLookup = { data: Record<string, unknown>; source: CacheSource };

type NeonConfig = { endpoint: string; connectionString: string };
type SqlStatement = { query: string; params: string[] };
type SqlResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  | { ok: false; code?: string; status?: number };

const KEY_PREFIX = "wine:v1:";
const NEON_TIMEOUT_MS = 3500;
const MEMORY_MAX_ENTRIES = 100;
const MEMORY_MAX_TTL_MS = 30 * 60 * 1000;
const PRUNE_PROBABILITY = 0.05;

const memoryCache = new Map<string, { expiresAt: number; data: Record<string, unknown> }>();
let schemaInitPromise: Promise<boolean> | null = null;

function getNeonConfig(): NeonConfig | null {
  const connectionString = (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL_UNPOOLED ||
    process.env.POSTGRES_URL_NON_POOLING ||
    ""
  ).trim();

  if (!connectionString) return null;

  const customEndpoint = process.env.NEON_HTTP_ENDPOINT?.trim();
  if (customEndpoint) {
    return { endpoint: customEndpoint, connectionString };
  }

  try {
    const parsed = new URL(connectionString);
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return { endpoint: `http://${parsed.host}/sql`, connectionString };
    }
    const apiHost = parsed.hostname.replace(/^[^.]+/, "api");
    return { endpoint: `https://${apiHost}/sql`, connectionString };
  } catch {
    return null;
  }
}

export function normalizeWineKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`".,;:!?()[\]{}\-–—/\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function prepareKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const prefixed: string[] = [];
  for (const raw of keys) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = `${KEY_PREFIX}${trimmed}`;
    if (seen.has(key)) continue;
    seen.add(key);
    prefixed.push(key);
  }
  return prefixed;
}

function writeMemory(
  prefixedKeys: string[],
  data: Record<string, unknown>,
  ttlMs: number
): void {
  const expiresAt = Date.now() + Math.min(ttlMs, MEMORY_MAX_TTL_MS);
  for (const key of prefixedKeys) {
    if (!memoryCache.has(key) && memoryCache.size >= MEMORY_MAX_ENTRIES) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey) memoryCache.delete(oldestKey);
    }
    memoryCache.set(key, { expiresAt, data });
  }
}

async function runNeonQuery(
  config: NeonConfig,
  payload: SqlStatement | { queries: SqlStatement[] }
): Promise<SqlResult> {
  try {
    const res = await fetch(config.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Neon-Connection-String": config.connectionString,
        "Neon-Raw-Text-Output": "true",
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(NEON_TIMEOUT_MS),
    });

    if (res.ok) {
      const json = (await res.json()) as {
        rows?: unknown;
        results?: Array<{ rows?: unknown }>;
      };
      const rawRows = "queries" in payload ? json.results?.[0]?.rows : json.rows;
      const rows = Array.isArray(rawRows) ? (rawRows as Array<Record<string, unknown>>) : [];
      return { ok: true, rows };
    }

    let code: string | undefined;
    if (res.status === 400) {
      try {
        const errBody = (await res.json()) as { code?: string; message?: string };
        if (typeof errBody.code === "string") {
          code = errBody.code;
        }
      } catch {
        // Ignore non-JSON error body
      }
    }

    if (code !== "42P01") {
      console.warn("[cache] Neon SQL failed:", res.status, code || "");
    }
    return { ok: false, code, status: res.status };
  } catch {
    return { ok: false };
  }
}

async function ensureSchema(config: NeonConfig): Promise<boolean> {
  if (schemaInitPromise) return schemaInitPromise;

  schemaInitPromise = runNeonQuery(config, {
    queries: [
      {
        query:
          "CREATE TABLE IF NOT EXISTS wine_cache (cache_key TEXT PRIMARY KEY, payload JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        params: [],
      },
      {
        query:
          "CREATE INDEX IF NOT EXISTS wine_cache_expires_at_idx ON wine_cache (expires_at)",
        params: [],
      },
    ],
  }).then((res) => {
    if (!res.ok) {
      schemaInitPromise = null;
      return false;
    }
    return true;
  });

  return schemaInitPromise;
}

export async function getCachedEntry(keys: string[]): Promise<CacheLookup | null> {
  const prefixed = prepareKeys(keys);
  if (prefixed.length === 0) return null;

  const now = Date.now();
  for (const key of prefixed) {
    const entry = memoryCache.get(key);
    if (!entry) continue;
    if (now <= entry.expiresAt) {
      return { data: entry.data, source: "memory" };
    }
    memoryCache.delete(key);
  }

  const neon = getNeonConfig();
  if (!neon) return null;

  const result = await runNeonQuery(neon, {
    query: `WITH lookup AS (
  SELECT elem, ord
  FROM jsonb_array_elements_text($1::jsonb) WITH ORDINALITY AS t(elem, ord)
)
SELECT c.payload::text AS payload
FROM wine_cache c
JOIN lookup l ON c.cache_key = l.elem
WHERE c.expires_at > NOW()
ORDER BY l.ord ASC
LIMIT 1`,
    params: [JSON.stringify(prefixed)],
  });

  if (!result.ok || result.rows.length === 0) {
    return null;
  }

  const raw = result.rows[0]?.payload;
  let parsed: unknown = null;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  } else if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    parsed = raw;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const data = parsed as Record<string, unknown>;
  writeMemory(prefixed, data, MEMORY_MAX_TTL_MS);
  return { data, source: "postgres" };
}

export async function setCachedEntry(
  keys: string[],
  data: Record<string, unknown>,
  ttlSeconds: number
): Promise<void> {
  const prefixed = prepareKeys(keys);
  if (prefixed.length === 0) return;

  const safeTtlSeconds = Math.max(60, Math.floor(ttlSeconds));
  writeMemory(prefixed, data, safeTtlSeconds * 1000);

  const neon = getNeonConfig();
  if (!neon) return;

  const upsert: SqlStatement = {
    query: `INSERT INTO wine_cache (cache_key, payload, expires_at, updated_at)
SELECT k, $2::jsonb, NOW() + ($3::int * INTERVAL '1 second'), NOW()
FROM jsonb_array_elements_text($1::jsonb) AS k
ON CONFLICT (cache_key) DO UPDATE SET
  payload = EXCLUDED.payload,
  expires_at = EXCLUDED.expires_at,
  updated_at = NOW()`,
    params: [JSON.stringify(prefixed), JSON.stringify(data), String(safeTtlSeconds)],
  };

  const payload =
    Math.random() < PRUNE_PROBABILITY
      ? {
          queries: [
            upsert,
            { query: "DELETE FROM wine_cache WHERE expires_at <= NOW()", params: [] },
          ],
        }
      : upsert;

  const result = await runNeonQuery(neon, payload);
  if (!result.ok && result.code === "42P01") {
    const created = await ensureSchema(neon);
    if (created) {
      await runNeonQuery(neon, upsert);
    }
  }
}
