// src/app/api/analyze/route.ts
export const runtime = "nodejs";

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { NextResponse } from "next/server";
import OpenAI from "openai";
import { getCachedEntry, normalizeWineKey, setCachedEntry } from "@/lib/cache";

type GrapePart = { variety: string; percent: number | null };
type EvidenceItem = { title: string; url: string; snippet: string };

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const GROUNDING_MODEL = process.env.OPENAI_GROUNDING_MODEL || MODEL;
const STAGE1_REASONING_EFFORT = (process.env.OPENAI_STAGE1_REASONING_EFFORT ||
  "low") as ReasoningEffort;
const GROUNDING_REASONING_EFFORT = (process.env.OPENAI_GROUNDING_REASONING_EFFORT ||
  "none") as ReasoningEffort;
const TAVILY_TIMEOUT_MS = 4500;
const DEFAULT_CACHE_TTL_SECONDS = parsePositiveInt(
  process.env.CACHE_TTL_SECONDS,
  24 * 60 * 60
);
const UNPRICED_CACHE_TTL_SECONDS = 5 * 60;

const PRICE_DOMAINS = [
  "wine-searcher.com",
  "vivino.com",
  "thewinesociety.com",
  "berrybros.com",
  "bbr.com",
  "majestic.co.uk",
  "waitrosecellar.com",
  "vinatis.co.uk",
  "vinissimus.co.uk",
  "wine.com",
  "totalwine.com",
  "klwines.com",
];

const PRICE_SIGNAL_RE =
  /([£$€]\s*\d[\d,]*(?:\.\d{1,2})?|\b(?:GBP|USD|EUR)\s*\d[\d,]*|\d[\d,]*\s*(?:GBP|USD|EUR)\b|\bprice\b[^.\n]{0,25}\d{2,})/i;

let cachedClient: { apiKey: string; client: OpenAI } | null = null;

function getOpenAIClient(apiKey: string): OpenAI {
  if (cachedClient && cachedClient.apiKey === apiKey) {
    return cachedClient.client;
  }
  const client = new OpenAI({ apiKey });
  cachedClient = { apiKey, client };
  return client;
}

function hasEstimatedPrice(data: Record<string, unknown>): boolean {
  const pe = data.priceEstimate as Record<string, unknown> | null | undefined;
  return pe != null && typeof pe === "object" && (pe.low != null || pe.high != null);
}

function buildCanonicalWineKey(data: Record<string, unknown>): string {
  const normalized = normalizeWineKey(buildTermsFromLabel(data).exact);
  return normalized ? `wine:${normalized}` : "";
}

function mergeCachedPricing(
  stage1: Record<string, unknown>,
  cached: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...stage1 };
  if (
    cached.drinkWindow &&
    typeof cached.drinkWindow === "object" &&
    !Array.isArray(cached.drinkWindow)
  ) {
    merged.drinkWindow = cached.drinkWindow;
  }
  if (
    cached.priceEstimate &&
    typeof cached.priceEstimate === "object" &&
    !Array.isArray(cached.priceEstimate)
  ) {
    merged.priceEstimate = cached.priceEstimate;
  }
  if (Array.isArray(cached.sources) && cached.sources.length > 0) {
    merged.sources = cached.sources;
  }
  return merged;
}

