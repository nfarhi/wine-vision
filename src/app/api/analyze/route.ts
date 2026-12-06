// src/app/api/analyze/route.ts
export const runtime = "nodejs";

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { NextResponse } from "next/server";
import OpenAI from "openai";

type GrapePart = { variety: string; percent: number | null };
type EvidenceItem = { title: string; url: string; snippet: string };

const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const GROUNDING_MODEL = process.env.OPENAI_GROUNDING_MODEL || MODEL;
const TAVILY_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 100;

let cachedClient: { apiKey: string; client: OpenAI } | null = null;
const responseCache = new Map<string, { expiresAt: number; data: Record<string, unknown> }>();

function getOpenAIClient(apiKey: string): OpenAI {
  if (cachedClient && cachedClient.apiKey === apiKey) {
    return cachedClient.client;
  }
  const client = new OpenAI({ apiKey });
  cachedClient = { apiKey, client };
  return client;
}

function getCached(key: string): Record<string, unknown> | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key: string, data: Record<string, unknown>) {
  if (responseCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, data });
}

const jsonSchema = {
  recognizedLabel: {
    producer: "",
    wine: "",
    appellation: "",
    region: "",
    country: "",
    vintage: null as number | null,
  },
  grapes: [] as GrapePart[],
  abv: null as number | null,
  tastingNotes: {
    nose: [] as string[],
    palate: [] as string[],
    finish: "",
    wsetLevel2: {
      colour: "",
      noseIntensity: "",
      sweetness: "",
      acidity: "",
      tannin: "",
      body: "",
      alcohol: "",
      finishLength: "",
    },
  },
  drinkWindow: {
    drinkNow: false,
    from: "",
    to: "",
    peakFrom: "",
    peakTo: "",
    decant: "",
  },
  priceEstimate: {
    currency: "GBP",
    low: null as number | null,
    high: null as number | null,
    confidence: "low" as "low" | "medium" | "high",
    note: "",
  },
  caveats: [] as string[],
  aromasAndFlavours: {
    primary: [] as string[],
    secondary: [] as string[],
    tertiary: [] as string[],
  },
  sources: [] as Array<{ title: string; url: string }>,
};

const patchSchema = {
  drinkWindow: jsonSchema.drinkWindow,
  priceEstimate: jsonSchema.priceEstimate,
  sources: jsonSchema.sources,
};

const JSON_SCHEMA_STR = JSON.stringify(jsonSchema);
const PATCH_SCHEMA_STR = JSON.stringify(patchSchema);

const SYSTEM_PROMPT_VISION = `You are a master sommelier. Return ONLY valid JSON matching the provided schema. If unknown, use null/""/[].
Fill WSET Level 2 systematic tasting notes based on the wine, grape and region.
For colour, use WSET Level 2 colour terms: white (lemon, gold, amber, brown); red (purple, ruby, garnet, tawny, brown); rosé (pink, salmon, orange). Do not return colour intensity.
For noseIntensity use light, medium or pronounced. For alcohol use low, medium or high; also return numeric percentage in abv when known.
Keep tasting notes succinct. Include 'aromasAndFlavours' (primary/secondary/tertiary).
Provide grapes as [{ variety, percent|null }] summing ≈100 when known.
If web evidence is provided, ground priceEstimate (GBP UK/EU retail for this vintage where possible), drinkWindow (with one-line decant note), and 0-5 'sources' (title+url) in that evidence.`;

const SYSTEM_PROMPT_GROUNDED_PATCH = `You are a sommelier grounding price and drink window in provided UK/EU web evidence.
Return ONLY valid JSON matching this compact patch schema (do NOT repeat other fields):
${PATCH_SCHEMA_STR}
Use the evidence to estimate typical retail price for this vintage (currency GBP where possible), realistic drinkWindow + one-line decant recommendation, and 0-5 'sources' (title+url) actually used. If price is weakly supported, set confidence="low" and explain briefly in priceEstimate.note.`;

