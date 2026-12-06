"use client";

import { FormEvent, useEffect, useRef, useState } from "react";

type PriceEstimate = {
  currency?: string;
  low?: number | null;
  high?: number | null;
  confidence?: string;
  note?: string;
};

type RecognizedLabel = {
  producer?: string;
  wine?: string;
  appellation?: string;
  region?: string;
  country?: string;
  vintage?: string | number | null;
};

type DrinkWindow = {
  drinkNow?: boolean;
  from?: string;
  to?: string;
  peakFrom?: string;
  peakTo?: string;
  decant?: string;
};

type AromasAndFlavours = {
  primary?: string[];
  secondary?: string[];
  tertiary?: string[];
};

type SourceLink = {
  title: string;
  url: string;
};

type ApiResult = {
  recognizedLabel?: RecognizedLabel;
  priceEstimate?: PriceEstimate;
  abv?: number | null;
  tastingNotes?: {
    nose?: string[];
    palate?: string[];
    finish?: string;
    wsetLevel2?: Record<string, string>;
  };
  grapes?: Array<string | { variety: string; percent: number | null }>;
  drinkWindow?: DrinkWindow;
  aromasAndFlavours?: AromasAndFlavours;
  sources?: SourceLink[];
  caveats?: string[];
};

type WineRecord = {
  id: string;
  name: string;
  producer: string;
  date: string;
  price: string;
  image: string;
  result: ApiResult;
};

type StreamChunk =
  | { type: "partial"; data: ApiResult }
  | { type: "final"; data: ApiResult }
  | { type: "error"; error: string };

const HISTORY_STORAGE_KEY = "wine-vision-history-v1";
const MAX_HISTORY_ITEMS = 50;

const CURRENCY_SYMBOLS: Record<string, string> = {
  GBP: "£",
  EUR: "€",
  USD: "$",
  AUD: "A$",
  CAD: "C$",
  CHF: "CHF ",
};

function formatPrice(price?: PriceEstimate): string {
  if (!price || (price.low == null && price.high == null)) return "Not available";
  const rawCurrency = (price.currency || "GBP").trim().toUpperCase();
  const symbol = CURRENCY_SYMBOLS[rawCurrency] ?? (rawCurrency.length === 1 ? rawCurrency : `${rawCurrency} `);
  if (price.low != null && price.high != null) {
    return price.low === price.high ? `${symbol}${price.low}` : `${symbol}${price.low}–${price.high}`;
  }
  const value = price.low ?? price.high;
  return `${symbol}${value}`;
}

