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
const MIGRATED_STORAGE_KEY = "wine-vision-neon-migrated-v1";
const MAX_LOCAL_MIRROR_ITEMS = 50;
const MAX_CABINET_ITEMS = 200;

type SyncStatus = "syncing" | "synced" | "local" | "offline";

const TO_GBP_RATES: Record<string, number> = {
  GBP: 1,
  "£": 1,
  "UK£": 1,
  EUR: 0.85,
  "€": 0.85,
  USD: 0.78,
  "$": 0.78,
  "US$": 0.78,
  AUD: 0.5,
  "A$": 0.5,
  CAD: 0.56,
  "C$": 0.56,
  CHF: 0.89,
  NZD: 0.46,
  "NZ$": 0.46,
  ZAR: 0.043,
  JPY: 0.0052,
  "¥": 0.0052,
};

function getAverageGbpPrice(price?: PriceEstimate): number | null {
  const low = typeof price?.low === "number" && Number.isFinite(price.low) ? price.low : null;
  const high = typeof price?.high === "number" && Number.isFinite(price.high) ? price.high : null;
  if (low == null && high == null) return null;
  const avg = low != null && high != null ? (low + high) / 2 : (low ?? high ?? 0);
  const rawCurrency = (price?.currency || "GBP").trim().toUpperCase();
  const rate = TO_GBP_RATES[rawCurrency] ?? 1;
  return Math.round(avg * rate);
}

function formatPrice(price?: PriceEstimate): string {
  const gbp = getAverageGbpPrice(price);
  return gbp == null ? "Not available" : `£${gbp}`;
}

