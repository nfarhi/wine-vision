import { getNeonConfig, runNeonQuery, type NeonConfig, type SqlStatement } from "@/lib/neon";

export type StoredWineRecord = {
  id: string;
  name: string;
  producer: string;
  date: string;
  price: string;
  image: string;
  result: Record<string, unknown>;
};

const MAX_BATCH_UPSERT = 50;
const MAX_IMAGE_CHARS = 200_000;

let winesSchemaPromise: Promise<boolean> | null = null;

export function isCabinetConfigured(): boolean {
  return getNeonConfig() !== null;
}

async function ensureWinesSchema(config: NeonConfig): Promise<boolean> {
  if (winesSchemaPromise) return winesSchemaPromise;

  winesSchemaPromise = runNeonQuery(config, {
    queries: [
      {
        query:
          "CREATE TABLE IF NOT EXISTS saved_wines (id TEXT PRIMARY KEY, name TEXT NOT NULL, producer TEXT NOT NULL DEFAULT '', logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), price TEXT NOT NULL DEFAULT 'Not available', image TEXT NOT NULL DEFAULT '', result JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        params: [],
      },
      {
        query: "CREATE INDEX IF NOT EXISTS saved_wines_logged_at_idx ON saved_wines (logged_at DESC)",
        params: [],
      },
    ],
  }).then((res) => {
    if (!res.ok) {
      winesSchemaPromise = null;
      return false;
    }
    return true;
  });

  return winesSchemaPromise;
}

export function sanitizeWineInput(input: unknown): StoredWineRecord | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }

  const record = input as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id || id.length > 128) {
    return null;
  }

  const rawResult = record.result;
  if (typeof rawResult !== "object" || rawResult === null || Array.isArray(rawResult)) {
    return null;
  }

  const name =
    typeof record.name === "string" && record.name.trim()
      ? record.name.trim().slice(0, 300)
      : "Unidentified wine";

  const producer =
    typeof record.producer === "string" ? record.producer.trim().slice(0, 200) : "";

  const rawDate = typeof record.date === "string" ? record.date.trim() : "";
  const parsedMs = rawDate ? Date.parse(rawDate) : Number.NaN;
  const date = Number.isFinite(parsedMs)
    ? new Date(parsedMs).toISOString()
    : new Date().toISOString();

  const price =
    typeof record.price === "string" && record.price.trim()
      ? record.price.trim().slice(0, 100)
      : "Not available";

  const rawImage = typeof record.image === "string" ? record.image : "";
  const image =
    rawImage.startsWith("data:image/") && rawImage.length <= MAX_IMAGE_CHARS ? rawImage : "";

  return {
    id,
    name,
    producer,
    date,
    price,
    image,
    result: rawResult as Record<string, unknown>,
  };
}

export async function listWines(
  limit = 200
): Promise<{ ok: true; persisted: boolean; wines: StoredWineRecord[] } | { ok: false }> {
  const neon = getNeonConfig();
  if (!neon) {
    return { ok: true, persisted: false, wines: [] };
  }

  const safeLimit = Math.min(500, Math.max(1, Math.floor(limit)));
  const res = await runNeonQuery(neon, {
    query: `SELECT
  id,
  name,
  producer,
  to_char(logged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS date,
  price,
  image,
  result::text AS result
FROM saved_wines
ORDER BY logged_at DESC
LIMIT $1::int`,
    params: [String(safeLimit)],
  });

  if (!res.ok) {
    if (res.code === "42P01") {
      return { ok: true, persisted: true, wines: [] };
    }
    return { ok: false };
  }

  const wines: StoredWineRecord[] = [];
  for (const row of res.rows) {
    const id = typeof row.id === "string" ? row.id : "";
    const name = typeof row.name === "string" ? row.name : "";
    if (!id || !name) continue;

    let parsedResult: unknown = null;
    if (typeof row.result === "string") {
      try {
        parsedResult = JSON.parse(row.result);
      } catch {
        continue;
      }
    } else if (typeof row.result === "object" && row.result !== null && !Array.isArray(row.result)) {
      parsedResult = row.result;
    }

    if (typeof parsedResult !== "object" || parsedResult === null || Array.isArray(parsedResult)) {
      continue;
    }

    wines.push({
      id,
      name,
      producer: typeof row.producer === "string" ? row.producer : "",
      date:
        typeof row.date === "string" && row.date
          ? row.date
          : new Date().toISOString(),
      price: typeof row.price === "string" ? row.price : "Not available",
      image: typeof row.image === "string" ? row.image : "",
      result: parsedResult as Record<string, unknown>,
    });
  }

  return { ok: true, persisted: true, wines };
}

export async function upsertWines(
  records: StoredWineRecord[]
): Promise<{ ok: true; persisted: boolean; saved: number } | { ok: false }> {
  const neon = getNeonConfig();
  if (!neon) {
    return { ok: true, persisted: false, saved: 0 };
  }

  const batch = records.slice(0, MAX_BATCH_UPSERT);
  if (batch.length === 0) {
    return { ok: true, persisted: true, saved: 0 };
  }

  const statements: SqlStatement[] = batch.map((r) => ({
    query: `INSERT INTO saved_wines (id, name, producer, logged_at, price, image, result, updated_at)
VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7::jsonb, NOW())
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  producer = EXCLUDED.producer,
  price = EXCLUDED.price,
  image = CASE WHEN EXCLUDED.image <> '' THEN EXCLUDED.image ELSE saved_wines.image END,
  result = EXCLUDED.result,
  updated_at = NOW()`,
    params: [r.id, r.name, r.producer, r.date, r.price, r.image, JSON.stringify(r.result)],
  }));

  const payload = statements.length === 1 ? statements[0] : { queries: statements };
  let res = await runNeonQuery(neon, payload);

  if (!res.ok && res.code === "42P01") {
    const created = await ensureWinesSchema(neon);
    if (created) {
      res = await runNeonQuery(neon, payload);
    }
  }

  if (!res.ok) {
    return { ok: false };
  }

  return { ok: true, persisted: true, saved: batch.length };
}

export async function deleteWine(
  id: string
): Promise<{ ok: true; persisted: boolean; deleted: boolean } | { ok: false }> {
  const neon = getNeonConfig();
  if (!neon) {
    return { ok: true, persisted: false, deleted: false };
  }

  const res = await runNeonQuery(neon, {
    query: "DELETE FROM saved_wines WHERE id = $1 RETURNING id",
    params: [id],
  });

  if (!res.ok) {
    if (res.code === "42P01") {
      return { ok: true, persisted: true, deleted: false };
    }
    return { ok: false };
  }

  return { ok: true, persisted: true, deleted: res.rows.length > 0 };
}
