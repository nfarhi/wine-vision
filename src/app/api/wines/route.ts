export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { deleteWine, listWines, sanitizeWineInput, upsertWines } from "@/lib/wines";

export async function GET() {
  const res = await listWines(200);
  if (!res.ok) {
    return NextResponse.json({ error: "Unable to load saved wines" }, { status: 503 });
  }
  return NextResponse.json(
    { ok: true, persisted: res.persisted, wines: res.wines },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
  }

  const payload = body as { wine?: unknown; wines?: unknown };
  const rawItems = Array.isArray(payload.wines)
    ? payload.wines
    : payload.wine !== undefined
      ? [payload.wine]
      : [];

  const validRecords = rawItems
    .map((item) => sanitizeWineInput(item))
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (validRecords.length === 0) {
    return NextResponse.json({ error: "No valid wine records provided" }, { status: 400 });
  }

  const res = await upsertWines(validRecords);
  if (!res.ok) {
    return NextResponse.json({ error: "Unable to save wines" }, { status: 503 });
  }

  return NextResponse.json(
    { ok: true, persisted: res.persisted, saved: res.saved },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id")?.trim() || "";
  if (!id || id.length > 128) {
    return NextResponse.json({ error: "Missing or invalid wine id" }, { status: 400 });
  }

  const res = await deleteWine(id);
  if (!res.ok) {
    return NextResponse.json({ error: "Unable to delete wine" }, { status: 503 });
  }

  return NextResponse.json(
    { ok: true, persisted: res.persisted, deleted: res.deleted },
    { headers: { "Cache-Control": "no-store" } }
  );
}
