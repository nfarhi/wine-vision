export type NeonConfig = { endpoint: string; connectionString: string };
export type SqlStatement = { query: string; params: string[] };
export type SqlResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  | { ok: false; code?: string; status?: number; message?: string };

export function getNeonConfig(): NeonConfig | null {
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