function formatDrinkWindow(dw?: DrinkWindow): string {
  if (!dw) return "—";
  const range = dw.from && dw.to ? `${dw.from}–${dw.to}` : dw.from || dw.to || "";
  if (range) return range;
  if (dw.peakFrom && dw.peakTo) return `Peak ${dw.peakFrom}–${dw.peakTo}`;
  if (dw.drinkNow) return "Drink now";
  return "—";
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export default function Page() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [result, setResult] = useState<ApiResult | null>(null);
  const [refining, setRefining] = useState(false);
  const [history, setHistory] = useState<WineRecord[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [sort, setSort] = useState<keyof WineRecord>("date");
  const [ascending, setAscending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wineName, setWineName] = useState("");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(HISTORY_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) setHistory(parsed);
      }
    } catch {
      // Ignore storage read errors
    } finally {
      setHistoryLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!historyLoaded) return;
    try {
      window.localStorage.setItem(
        HISTORY_STORAGE_KEY,
        JSON.stringify(history.slice(0, MAX_HISTORY_ITEMS))
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [history, historyLoaded]);

  useEffect(() => {
    return () => {
      if (preview?.startsWith("blob:")) URL.revokeObjectURL(preview);
    };
  }, [preview]);

  function clearSelectedFile() {
    setPreview(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  function onPickFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setWineName("");
    setPreview(URL.createObjectURL(file));
    setResult(null);
    setError(null);
  }

  function takeAnotherPhoto() {
    clearSelectedFile();
    setResult(null);
    setError(null);
    fileRef.current?.click();
  }

  function upsertHistoryRecord(recordId: string, data: ApiResult, thumbnail: string) {
    const label = data.recognizedLabel ?? {};
    const record: WineRecord = {
      id: recordId,
      name: label.wine || "Unidentified wine",
      producer: label.producer || "",
      date: new Date().toISOString(),
      price: formatPrice(data.priceEstimate),
      image: thumbnail,
      result: data,
    };

    setHistory((items) => {
      const exists = items.some((item) => item.id === recordId);
      if (exists) {
        return items.map((item) => (item.id === recordId ? { ...record, date: item.date } : item));
      }
      return [record, ...items].slice(0, MAX_HISTORY_ITEMS);
    });
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const file = fileRef.current?.files?.[0];
    const trimmedName = wineName.trim();
    if (!file && !trimmedName) {
      setError("Choose a label photo or enter a wine name.");
      return;
    }

    setLoading(true);
    setRefining(false);
    setError(null);
    setResult(null);

    try {
      const form = new FormData();
      let thumbnail = "";

      if (file) {
        const { uploadFile, thumbnailDataUrl } = await prepareLabelImage(file, 1024, 160);
        form.append("image", uploadFile, uploadFile.name || "label.jpg");
        thumbnail = thumbnailDataUrl;
      } else {
        form.append("wineName", trimmedName);
      }

      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: { Accept: "application/x-ndjson" },
        body: form,
      });

      const contentType = response.headers.get("content-type") || "";

      if (!response.ok) {
        const text = await response.text();
        let message = text || `HTTP ${response.status}`;
        try {
          const payload = text ? JSON.parse(text) : null;
          if (payload?.error) message = payload.error;
        } catch {
          // Use raw text
        }
        throw new Error(message);
      }

      const recordId = crypto.randomUUID();

      if (contentType.includes("application/x-ndjson") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const handleLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const chunk = JSON.parse(trimmed) as StreamChunk;
          if (chunk.type === "error") {
            throw new Error(chunk.error || "Analysis failed.");
          }
          if (chunk.type === "partial") {
            setResult(chunk.data);
            setRefining(true);
            setLoading(false);
            upsertHistoryRecord(recordId, chunk.data, thumbnail);
          } else if (chunk.type === "final") {
            setResult(chunk.data);
            setRefining(false);
            setLoading(false);
            upsertHistoryRecord(recordId, chunk.data, thumbnail);
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) handleLine(line);
        }
        if (buffer.trim()) handleLine(buffer);
      } else {
        const text = await response.text();
        const payload = text ? JSON.parse(text) : null;
        const data = payload?.data as ApiResult;
        setResult(data);
        upsertHistoryRecord(recordId, data, thumbnail);
      }
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Something went wrong while analyzing the wine."
      );
    } finally {
      setLoading(false);
      setRefining(false);
    }
  }

  function changeSort(column: keyof WineRecord) {
    if (sort === column) {
      setAscending((value) => !value);
    } else {
      setSort(column);
      setAscending(true);
    }
  }

  const sortedHistory = [...history].sort((a, b) => {
    const left = String(a[sort]);
    const right = String(b[sort]);
    return (left > right ? 1 : left < right ? -1 : 0) * (ascending ? 1 : -1);
  });

  return (
    <main className="min-h-screen bg-[#f7f5f0] text-[#27251f]">
      <div className="mx-auto max-w-6xl px-5 py-8 sm:px-8 lg:py-12">
        <header className="mb-10 flex items-end justify-between gap-6">
          <div>
            <p className="mb-3 text-xs font-semibold uppercase tracking-[0.28em] text-[#9b5b3d]">
              Cellar notes
            </p>
            <h1 className="font-serif text-4xl tracking-tight sm:text-6xl">Your wine cabinet</h1>
            <p className="mt-4 max-w-xl text-sm leading-6 text-[#716d64]">
              Type a wine name or photograph a label to capture its story, tasting profile and
              indicative retail value.
            </p>
          </div>
          <div className="hidden rounded-full border border-[#ddd7cc] bg-white px-4 py-2 text-xs text-[#716d64] sm:block">
            {history.length} {history.length === 1 ? "bottle" : "bottles"} logged
          </div>
        </header>

        <section className="grid gap-8 lg:grid-cols-[minmax(280px,360px)_1fr]">
          <div className="rounded-3xl border border-[#ded8cd] bg-[#292721] p-5 text-[#f8f4ed] shadow-[0_20px_50px_rgba(55,45,32,.12)]">
            <div className="mb-8 flex items-center justify-between">
              <span className="text-sm font-medium">Add a bottle</span>
              <span className="rounded-full bg-[#9b5b3d] px-3 py-1 text-[10px] uppercase tracking-wider">
                WSET 2
              </span>
            </div>

            <form onSubmit={onSubmit} className="flex flex-col gap-4">
              <label
                className="text-xs font-medium uppercase tracking-wider text-[#aaa296]"
                htmlFor="wine-name"
              >
                Or type a wine name
              </label>
              <input
                id="wine-name"
                value={wineName}
                onChange={(event) => {
                  const next = event.target.value;
                  setWineName(next);
                  if (next.trim() && preview) clearSelectedFile();
                  setError(null);
                }}
                placeholder="e.g. Château Margaux 2015"
                className="rounded-2xl border border-[#746b5d] bg-[#35312a] px-4 py-3 text-sm text-[#f8f4ed] outline-none placeholder:text-[#898277] focus:border-[#d7a383]"
              />

              <div className="flex items-center gap-3 text-[10px] uppercase tracking-wider text-[#898277]">
                <span className="h-px flex-1 bg-[#746b5d]" />
                <span>or upload</span>
                <span className="h-px flex-1 bg-[#746b5d]" />
              </div>

              <label className="group relative flex min-h-64 cursor-pointer flex-col items-center justify-center overflow-hidden rounded-2xl border border-dashed border-[#746b5d] bg-[#35312a] text-center transition hover:border-[#d7a383]">
                {preview ? (
                  <img
                    src={preview}
                    alt="Selected wine label"
                    className="absolute inset-0 size-full object-cover opacity-75"
                  />
                ) : (
                  <>
                    <span className="mb-4 text-4xl text-[#d7a383]">+</span>
                    <span className="text-sm">Choose a label photo</span>
                    <span className="mt-2 text-xs text-[#aaa296]">Camera or image upload</span>
                  </>
                )}
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={onPickFile}
                  className="sr-only"
                />
              </label>

              <button
                disabled={loading || refining}
                className="rounded-full bg-[#d7a383] px-5 py-3 text-sm font-semibold text-[#292721] transition hover:bg-[#e5b99d] disabled:opacity-50"
              >
                {loading
                  ? "Finding wine details…"
                  : refining
                    ? "Refining price & drink window…"
                    : "Find wine details"}
              </button>
            </form>

            {preview && (
              <button
                type="button"
                onClick={takeAnotherPhoto}
                className="mt-3 w-full rounded-full border border-[#746b5d] px-5 py-3 text-sm font-semibold text-[#f8f4ed] transition hover:border-[#d7a383] hover:text-[#d7a383]"
              >
                Take another photo
              </button>
            )}

            {error && (
              <p className="mt-4 rounded-xl bg-[#57352d] p-3 text-xs leading-5 text-[#f6d7ca]">
                {error}
              </p>
            )}
          </div>

          <div className="min-w-0">
            {result ? (
              <ResultCard data={result} refining={refining} />
            ) : (
              <div className="flex h-full min-h-64 items-center justify-center rounded-3xl border border-dashed border-[#d8d1c5] p-8 text-center text-sm text-[#898277]">
                Your latest tasting profile will appear here after an analysis.
              </div>
            )}
          </div>
        </section>

        <section className="mt-16">
          <div className="mb-5 flex items-end justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.24em] text-[#9b5b3d]">
                The collection
              </p>
              <h2 className="mt-2 font-serif text-3xl">Searched Wines</h2>
            </div>
            <span className="text-xs text-[#898277]">Select a column to sort · Click a row to view</span>
          </div>

          <div className="overflow-hidden rounded-3xl border border-[#ded8cd] bg-white">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-left text-sm">
                <thead className="border-b border-[#eee9e1] bg-[#fcfbf8] text-xs uppercase tracking-wider text-[#898277]">
                  <tr>
                    {(
                      [
                        ["image", "Photo"],
                        ["name", "Wine"],
                        ["date", "Date logged"],
                        ["price", "Price"],
                      ] as Array<[keyof WineRecord, string]>
                    ).map(([key, label]) => (
                      <th key={key} className="px-5 py-4 font-medium">
                        <button
                          type="button"
                          onClick={() => changeSort(key)}
                          className="inline-flex items-center gap-2 hover:text-[#9b5b3d]"
                        >
                          {label}
                          <span>{sort === key ? (ascending ? "↑" : "↓") : "↕"}</span>
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sortedHistory.length ? (
                    sortedHistory.map((wine) => (
                      <tr
                        key={wine.id}
                        onClick={() => {
                          setResult(wine.result);
                          setRefining(false);
                        }}
                        className="cursor-pointer border-b border-[#f0ece5] transition hover:bg-[#faf8f4] last:border-0"
                      >
                        <td className="px-5 py-3">
                          <div className="size-12 overflow-hidden rounded-xl bg-[#eee9e1]">
                            {wine.image && (
                              <img src={wine.image} alt="" className="size-full object-cover" />
                            )}
                          </div>
                        </td>
                        <td className="px-5 py-3">
                          <div className="font-medium">{wine.name}</div>
                          {wine.producer && wine.producer !== wine.name && (
                            <div className="text-xs text-[#898277]">{wine.producer}</div>
                          )}
                        </td>
                        <td className="px-5 py-3 text-[#716d64]">
                          {new Date(wine.date).toLocaleDateString(undefined, {
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </td>
                        <td className="px-5 py-3 font-medium">{wine.price}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={4} className="px-6 py-14 text-center text-sm text-[#898277]">
                        No wines yet. Your analyzed labels will be saved here.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <footer className="mt-8 text-xs text-[#9b958b]">
          Indicative prices only. Verify with a retailer before purchasing.
        </footer>
      </div>
    </main>
  );
}

function ResultCard({ data, refining }: { data: ApiResult; refining?: boolean }) {
  const label = data.recognizedLabel ?? {};
  const price = data.priceEstimate ?? {};
  const notes = data.tastingNotes ?? {};
  const wset = notes.wsetLevel2 ?? {};
  const dw = data.drinkWindow;
  const aromas = data.aromasAndFlavours;
  const sources = (data.sources ?? []).filter((s) => s?.url && isSafeHttpUrl(s.url));

  const grapes = data.grapes
    ?.map((grape) =>
      typeof grape === "string"
        ? grape
        : grape.percent != null
          ? `${grape.variety} (${grape.percent}%)`
          : grape.variety
    )
    .filter(Boolean)
    .join(" · ");

  const compactNote = (value?: string | string[]) =>
    Array.isArray(value) ? value.slice(0, 3).join(" · ") : value;

  const regionDisplay =
    [label.appellation, label.region, label.country].filter(Boolean).slice(0, 2).join(", ") || "—";

  const fields: Array<[string, string | undefined]> = [
    ["Colour", wset.colour],
    ["Nose intensity", wset.noseIntensity],
    ["Nose", compactNote(notes.nose)],
    ["Palate", compactNote(notes.palate)],
    ["Sweetness", wset.sweetness],
    ["Acidity", wset.acidity],
    ["Tannin", wset.tannin],
    ["Body", wset.body],
    ["Alcohol", data.abv != null ? `${data.abv}% ABV` : wset.alcohol],
    ["Finish", notes.finish || wset.finishLength],
  ];

  const aromaGroups: Array<[string, string[] | undefined]> = [
    ["Primary", aromas?.primary],
    ["Secondary", aromas?.secondary],
    ["Tertiary", aromas?.tertiary],
  ].filter(([, items]) => Array.isArray(items) && items.length > 0) as Array<[string, string[]]>;

  return (
    <article className="rounded-3xl border border-[#ded8cd] bg-white p-6 shadow-sm">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <p className="text-xs uppercase tracking-wider text-[#9b5b3d]">
            {label.producer || "Latest reading"}
          </p>
          <h2 className="mt-2 font-serif text-3xl">{label.wine || "Unidentified wine"}</h2>
          <p className="mt-1 text-sm text-[#716d64]">
            {grapes || "Grape not identified"}
            {label.vintage ? ` · ${label.vintage}` : ""}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-[#f3e5dc] px-3 py-1 text-xs text-[#9b5b3d]">
          {refining ? "Refining price…" : "Analyzed"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Region", regionDisplay],
          ["Alcohol", data.abv != null ? `${data.abv}% ABV` : "—"],
          ["Price", formatPrice(price)],
          ["Drink window", formatDrinkWindow(dw)],
        ].map(([key, value]) => (
          <div key={key} className="rounded-2xl bg-[#f7f5f0] p-3">
            <p className="text-[10px] uppercase tracking-wider text-[#9b958b]">{key}</p>
            <p className="mt-2 text-sm font-medium">{value}</p>
          </div>
        ))}
      </div>

      {(dw?.decant || dw?.peakFrom || price.note) && (
        <div className="mt-4 space-y-1 text-xs leading-5 text-[#716d64]">
          {dw?.peakFrom && dw?.peakTo && (
            <p>
              <span className="font-semibold text-[#27251f]">Peak:</span> {dw.peakFrom}–{dw.peakTo}
            </p>
          )}
          {dw?.decant && (
            <p>
              <span className="font-semibold text-[#27251f]">Decant:</span> {dw.decant}
            </p>
          )}
          {price.note && <p className="text-[#898277]">{price.note}</p>}
        </div>
      )}

      <div className="mt-6 border-t border-[#eee9e1] pt-5">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#9b5b3d]">
          WSET 2 tasting notes
        </p>
        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-4 text-sm leading-6 text-[#716d64]">
          {fields.map(([key, value]) => (
            <div key={key}>
              <p className="text-xs font-semibold uppercase tracking-wider text-[#9b958b]">{key}</p>
              <p className="mt-1">{value || "—"}</p>
            </div>
          ))}
        </div>
      </div>

      {aromaGroups.length > 0 && (
        <div className="mt-6 border-t border-[#eee9e1] pt-5">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#9b5b3d]">
            Aromas &amp; flavours
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            {aromaGroups.map(([group, items]) => (
              <div key={group}>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-[#9b958b]">
                  {group}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {items?.map((item) => (
                    <span
                      key={item}
                      className="rounded-full bg-[#f3e5dc] px-2.5 py-1 text-xs text-[#7f4934]"
                    >
                      {item}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {sources.length > 0 && (
        <div className="mt-6 border-t border-[#eee9e1] pt-5">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#9b5b3d]">
            Sources
          </p>
          <ul className="mt-3 flex flex-wrap gap-2">
            {sources.map((source) => (
              <li key={source.url}>
                <a
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block rounded-full border border-[#ded8cd] px-3 py-1 text-xs text-[#716d64] transition hover:border-[#9b5b3d] hover:text-[#9b5b3d]"
                >
                  {source.title || source.url}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

async function prepareLabelImage(
  file: File,
  maxWidth: number,
  thumbWidth: number
): Promise<{ uploadFile: File; thumbnailDataUrl: string }> {
  if (!/^image\/(jpe?g|png|webp)$/i.test(file.type)) {
    return { uploadFile: file, thumbnailDataUrl: "" };
  }

  const bitmap = await createImageBitmap(file);
  try {
    const thumbScale = Math.min(1, thumbWidth / bitmap.width);
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = Math.max(1, Math.round(bitmap.width * thumbScale));
    thumbCanvas.height = Math.max(1, Math.round(bitmap.height * thumbScale));
    thumbCanvas.getContext("2d")?.drawImage(bitmap, 0, 0, thumbCanvas.width, thumbCanvas.height);
    const thumbnailDataUrl = thumbCanvas.toDataURL("image/jpeg", 0.7);

    if (bitmap.width <= maxWidth && file.size <= 350_000) {
      return { uploadFile: file, thumbnailDataUrl };
    }

    const scale = Math.min(1, maxWidth / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((value) => resolve(value), "image/jpeg", 0.8)
    );

    const uploadFile = blob
      ? new File([blob], "label.jpg", { type: "image/jpeg" })
      : file;

    return { uploadFile, thumbnailDataUrl };
  } finally {
    bitmap.close();
  }
}