function formatDrinkWindow(dw?: DrinkWindow): string {
  if (!dw) return "—";
  const range =
    dw.from && dw.to
      ? `${dw.from}–${dw.to}`
      : dw.from || dw.to || (dw.peakFrom && dw.peakTo ? `${dw.peakFrom}–${dw.peakTo}` : "");
  if (range) return range;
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

async function fetchWinesFromServer(): Promise<
  { ok: true; persisted: boolean; wines: WineRecord[] } | { ok: false }
> {
  try {
    const res = await fetch("/api/wines", { cache: "no-store" });
    if (!res.ok) return { ok: false };
    const payload = (await res.json()) as {
      ok?: boolean;
      persisted?: boolean;
      wines?: WineRecord[];
    };
    if (!payload?.ok) return { ok: false };
    return {
      ok: true,
      persisted: Boolean(payload.persisted),
      wines: Array.isArray(payload.wines) ? payload.wines : [],
    };
  } catch {
    return { ok: false };
  }
}

function buildWineRecord(
  recordId: string,
  data: ApiResult,
  thumbnail: string,
  existingDate?: string
): WineRecord {
  const label = data.recognizedLabel ?? {};
  return {
    id: recordId,
    name: label.wine || "Unidentified wine",
    producer: label.producer || "",
    date: existingDate || new Date().toISOString(),
    price: formatPrice(data.priceEstimate),
    image: thumbnail,
    result: data,
  };
}

export default function Page() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [result, setResult] = useState<ApiResult | null>(null);
  const [refining, setRefining] = useState(false);
  const [history, setHistory] = useState<WineRecord[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("syncing");
  const [sort, setSort] = useState<keyof WineRecord>("date");
  const [ascending, setAscending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wineName, setWineName] = useState("");
  const busyRef = useRef(false);
  const lastSyncRef = useRef(0);

  useEffect(() => {
    busyRef.current = loading || refining;
  }, [loading, refining]);

  useEffect(() => {
    let cancelled = false;

    async function loadCabinet() {
      let localItems: WineRecord[] = [];
      try {
        const saved = window.localStorage.getItem(HISTORY_STORAGE_KEY);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            localItems = parsed;
            if (!cancelled) setHistory(localItems);
          }
        }
      } catch {
        // Ignore storage read errors
      } finally {
        if (!cancelled) setHistoryLoaded(true);
      }

      const remote = await fetchWinesFromServer();
      if (cancelled) return;

      if (!remote.ok) {
        setSyncStatus("offline");
        return;
      }

      if (!remote.persisted) {
        setSyncStatus("local");
        return;
      }

      const remoteWines = remote.wines;
      let alreadyMigrated = false;
      try {
        alreadyMigrated = window.localStorage.getItem(MIGRATED_STORAGE_KEY) === "1";
      } catch {
        alreadyMigrated = false;
      }

      if (!alreadyMigrated) {
        const remoteIds = new Set(remoteWines.map((item) => item.id));
        const toUpload = localItems.filter((item) => !remoteIds.has(item.id));
        let migrationOk = toUpload.length === 0;

        if (toUpload.length > 0) {
          try {
            const saveRes = await fetch("/api/wines", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ wines: toUpload }),
            });
            migrationOk = saveRes.ok;
          } catch {
            migrationOk = false;
          }
        }

        if (migrationOk) {
          try {
            window.localStorage.setItem(MIGRATED_STORAGE_KEY, "1");
          } catch {
            // Ignore storage write errors
          }
        }

        const seen = new Set<string>();
        const merged = [...remoteWines, ...toUpload]
          .filter((item) => {
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
          })
          .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
          .slice(0, MAX_CABINET_ITEMS);

        if (!cancelled) setHistory(merged);
      } else if (!cancelled) {
        setHistory(remoteWines);
      }

      if (!cancelled) {
        lastSyncRef.current = Date.now();
        setSyncStatus("synced");
      }
    }

    void loadCabinet();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    function handleResume() {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (busyRef.current || Date.now() - lastSyncRef.current < 5000) return;

      void (async () => {
        const remote = await fetchWinesFromServer();
        if (!remote.ok || !remote.persisted || busyRef.current) return;
        setHistory(remote.wines);
        lastSyncRef.current = Date.now();
        setSyncStatus("synced");
      })();
    }

    window.addEventListener("focus", handleResume);
    document.addEventListener("visibilitychange", handleResume);
    return () => {
      window.removeEventListener("focus", handleResume);
      document.removeEventListener("visibilitychange", handleResume);
    };
  }, []);

  useEffect(() => {
    if (!historyLoaded) return;
    try {
      window.localStorage.setItem(
        HISTORY_STORAGE_KEY,
        JSON.stringify(history.slice(0, MAX_LOCAL_MIRROR_ITEMS))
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

  function upsertHistoryRecord(record: WineRecord) {
    setHistory((items) => {
      const exists = items.some((item) => item.id === record.id);
      if (exists) {
        return items.map((item) =>
          item.id === record.id ? { ...record, date: item.date } : item
        );
      }
      return [record, ...items].slice(0, MAX_CABINET_ITEMS);
    });
  }

  async function persistWine(record: WineRecord): Promise<void> {
    try {
      const res = await fetch("/api/wines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wine: record }),
      });
      if (!res.ok) return;
      const payload = (await res.json()) as { persisted?: boolean };
      if (payload?.persisted) {
        lastSyncRef.current = Date.now();
        setSyncStatus("synced");
      }
    } catch {
      // Keep local mirror if transient save fails
    }
  }

  async function refreshCabinet() {
    setSyncStatus("syncing");
    const remote = await fetchWinesFromServer();
    if (!remote.ok) {
      setSyncStatus("offline");
      return;
    }
    if (!remote.persisted) {
      setSyncStatus("local");
      return;
    }
    setHistory(remote.wines);
    lastSyncRef.current = Date.now();
    setSyncStatus("synced");
  }

  async function removeWine(wineId: string) {
    const previous = history;
    setHistory((items) => items.filter((item) => item.id !== wineId));
    try {
      const res = await fetch(`/api/wines?id=${encodeURIComponent(wineId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setHistory(previous);
        setError("Couldn't remove wine from your synced cabinet.");
        return;
      }
      const payload = (await res.json()) as { persisted?: boolean };
      if (payload?.persisted) {
        lastSyncRef.current = Date.now();
        setSyncStatus("synced");
      }
    } catch {
      setHistory(previous);
      setError("Couldn't reach the server to remove that wine.");
    }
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

    let latestRecord: WineRecord | null = null;
    let finalSaved = false;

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
            const record = buildWineRecord(recordId, chunk.data, thumbnail);
            latestRecord = record;
            setResult(chunk.data);
            setRefining(true);
            setLoading(false);
            upsertHistoryRecord(record);
          } else if (chunk.type === "final") {
            const record = buildWineRecord(recordId, chunk.data, thumbnail, latestRecord?.date);
            latestRecord = record;
            finalSaved = true;
            setResult(chunk.data);
            setRefining(false);
            setLoading(false);
            upsertHistoryRecord(record);
            void persistWine(record);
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

        if (latestRecord && !finalSaved) {
          finalSaved = true;
          void persistWine(latestRecord);
        }
      } else {
        const text = await response.text();
        const payload = text ? JSON.parse(text) : null;
        const data = payload?.data as ApiResult;
        const record = buildWineRecord(recordId, data, thumbnail);
        latestRecord = record;
        finalSaved = true;
        setResult(data);
        upsertHistoryRecord(record);
        void persistWine(record);
      }
    } catch (caught) {
      if (latestRecord && !finalSaved) {
        void persistWine(latestRecord);
      }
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
    if (sort === "price") {
      const leftPrice = getAverageGbpPrice(a.result?.priceEstimate) ?? -1;
      const rightPrice = getAverageGbpPrice(b.result?.priceEstimate) ?? -1;
      return (leftPrice > rightPrice ? 1 : leftPrice < rightPrice ? -1 : 0) * (ascending ? 1 : -1);
    }
    const left = String(a[sort]);
    const right = String(b[sort]);
    return (left > right ? 1 : left < right ? -1 : 0) * (ascending ? 1 : -1);
  });

  return (
    <main className="min-h-screen bg-[#f7f5f0] text-[#27251f]">
      <div className="mx-auto max-w-6xl px-5 py-8 sm:px-8 lg:py-12">
        <header className="mb-10 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-end sm:gap-6">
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
          <div className="inline-flex items-center gap-2.5 rounded-full border border-[#ddd7cc] bg-white px-4 py-2 text-xs text-[#716d64]">
            <span>
              {history.length} {history.length === 1 ? "bottle" : "bottles"} logged
            </span>
            <span className="h-3 w-px bg-[#e4ded4]" />
            <span className="inline-flex items-center gap-1.5">
              <span
                className={`size-2 rounded-full ${
                  syncStatus === "synced"
                    ? "bg-emerald-600"
                    : syncStatus === "syncing"
                      ? "bg-amber-500"
                      : syncStatus === "offline"
                        ? "bg-rose-500"
                        : "bg-[#b0a89c]"
                }`}
              />
              <span>
                {syncStatus === "synced"
                  ? "Synced"
                  : syncStatus === "syncing"
                    ? "Syncing…"
                    : syncStatus === "offline"
                      ? "Offline"
                      : "Local only"}
              </span>
            </span>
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
          <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.24em] text-[#9b5b3d]">
                The collection
              </p>
              <h2 className="mt-2 font-serif text-3xl">Searched Wines</h2>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-xs text-[#898277]">
                Select a column to sort · Click a row to view
              </span>
              {syncStatus !== "local" && (
                <button
                  type="button"
                  onClick={() => void refreshCabinet()}
                  className="rounded-full border border-[#ded8cd] bg-white px-3 py-1 text-xs font-medium text-[#716d64] transition hover:border-[#9b5b3d] hover:text-[#9b5b3d]"
                >
                  Refresh
                </button>
              )}
            </div>
          </div>

          <div className="overflow-hidden rounded-3xl border border-[#ded8cd] bg-white">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[660px] text-left text-sm">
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
                    <th className="w-16 px-4 py-4 text-right font-medium" aria-label="Actions" />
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
                        <td className="px-5 py-3 font-medium">
                          {wine.result?.priceEstimate
                            ? formatPrice(wine.result.priceEstimate)
                            : wine.price}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            aria-label={`Remove ${wine.name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              void removeWine(wine.id);
                            }}
                            className="inline-flex size-8 items-center justify-center rounded-full text-base text-[#9b958b] transition hover:bg-[#f3e5dc] hover:text-[#9b5b3d]"
                          >
                            ×
                          </button>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={5} className="px-6 py-14 text-center text-sm text-[#898277]">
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

  const regionDisplay =
    [label.appellation, label.region, label.country].filter(Boolean).slice(0, 2).join(", ") || "—";

  const subtitle = [
    regionDisplay !== "—" ? regionDisplay : "",
    label.vintage ? String(label.vintage) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const isLowPriceConfidence =
    getAverageGbpPrice(price) != null && price.confidence?.trim().toLowerCase() === "low";

  const pills: Array<{ label: string; value: string; subtext?: string }> = [
    {
      label: "Price",
      value: formatPrice(price),
      subtext: isLowPriceConfidence ? "Low conf" : undefined,
    },
    { label: "Drink window", value: formatDrinkWindow(dw) },
    { label: "Grape", value: grapes || "—" },
    { label: "Alcohol", value: data.abv != null ? `${data.abv}% ABV` : "—" },
  ];

  const fields: Array<[string, string | undefined]> = [
    ["Colour", wset.colour],
    ["Nose intensity", wset.noseIntensity],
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
          {subtitle && <p className="mt-1 text-sm text-[#716d64]">{subtitle}</p>}
        </div>
        <span className="shrink-0 rounded-full bg-[#f3e5dc] px-3 py-1 text-xs text-[#9b5b3d]">
          {refining ? "Refining price…" : "Analyzed"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {pills.map((pill) => (
          <div key={pill.label} className="rounded-2xl bg-[#f7f5f0] p-3">
            <p className="text-[10px] uppercase tracking-wider text-[#9b958b]">{pill.label}</p>
            <p className="mt-2 text-sm font-medium">{pill.value}</p>
            {pill.subtext && <p className="mt-0.5 text-[11px] text-[#9b5b3d]">{pill.subtext}</p>}
          </div>
        ))}
      </div>

      {dw?.decant && (
        <div className="mt-4 text-xs leading-5 text-[#716d64]">
          <p>
            <span className="font-semibold text-[#27251f]">Decant:</span> {dw.decant}
          </p>
        </div>
      )}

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