async function cacheAnalysisResult(
  primaryKeys: string[],
  data: Record<string, unknown>
): Promise<void> {
  const keys = [...primaryKeys, buildCanonicalWineKey(data)].filter(Boolean);
  const ttl = hasEstimatedPrice(data) ? DEFAULT_CACHE_TTL_SECONDS : UNPRICED_CACHE_TTL_SECONDS;
  await setCachedEntry(keys, data, ttl);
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
If web evidence is provided, extract numeric retail priceEstimate.low and priceEstimate.high from the evidence (prefer GBP; if evidence is in USD/EUR, either convert to approximate GBP or set currency accordingly), set drinkWindow (with one-line decant note), and include 0-5 'sources' (title+url).`;

const SYSTEM_PROMPT_GROUNDED_PATCH = `You are a sommelier grounding wine retail price and drink window in provided web evidence.
Return ONLY valid JSON matching this compact patch schema (do NOT repeat other fields):
${PATCH_SCHEMA_STR}
Extract numeric retail priceEstimate.low and priceEstimate.high directly from the evidence whenever prices appear (prefer GBP; if evidence is in USD or EUR, convert to approximate GBP or set currency to "USD"/"EUR" to match).
Set confidence="high" for an exact vintage match, "medium" for a nearby vintage or single retailer, and "low" only if no retail price was found (explain briefly in priceEstimate.note).
Also refine drinkWindow + one-line decant recommendation, and include 0-5 'sources' (title+url) actually used.`;

async function runTavilySearch(
  query: string,
  tavilyKey: string,
  options?: { includeDomains?: string[]; searchDepth?: "basic" | "advanced"; maxResults?: number }
): Promise<EvidenceItem[]> {
  try {
    const body: Record<string, unknown> = {
      api_key: tavilyKey,
      query,
      include_answer: false,
      max_results: options?.maxResults ?? 4,
      search_depth: options?.searchDepth ?? "basic",
    };
    if (options?.includeDomains?.length) {
      body.include_domains = options.includeDomains;
    }

    const searchRes = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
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
          snippet: r.content?.slice(0, 700) || "",
        })) ?? []
    );
  } catch {
    return [];
  }
}

function hasPriceSignal(item: EvidenceItem): boolean {
  return PRICE_SIGNAL_RE.test(`${item.title} ${item.snippet}`);
}

function mergeAndRankEvidence(batches: EvidenceItem[][], limit = 6): EvidenceItem[] {
  const seen = new Set<string>();
  const merged: EvidenceItem[] = [];
  for (const batch of batches) {
    for (const item of batch) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      merged.push(item);
    }
  }
  merged.sort((a, b) => Number(hasPriceSignal(b)) - Number(hasPriceSignal(a)));
  return merged.slice(0, limit);
}

async function fetchPriceEvidenceLoop(
  exactTerms: string,
  broadTerms: string,
  tavilyKey?: string
): Promise<EvidenceItem[]> {
  if (!tavilyKey || !exactTerms) return [];

  // Pass 1 (parallel): domain-targeted wine retailers + broad web search, both with "price".
  const [retailResults, broadResults] = await Promise.all([
    runTavilySearch(`${exactTerms} price`, tavilyKey, {
      includeDomains: PRICE_DOMAINS,
      searchDepth: "basic",
      maxResults: 4,
    }),
    runTavilySearch(`${exactTerms} wine bottle price`, tavilyKey, {
      searchDepth: "basic",
      maxResults: 4,
    }),
  ]);

  let combined = mergeAndRankEvidence([retailResults, broadResults]);
  if (combined.some(hasPriceSignal)) return combined;

  // Pass 2 (conditional fallback): only runs when Pass 1 found no explicit price numbers.
  const fallbackQueries: Promise<EvidenceItem[]>[] = [];
  if (broadTerms && broadTerms.toLowerCase() !== exactTerms.toLowerCase()) {
    fallbackQueries.push(
      runTavilySearch(`${broadTerms} wine price`, tavilyKey, {
        searchDepth: "basic",
        maxResults: 4,
      })
    );
  }
  fallbackQueries.push(
    runTavilySearch(`${exactTerms} price`, tavilyKey, {
      searchDepth: "advanced",
      maxResults: 4,
    })
  );

  const fallbackBatches = await Promise.all(fallbackQueries);
  combined = mergeAndRankEvidence([combined, ...fallbackBatches]);
  return combined;
}

async function createJsonCompletion(
  openai: OpenAI,
  model: string,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  reasoningEffort?: ReasoningEffort
): Promise<string> {
  const effortParam = reasoningEffort
    ? ({ reasoning_effort: reasoningEffort } as Record<string, unknown>)
    : {};

  try {
    const res = await openai.chat.completions.create({
      model,
      messages,
      response_format: { type: "json_object" },
      ...effortParam,
    });
    const msg = res.choices?.[0]?.message;
    if (msg?.refusal) throw new Error(`Model refused request: ${msg.refusal}`);
    return msg?.content || "";
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (/response_format|reasoning_effort/i.test(msg)) {
      const res = await openai.chat.completions.create({
        model,
        messages,
        ...(/reasoning_effort/i.test(msg) ? {} : effortParam),
        ...(/response_format/i.test(msg) ? {} : { response_format: { type: "json_object" } }),
      });
      const fallbackMsg = res.choices?.[0]?.message;
      if (fallbackMsg?.refusal) throw new Error(`Model refused request: ${fallbackMsg.refusal}`);
      return fallbackMsg?.content || "";
    }
    throw err;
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

  const raw2 = await createJsonCompletion(
    openai,
    GROUNDING_MODEL,
    [
      { role: "system", content: SYSTEM_PROMPT_GROUNDED_PATCH },
      { role: "user", content: userPrompt },
    ],
    GROUNDING_REASONING_EFFORT
  );

  const finalData: Record<string, unknown> = { ...parsed1 };

  const patch = parseModelJson(raw2);
  if (patch) {
    if (patch.drinkWindow && typeof patch.drinkWindow === "object") {
      finalData.drinkWindow = patch.drinkWindow;
    }
    if (patch.priceEstimate && typeof patch.priceEstimate === "object") {
      finalData.priceEstimate = patch.priceEstimate;
    }
    if (Array.isArray(patch.sources) && patch.sources.length > 0) {
      finalData.sources = patch.sources;
    }
  } else {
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
    let imgKey = "";
    let normalizedName = "";
    let initialKeys: string[];
    if (uploadedFile) {
      imageBuffer = Buffer.from(await uploadedFile.arrayBuffer());
      imgKey = `img:${createHash("sha256").update(imageBuffer).digest("hex")}`;
      initialKeys = [imgKey];
    } else {
      normalizedName = normalizeWineKey(wineName);
      initialKeys = normalizedName ? [`name:${normalizedName}`, `wine:${normalizedName}`] : [];
    }

    const cached = await getCachedEntry(initialKeys);
    if (cached) {
      const cacheHeader = `HIT-${cached.source.toUpperCase()}`;
      if (wantsStream) {
        return new Response(`${JSON.stringify({ type: "final", data: cached.data })}\n`, {
          headers: {
            "Content-Type": "application/x-ndjson",
            "Cache-Control": "no-store",
            "X-Cache": cacheHeader,
          },
        });
      }
      return NextResponse.json(
        { ok: true, data: cached.data },
        { headers: { "X-Cache": cacheHeader } }
      );
    }

    // Fast path for typed wine names: run the price search loop first
    // and synthesize everything in a SINGLE LLM call instead of two sequential calls.
    if (!uploadedFile) {
      const broadName = wineName.replace(/\b(19|20)\d{2}\b/g, "").replace(/\s+/g, " ").trim();
      const evidence = await fetchPriceEvidenceLoop(wineName, broadName, tavilyKey);
      const evidenceBlock =
        evidence.length > 0 ? `\nWeb evidence:\n${JSON.stringify(evidence)}` : "";
      const userPrompt = `Identify the wine named "${wineName}" and fill this JSON schema exactly:${evidenceBlock}\nSchema:\n${JSON_SCHEMA_STR}`;

      const raw = await createJsonCompletion(
        openai,
        MODEL,
        [
          { role: "system", content: SYSTEM_PROMPT_VISION },
          { role: "user", content: userPrompt },
        ],
        STAGE1_REASONING_EFFORT
      );

      const parsed = parseModelJson(raw);
      if (!parsed) {
        const preview = raw.replace(/\s+/g, " ").trim().slice(0, 160);
        return NextResponse.json(
          { error: `Model returned non-JSON in stage 1${preview ? `: ${preview}` : ""}`, raw },
          { status: 502 }
        );
      }

      if (
        evidence.length > 0 &&
        (!Array.isArray(parsed.sources) || parsed.sources.length === 0)
      ) {
        parsed.sources = evidence.slice(0, 5).map((e) => ({ title: e.title, url: e.url }));
      }

      await cacheAnalysisResult(normalizedName ? [`name:${normalizedName}`] : [], parsed);
      if (wantsStream) {
        return new Response(`${JSON.stringify({ type: "final", data: parsed })}\n`, {
          headers: {
            "Content-Type": "application/x-ndjson",
            "Cache-Control": "no-store",
            "X-Cache": "MISS",
          },
        });
      }
      return NextResponse.json({ ok: true, data: parsed }, { headers: { "X-Cache": "MISS" } });
    }

    // Image path: run Vision stage 1, stream partial result immediately when supported,
    // then run the parallel price search loop + compact patch-only grounding.
    const base64 = imageBuffer!.toString("base64");
    const mimeType = uploadedFile.type || "image/jpeg";
    const userPrompt1 = `Identify the wine from this label image and fill this JSON schema exactly:\n${JSON_SCHEMA_STR}`;

    const runVisionStage = async (): Promise<Record<string, unknown>> => {
      const raw1 = await createJsonCompletion(
        openai,
        MODEL,
        [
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
        STAGE1_REASONING_EFFORT
      );

      const parsed = parseModelJson(raw1);
      if (!parsed) {
        const preview = raw1.replace(/\s+/g, " ").trim().slice(0, 160);
        throw new Error(`Model returned non-JSON in stage 1${preview ? `: ${preview}` : ""}`);
      }
      return parsed;
    };

    if (wantsStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const send = (obj: unknown) =>
            controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          try {
            const parsed1 = await runVisionStage();
            const terms = buildTermsFromLabel(parsed1);
            const canonicalKey = buildCanonicalWineKey(parsed1);
            const canonicalHit = canonicalKey ? await getCachedEntry([canonicalKey]) : null;

            if (canonicalHit && (hasEstimatedPrice(canonicalHit.data) || !tavilyKey)) {
              const merged = mergeCachedPricing(parsed1, canonicalHit.data);
              send({ type: "final", data: merged });
              const ttl = hasEstimatedPrice(merged)
                ? DEFAULT_CACHE_TTL_SECONDS
                : UNPRICED_CACHE_TTL_SECONDS;
              await setCachedEntry([imgKey], merged, ttl);
              return;
            }

            if (!tavilyKey || !terms.exact) {
              send({ type: "final", data: parsed1 });
              await cacheAnalysisResult([imgKey], parsed1);
              return;
            }

            // Deliver stage 1 immediately so the UI renders tasting notes without waiting for search.
            send({ type: "partial", data: parsed1 });

            const evidence = await fetchPriceEvidenceLoop(terms.exact, terms.broad, tavilyKey);
            const finalData =
              evidence.length > 0 ? await groundWithPatch(openai, parsed1, evidence) : parsed1;

            send({ type: "final", data: finalData });
            await cacheAnalysisResult([imgKey], finalData);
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
          "X-Cache": "MISS",
        },
      });
    }

    const parsed1 = await runVisionStage();
    const terms = buildTermsFromLabel(parsed1);
    const canonicalKey = buildCanonicalWineKey(parsed1);
    const canonicalHit = canonicalKey ? await getCachedEntry([canonicalKey]) : null;

    if (canonicalHit && (hasEstimatedPrice(canonicalHit.data) || !tavilyKey)) {
      const merged = mergeCachedPricing(parsed1, canonicalHit.data);
      const ttl = hasEstimatedPrice(merged)
        ? DEFAULT_CACHE_TTL_SECONDS
        : UNPRICED_CACHE_TTL_SECONDS;
      await setCachedEntry([imgKey], merged, ttl);
      return NextResponse.json(
        { ok: true, data: merged },
        { headers: { "X-Cache": `HIT-${canonicalHit.source.toUpperCase()}-PRICE` } }
      );
    }

    const evidence =
      tavilyKey && terms.exact
        ? await fetchPriceEvidenceLoop(terms.exact, terms.broad, tavilyKey)
        : [];
    const finalData =
      evidence.length > 0 ? await groundWithPatch(openai, parsed1, evidence) : parsed1;

    await cacheAnalysisResult([imgKey], finalData);
    return NextResponse.json({ ok: true, data: finalData }, { headers: { "X-Cache": "MISS" } });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

function parseModelJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function buildTermsFromLabel(label: Record<string, unknown>): { exact: string; broad: string } {
  const recognized = (label.recognizedLabel ?? {}) as Record<string, unknown>;
  const producer = String(recognized.producer || "").trim();
  const wine = String(recognized.wine || "").trim();
  const appellation = String(recognized.appellation || "").trim();
  const region = String(recognized.region || "").trim();
  const vintage = recognized.vintage != null ? String(recognized.vintage).trim() : "";

  const nameParts: string[] = [];
  if (producer && (!wine || !wine.toLowerCase().includes(producer.toLowerCase()))) {
    nameParts.push(producer);
  }
  if (wine) {
    nameParts.push(wine);
  }
  if (nameParts.length === 0) {
    if (appellation) nameParts.push(appellation);
    if (region) nameParts.push(region);
  } else if (
    appellation &&
    !nameParts.join(" ").toLowerCase().includes(appellation.toLowerCase())
  ) {
    nameParts.push(appellation);
  }

  const broad = nameParts.join(" ").trim();
  const exact = [broad, vintage].filter(Boolean).join(" ").trim();
  return { exact, broad };
}