async function fetchTavilyEvidence(query: string, tavilyKey?: string): Promise<EvidenceItem[]> {
  if (!tavilyKey || !query) return [];
  try {
    const searchRes = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: tavilyKey,
        query,
        include_answer: false,
        max_results: 4,
        search_depth: "basic",
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TAVILY_TIMEOUT_MS),
    });

    if (!searchRes.ok) return [];
    const data = (await searchRes.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    return (
      data.results
        ?.filter((r) => Boolean(r.url))
        .map((r) => ({
          title: r.title?.slice(0, 140) || "Result",
          url: r.url as string,
          snippet: r.content?.slice(0, 400) || "",
        })) ?? []
    );
  } catch {
    return [];
  }
}

async function groundWithPatch(
  openai: OpenAI,
  parsed1: Record<string, unknown>,
  evidence: EvidenceItem[]
): Promise<Record<string, unknown>> {
  const recognized = (parsed1.recognizedLabel ?? {}) as Record<string, unknown>;
  const userPrompt =
    `Wine: ${JSON.stringify(recognized)}\n` +
    `Initial drinkWindow/priceEstimate: ${JSON.stringify({
      drinkWindow: parsed1.drinkWindow,
      priceEstimate: parsed1.priceEstimate,
    })}\n` +
    `Web evidence:\n${JSON.stringify(evidence)}`;

  const grounded = await openai.chat.completions.create({
    model: GROUNDING_MODEL,
    messages: [
      { role: "system", content: SYSTEM_PROMPT_GROUNDED_PATCH },
      { role: "user", content: userPrompt },
    ],
  });

  const raw2 = grounded.choices?.[0]?.message?.content || "{}";
  const finalData: Record<string, unknown> = { ...parsed1 };

  try {
    const patch = JSON.parse(stripCodeFences(raw2)) as Record<string, unknown>;
    if (patch.drinkWindow && typeof patch.drinkWindow === "object") {
      finalData.drinkWindow = patch.drinkWindow;
    }
    if (patch.priceEstimate && typeof patch.priceEstimate === "object") {
      finalData.priceEstimate = patch.priceEstimate;
    }
    if (Array.isArray(patch.sources) && patch.sources.length > 0) {
      finalData.sources = patch.sources;
    }
  } catch {
    const priceEstimate = { ...((finalData.priceEstimate ?? {}) as Record<string, unknown>) };
    priceEstimate.note = `${String(priceEstimate.note || "").trim()} (Grounding step failed to parse JSON; prices may be less reliable.)`.trim();
    finalData.priceEstimate = priceEstimate;
  }

  if (!Array.isArray(finalData.sources) || finalData.sources.length === 0) {
    finalData.sources = evidence.slice(0, 5).map((e) => ({
      title: e.title,
      url: e.url,
    }));
  }

  return finalData;
}

