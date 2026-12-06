export type NeonConfig = { endpoint: string; connectionString: string };
export type SqlStatement = { query: string; params: string[] };
export type SqlResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  | { ok: false; code?: string; status?: number; message?: string };

let warnedMissingConfig = false;

function cleanEnvValue(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePostgresUrl(raw: string): URL | null {
  if (!/^postgres(?:ql)?:\/\//i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    return parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

function isNeonHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".neon.tech") || lower.endsWith(".neon.build");
}

function toNeonEndpoint(hostname: string, host: string, customEndpoint?: string): string {
  if (customEndpoint) return customEndpoint;
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return `http://${host}/sql`;
  }
  return `https://${hostname.replace(/^[^.]+/, "api")}/sql`;
}

function scoreNeonEnvKey(key: string): number {
  if (key === "DATABASE_URL") return 100;
  if (key.endsWith("_DATABASE_URL") && !key.endsWith("_UNPOOLED")) return 90;
  if (key === "POSTGRES_URL") return 80;
  if (
    key.endsWith("_POSTGRES_URL") &&
    !key.endsWith("_NON_POOLING") &&
    !key.endsWith("_NO_SSL") &&
    !key.endsWith("_PRISMA_URL")
  ) {
    return 70;
  }
  if (key === "DATABASE_URL_UNPOOLED" || key.endsWith("_DATABASE_URL_UNPOOLED")) return 60;
  if (key === "POSTGRES_URL_NON_POOLING" || key.endsWith("_POSTGRES_URL_NON_POOLING")) return 50;
  if (key.endsWith("POSTGRES_PRISMA_URL")) return 40;
  return 10;
}

export function getNeonConfig(): NeonConfig | null {
  const customEndpoint = cleanEnvValue(process.env.NEON_HTTP_ENDPOINT) || undefined;

  // Pass 1: Find any Neon Postgres URL (including custom-prefixed Vercel integration vars)
  const neonCandidates: Array<{
    key: string;
    connectionString: string;
    parsed: URL;
    score: number;
  }> = [];

  for (const [key, rawValue] of Object.entries(process.env)) {
    const value = cleanEnvValue(rawValue);
    if (!value) continue;
    const parsed = parsePostgresUrl(value);
    if (!parsed || !isNeonHost(parsed.hostname)) continue;
    neonCandidates.push({
      key,
      connectionString: value,
      parsed,
      score: scoreNeonEnvKey(key),
    });
  }

  if (neonCandidates.length > 0) {
    neonCandidates.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
    const best = neonCandidates[0];
    return {
      endpoint: toNeonEndpoint(best.parsed.hostname, best.parsed.host, customEndpoint),
      connectionString: best.connectionString,
    };
  }

  // Pass 2: Reconstruct from PGHOST / <PREFIX>_PGHOST piece-wise variables
  const pgHostEntries = Object.entries(process.env)
    .filter(([key]) => key === "PGHOST" || key.endsWith("_PGHOST"))
    .sort(([a], [b]) => {
      if (a === "PGHOST" && b !== "PGHOST") return -1;
      if (b === "PGHOST" && a !== "PGHOST") return 1;
      return a.localeCompare(b);
    });

  for (const [key, rawHost] of pgHostEntries) {
    const host = cleanEnvValue(rawHost);
    if (!host || !isNeonHost(host)) continue;
    const prefix = key === "PGHOST" ? "" : key.slice(0, -"PGHOST".length);
    const user = cleanEnvValue(process.env[`${prefix}PGUSER`]);
    const password = cleanEnvValue(process.env[`${prefix}PGPASSWORD`]);
    const database = cleanEnvValue(process.env[`${prefix}PGDATABASE`]);
    if (!user || !password || !database) continue;

    const connectionString = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}/${encodeURIComponent(database)}?sslmode=require`;
    return {
      endpoint: toNeonEndpoint(host, host, customEndpoint),
      connectionString,
    };
  }

  // Pass 3: Local dev / test / custom HTTP SQL proxy fallback (skips non-Neon cloud hosts)
  for (const key of [
    "DATABASE_URL",
    "POSTGRES_URL",
    "DATABASE_URL_UNPOOLED",
    "POSTGRES_URL_NON_POOLING",
  ]) {
    const value = cleanEnvValue(process.env[key]);
    if (!value) continue;
    const parsed = parsePostgresUrl(value);
    if (!parsed) continue;
    if (customEndpoint || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return {
        endpoint: toNeonEndpoint(parsed.hostname, parsed.host, customEndpoint),
        connectionString: value,
      };
    }
  }

  if (!warnedMissingConfig) {
    warnedMissingConfig = true;
    const dbKeys = Object.keys(process.env)
      .filter((k) => /(DATABASE|POSTGRES|NEON|PGHOST)/i.test(k))
      .sort();
    console.warn(
      "[neon] No Neon Postgres configuration found. Matching env keys present:",
      dbKeys.join(", ") || "none"
    );
  }

  return null;
}

export async function runNeonQuery(
  config: NeonConfig,
  payload: SqlStatement | { queries: SqlStatement[] },
  options?: { timeoutMs?: number; silentCodes?: string[] }
): Promise<SqlResult> {
  const timeoutMs = options?.timeoutMs ?? 5000;
  const silentCodes = options?.silentCodes ?? ["42P01"];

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
      signal: AbortSignal.timeout(timeoutMs),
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
    let message: string | undefined;
    if (res.status === 400) {
      try {
        const errBody = (await res.json()) as { code?: string; message?: string };
        if (typeof errBody.code === "string") {
          code = errBody.code;
        }
        if (typeof errBody.message === "string") {
          message = errBody.message;
        }
      } catch {
        // Ignore non-JSON error body
      }
    }

    if (!code || !silentCodes.includes(code)) {
      console.warn("[neon] SQL failed:", res.status, code || "");
    }
    return { ok: false, code, status: res.status, message };
  } catch {
    return { ok: false };
  }
}