export async function POST(req: Request) {
  try {
    const form = await req.formData();
    const file = form.get("image");
    const wineName = String(form.get("wineName") || "").trim();
    const uploadedFile = file instanceof File && file.size > 0 ? file : null;

    if (!uploadedFile && !wineName) {
      return NextResponse.json({ error: "No image or wine name supplied" }, { status: 400 });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: "Server misconfiguration: OPENAI_API_KEY is not set" },
        { status: 500 }
      );
    }

    const wantsStream = req.headers.get("accept")?.includes("application/x-ndjson") ?? false;
    const tavilyKey = process.env.TAVILY_API_KEY;
    const openai = getOpenAIClient(apiKey);

    let imageBuffer: Buffer | null = null;
    let cacheKey: string;
    if (uploadedFile) {
      imageBuffer = Buffer.from(await uploadedFile.arrayBuffer());
      cacheKey = `img:${createHash("sha256").update(imageBuffer).digest("hex")}`;
    } else {
      cacheKey = `name:${wineName.toLowerCase().replace(/\s+/g, " ")}`;
    }

    const cached = getCached(cacheKey);
    if (cached) {
      if (wantsStream) {
        return new Response(`${JSON.stringify({ type: "final", data: cached })}\n`, {
          headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
        });
      }
      return NextResponse.json({ ok: true, data: cached });
    }

    // Fast path for typed wine names: fetch Tavily evidence first (basic, 2.5s cap)
    // and synthesize everything in a SINGLE LLM call instead of two sequential calls.
    if (!uploadedFile) {
      const evidence = await fetchTavilyEvidence(buildRetailQuery(wineName), tavilyKey);
      const evidenceBlock =
        evidence.length > 0 ? `\nWeb evidence:\n${JSON.stringify(evidence)}` : "";
      const userPrompt = `Identify the wine named "${wineName}" and fill this JSON schema exactly:${evidenceBlock}\nSchema:\n${JSON_SCHEMA_STR}`;

      const completion = await openai.chat.completions.create({
        model: MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT_VISION },
          { role: "user", content: userPrompt },
        ],
      });

      const raw = completion.choices?.[0]?.message?.content || "{}";
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(stripCodeFences(raw));
      } catch {
        return NextResponse.json(
          { error: "Model returned non-JSON in stage 1", raw },
          { status: 502 }
        );
      }

      if (
        evidence.length > 0 &&
        (!Array.isArray(parsed.sources) || parsed.sources.length === 0)
      ) {
        parsed.sources = evidence.slice(0, 5).map((e) => ({ title: e.title, url: e.url }));
      }

      setCached(cacheKey, parsed);
      if (wantsStream) {
        return new Response(`${JSON.stringify({ type: "final", data: parsed })}\n`, {
          headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
        });
      }
      return NextResponse.json({ ok: true, data: parsed });
    }

    // Image path: run Vision stage 1, stream partial result immediately when supported,
    // then run fast Tavily + compact patch-only grounding.
    const base64 = imageBuffer!.toString("base64");
    const mimeType = uploadedFile.type || "image/jpeg";
    const userPrompt1 = `Identify the wine from this label image and fill this JSON schema exactly:\n${JSON_SCHEMA_STR}`;

    const runVisionStage = async (): Promise<Record<string, unknown>> => {
      const vision = await openai.chat.completions.create({
        model: MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT_VISION },
          {
            role: "user",
            content: [
              { type: "text", text: userPrompt1 },
              {
                type: "image_url",
                image_url: {
                  url: `data:${mimeType};base64,${base64}`,
                },
              },
            ],
          },
        ],
      });

      const raw1 = vision.choices?.[0]?.message?.content || "{}";
      try {
        return JSON.parse(stripCodeFences(raw1));
      } catch {
        throw new Error("Model returned non-JSON in stage 1");
      }
    };

    if (wantsStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const send = (obj: unknown) =>
            controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          try {
            const parsed1 = await runVisionStage();
            const q = buildQueryFromLabel(parsed1);

            if (!tavilyKey || !q) {
              setCached(cacheKey, parsed1);
              send({ type: "final", data: parsed1 });
              controller.close();
              return;
            }

            // Deliver stage 1 immediately so the UI renders tasting notes without waiting for search.
            send({ type: "partial", data: parsed1 });

            const evidence = await fetchTavilyEvidence(q, tavilyKey);
            const finalData =
              evidence.length > 0 ? await groundWithPatch(openai, parsed1, evidence) : parsed1;

            setCached(cacheKey, finalData);
            send({ type: "final", data: finalData });
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : "Unexpected error";
            send({ type: "error", error: message });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-store",
        },
      });
    }

    const parsed1 = await runVisionStage();
    const q = buildQueryFromLabel(parsed1);
    const evidence = await fetchTavilyEvidence(q, tavilyKey);
    const finalData =
      evidence.length > 0 ? await groundWithPatch(openai, parsed1, evidence) : parsed1;

    setCached(cacheKey, finalData);
    return NextResponse.json({ ok: true, data: finalData });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

function stripCodeFences(s: string) {
  return s.replace(/^```(json)?/i, "").replace(/```$/i, "").trim();
}

function buildRetailQuery(terms: string): string {
  const cleaned = terms.trim();
  if (!cleaned) return "";
  return `${cleaned} price site:wine-searcher.com OR site:thewinesociety.com OR site:berrybros.com OR site:vinatis.co.uk OR site:vinissimus.co.uk OR site:waitrose.com OR site:majestic.co.uk`;
}

function buildQueryFromLabel(label: Record<string, unknown>): string {
  const recognized = (label.recognizedLabel ?? {}) as Record<string, unknown>;
  const parts = [
    recognized.producer,
    recognized.wine,
    recognized.appellation,
    recognized.region,
    recognized.country,
    recognized.vintage,
  ]
    .filter(Boolean)
    .join(" ");

  return buildRetailQuery(parts);
}
