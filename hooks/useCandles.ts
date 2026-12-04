"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import {
  PublicKey,
  type ConfirmedSignatureInfo,
  type Connection,
  type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import {
  mergeSamples,
  readSampleCache,
  sampleCacheKey,
  writeSampleCache,
  type Sample,
} from "@/lib/amm/candleCache";
import {
  MAN_MINT,
  TIMEFRAME_SECONDS,
  WSOL_MINT,
  type PoolState,
  type Timeframe,
} from "@/lib/amm/constants";
import { priceSolPerMan } from "@/lib/amm/math";
import { BASE_PATH } from "@/lib/paths";
import { readableError } from "@/lib/amm/tx";

export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type PoolStats = {
  price: number;
  changePct: number;
  high: number;
  low: number;
  volumeSol: number;
  hasData: boolean;
};

export type HistoryProgress = {
  /** Samples processed so far (live + backfilled). */
  loaded: number;
  /** No older history inside the chart's longest window remains. */
  complete: boolean;
};

type TokenBalances = NonNullable<
  ParsedTransactionWithMeta["meta"]
>["postTokenBalances"];

type LivePayload = { signature?: unknown; err?: unknown };
type AccountPayload = { vault?: unknown; amount?: unknown };

const MAX_CANDLES = 300;
const PAGE_LIMIT = 1000; // getSignaturesForAddress max page
const BATCH = 50; // getParsedTransactions batch (also the proxy's max)
const FETCH_CONCURRENCY = 3;
const MAX_HISTORY_PAGES = 100; // safety cap per backfill run (100k signatures)
const MAX_WINDOW_SECONDS = TIMEFRAME_SECONDS["1h"] * MAX_CANDLES;
const CACHE_WRITE_INTERVAL_MS = 500;
const PUBLISH_INTERVAL_MS = 400; // throttle chart repaints during backfill
const CATCH_UP_MS = 20_000; // fallback poll if the event stream drops
const BALANCE_POLL_MS = 30_000;
const RETRY_ATTEMPTS = 5;
const TICK_MS = 15_000;

/*
 * `useLayoutEffect` does not run during SSR, but React warns if it is called
 * on the server. Pick the safe one once per environment.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Exponential backoff, mainly for the proxy's 429 rate limit. */
async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  let last: unknown;

  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      last = error;
      if (attempt === RETRY_ATTEMPTS - 1) break;
      await sleep(400 * 2 ** attempt + Math.random() * 250);
    }
  }

  throw last;
}

function vaultAmount(
  balances: TokenBalances,
  mint: PublicKey,
  owner: PublicKey,
): bigint | null {
  const mintKey = mint.toBase58();
  const ownerKey = owner.toBase58();
  const entry = balances?.find(
    (balance) =>
      balance.mint === mintKey && (!balance.owner || balance.owner === ownerKey),
  );

  if (!entry) return null;

  try {
    return BigInt(entry.uiTokenAmount.amount);
  } catch {
    return null;
  }
}

/*
 * A candle point comes from the pool's vault balances after the transaction,
 * so it reflects on-chain state no matter who traded. Volume only counts the
 * SOL side of an actual swap; liquidity adds/removes change the balances but
 * are not trade volume.
 */
function sampleFromTransaction(
  tx: ParsedTransactionWithMeta | null,
  signature: string | undefined,
  fallbackTime: number | null | undefined,
  authority: PublicKey,
): Sample | null {
  if (!tx?.meta || tx.meta.err) return null;

  const blockTime = tx.blockTime ?? fallbackTime ?? null;
  if (!signature || blockTime === null) return null;

  const preSol = vaultAmount(tx.meta.preTokenBalances, WSOL_MINT, authority);
  const postSol = vaultAmount(tx.meta.postTokenBalances, WSOL_MINT, authority);
  const preMan = vaultAmount(tx.meta.preTokenBalances, MAN_MINT, authority);
  const postMan = vaultAmount(tx.meta.postTokenBalances, MAN_MINT, authority);

  if (postSol === null || postMan === null) return null;
  if (postSol <= 0n || postMan <= 0n) return null;

  const price = Number(postSol) / 1e9 / (Number(postMan) / 1e6);
  if (!Number.isFinite(price) || price <= 0) return null;

  const dSol = postSol - (preSol ?? postSol);
  const dMan = postMan - (preMan ?? postMan);
  const swapped = (dSol > 0n && dMan < 0n) || (dSol < 0n && dMan > 0n);

  return {
    signature,
    t: blockTime,
    slot: tx.slot,
    price,
    solVolume: swapped ? Math.abs(Number(dSol)) / 1e9 : 0,
  };
}

function usableSignatures(
  signatures: ConfirmedSignatureInfo[],
  minTime: number,
): ConfirmedSignatureInfo[] {
  return signatures.filter(
    (item) =>
      !item.err &&
      typeof item.blockTime === "number" &&
      item.blockTime >= minTime,
  );
}

/*
 * Parses the given signatures in batches, with a small concurrency cap so a
 * deep backfill finishes faster than strictly sequential requests. `onBatch`
 * fires as each batch arrives, letting the chart paint progressively.
 */
async function samplesFromSignatures(
  connection: Connection,
  signatures: ConfirmedSignatureInfo[],
  authority: PublicKey,
  onBatch: (samples: Sample[]) => void,
): Promise<void> {
  const chunks: ConfirmedSignatureInfo[][] = [];
  for (let index = 0; index < signatures.length; index += BATCH) {
    chunks.push(signatures.slice(index, index + BATCH));
  }

  let next = 0;

  const worker = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];

      let parsed: (ParsedTransactionWithMeta | null)[];
      try {
        parsed = await withRetry(() =>
          connection.getParsedTransactions(
            chunk.map((item) => item.signature),
            { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
          ),
        );
      } catch {
        // One failed batch should not abort the whole backfill.
        continue;
      }

      const batch: Sample[] = [];
      parsed.forEach((tx, position) => {
        const info = chunk[position];
        const sample = sampleFromTransaction(
          tx,
          info?.signature,
          info?.blockTime,
          authority,
        );
        if (sample) batch.push(sample);
      });

      if (batch.length > 0) onBatch(batch);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, chunks.length) }, worker),
  );
}

/** Fetches a parsed tx, tolerating the brief gap before it is queryable. */
async function fetchParsedTransaction(
  connection: Connection,
  signature: string,
): Promise<ParsedTransactionWithMeta | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tx = await withRetry(() =>
      connection.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      }),
    );
    if (tx) return tx;
    await sleep(600 * (attempt + 1));
  }
  return null;
}

function buildCandles(
  samples: Sample[],
  timeframe: Timeframe,
  livePrice: number | null,
  nowMs: number,
): Candle[] {
  const step = TIMEFRAME_SECONDS[timeframe];
  const nowBucket = Math.floor(nowMs / 1000 / step) * step;
  const cutoff = nowBucket - step * (MAX_CANDLES - 1);
  const buckets = new Map<number, Candle>();

  for (const sample of samples) {
    const bucket = Math.floor(sample.t / step) * step;
    if (bucket < cutoff) continue;

    const candle = buckets.get(bucket);
    if (!candle) {
      buckets.set(bucket, {
        time: bucket,
        open: sample.price,
        high: sample.price,
        low: sample.price,
        close: sample.price,
        volume: sample.solVolume,
      });
    } else {
      candle.high = Math.max(candle.high, sample.price);
      candle.low = Math.min(candle.low, sample.price);
      candle.close = sample.price;
      candle.volume += sample.solVolume;
    }
  }

  const lastPrice =
    livePrice ?? (samples.length ? samples[samples.length - 1].price : null);

  if (lastPrice !== null) {
    const current = buckets.get(nowBucket);
    if (!current) {
      buckets.set(nowBucket, {
        time: nowBucket,
        open: lastPrice,
        high: lastPrice,
        low: lastPrice,
        close: lastPrice,
        volume: 0,
      });
    } else {
      current.high = Math.max(current.high, lastPrice);
      current.low = Math.min(current.low, lastPrice);
      current.close = lastPrice;
    }
  }

  if (buckets.size === 0) return [];

  const ordered = [...buckets.values()].sort((a, b) => a.time - b.time);
  const filled: Candle[] = [];
  let previous: Candle | null = null;

  for (const candle of ordered) {
    if (previous) {
      for (
        let time = previous.time + step;
        time < candle.time && filled.length < MAX_CANDLES * 2;
        time += step
      ) {
        filled.push({
          time,
          open: previous.close,
          high: previous.close,
          low: previous.close,
          close: previous.close,
          volume: 0,
        });
      }
    }
    filled.push(candle);
    previous = candle;
  }

  return filled.slice(-MAX_CANDLES);
}

export function useCandles(pool: PoolState | null, timeframe: Timeframe) {
  const { connection } = useConnection();
  const [samples, setSamples] = useState<Sample[]>([]);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [progress, setProgress] = useState<HistoryProgress>({
    loaded: 0,
    complete: false,
  });
  const liveReserves = useRef<{ sol: bigint | null; man: bigint | null }>({
    sol: null,
    man: null,
  });

  const solVault = pool
    ? pool.mintA.equals(WSOL_MINT)
      ? pool.vaultA
      : pool.vaultB
    : null;
  const manVault = pool
    ? pool.mintA.equals(MAN_MINT)
      ? pool.vaultA
      : pool.vaultB
    : null;

  const solVaultKey = solVault?.toBase58() ?? null;
  const manVaultKey = manVault?.toBase58() ?? null;
  const authorityKey = pool?.authority.toBase58() ?? null;

  /*
   * The provider always renders with the deterministic skeleton pool, so the
   * pool address and derived vault PDAs are known before `usePool` finishes
   * its RPC round-trip. That lets the chart hydrate from cache immediately.
   */
  const historyKey =
    pool && solVaultKey && manVaultKey
      ? `${pool.address.toBase58()}:${solVaultKey}:${manVaultKey}`
      : null;
  const cacheKey = historyKey ? sampleCacheKey(historyKey) : null;

  // Paint cached candles before the browser's first paint, without diverging
  // from the server-rendered markup (which only ever has empty samples).
  useIsomorphicLayoutEffect(() => {
    setNow(Date.now());
    if (!cacheKey) return;

    const cached = readSampleCache(cacheKey);
    if (!cached) return;

    setSamples(cached.samples);
    setProgress({ loaded: cached.samples.length, complete: cached.complete });
    if (cached.samples.length) {
      setLoading(false);
      setError(null);
    }
  }, [cacheKey]);

  useEffect(() => {
    if (
      !cacheKey ||
      !historyKey ||
      !solVaultKey ||
      !manVaultKey ||
      !authorityKey
    ) {
      return;
    }

    let cancelled = false;
    const solVaultPk = new PublicKey(solVaultKey);
    const manVaultPk = new PublicKey(manVaultKey);
    const authorityPk = new PublicKey(authorityKey);

    const cached = readSampleCache(cacheKey);
    let merged: Sample[] = cached?.samples ?? [];
    let cursor = cached?.cursor ?? null;
    let oldest = cached?.oldest ?? null;
    let complete = cached?.complete ?? false;
    const known = new Set(merged.map((sample) => sample.signature));
    const inFlight = new Set<string>();
    let catchUpBusy = false;
    let lastWrite = 0;
    let publishTimer: number | null = null;
    let lastPublish = 0;

    const maxCutoff = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;

    const persist = (force = false) => {
      const stamp = Date.now();
      if (!force && stamp - lastWrite < CACHE_WRITE_INTERVAL_MS) return;
      lastWrite = stamp;
      writeSampleCache(cacheKey, { cursor, oldest, samples: merged, complete });
    };

    const flush = () => {
      if (publishTimer !== null) window.clearTimeout(publishTimer);
      publishTimer = null;
      lastPublish = Date.now();
      if (cancelled) return;
      setSamples(merged);
      setProgress({ loaded: merged.length, complete });
    };

    // Deep backfills arrive in bursts; repaint at most every 400 ms so the
    // chart stays responsive while history fills in.
    const publish = () => {
      if (cancelled) return;
      const wait = PUBLISH_INTERVAL_MS - (Date.now() - lastPublish);
      if (wait <= 0) flush();
      else if (publishTimer === null) {
        publishTimer = window.setTimeout(flush, wait);
      }
    };

    const commit = (incoming: Sample[]) => {
      if (incoming.length === 0) return;
      for (const sample of incoming) known.add(sample.signature);
      merged = mergeSamples(merged, incoming, maxCutoff);
      publish();
      if (!cancelled) setLoading(false);
      persist();
    };

    const markComplete = () => {
      complete = true;
      flush();
      persist(true);
    };

    const fetchSignatures = (config: {
      limit: number;
      before?: string;
      until?: string;
    }) =>
      withRetry(() =>
        connection.getSignaturesForAddress(solVaultPk, config, "confirmed"),
      );

    const parsePage = async (page: ConfirmedSignatureInfo[]) => {
      const relevant = usableSignatures(page, maxCutoff);
      if (relevant.length > 0) {
        await samplesFromSignatures(connection, relevant, authorityPk, commit);
      }
    };

    /*
     * Walks backwards from `before` to the pool's first transaction. Only
     * signatures inside the longest chart window are parsed (older points
     * cannot appear in any candle), but paging continues so `complete` means
     * the whole history was scanned. The page cap keeps a single visit within
     * RPC limits; a capped run resumes from `oldest` next time.
     */
    const walkOlder = async (before: string | null) => {
      let anchor = before;

      for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
        if (cancelled || complete || !anchor) return;

        let signatures: ConfirmedSignatureInfo[];
        try {
          signatures = await fetchSignatures({ limit: PAGE_LIMIT, before: anchor });
        } catch {
          return; // retried on the next visit from the cached `oldest`
        }
        if (cancelled || signatures.length === 0) {
          if (!cancelled) markComplete();
          return;
        }

        anchor = signatures[signatures.length - 1].signature;
        oldest = anchor;
        await parsePage(signatures);
        if (cancelled) return;
        persist(true);

        if (signatures.length < PAGE_LIMIT) {
          markComplete();
          return;
        }
      }
    };

    /*
     * Pulls everything newer than the cached cursor. Normally one small page;
     * if the event stream dropped for a while, it pages back to the cursor.
     */
    const catchUp = async () => {
      if (cancelled || catchUpBusy || !cursor) return;
      catchUpBusy = true;

      try {
        let before: string | undefined;
        let newest: string | null = null;

        for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
          const signatures = await fetchSignatures({
            limit: PAGE_LIMIT,
            until: cursor,
            ...(before ? { before } : {}),
          });
          if (cancelled) return;
          if (signatures.length === 0) break;

          newest ??= signatures[0].signature;
          await parsePage(signatures);
          if (cancelled) return;

          if (signatures.length < PAGE_LIMIT) break;
          before = signatures[signatures.length - 1].signature;
        }

        if (newest) cursor = newest;
        persist(true);
        if (!cancelled) setError(null);
      } catch (cause) {
        if (!cancelled) setError(readableError(cause));
      } finally {
        catchUpBusy = false;
      }
    };

    const startHistory = async () => {
      if (cursor) {
        await catchUp();
        if (cancelled) return;

        if (!oldest) {
          // Cache from an older version without the backwards anchor.
          const first = await fetchSignatures({ limit: PAGE_LIMIT });
          if (cancelled || first.length === 0) {
            if (!cancelled) markComplete();
            return;
          }
          oldest = first[first.length - 1].signature;
          await parsePage(first);
          if (cancelled) return;
          persist(true);
          if (first.length < PAGE_LIMIT) {
            markComplete();
            return;
          }
        }
      } else {
        const first = await fetchSignatures({ limit: PAGE_LIMIT });
        if (cancelled) return;

        if (first.length === 0) {
          markComplete();
          return;
        }

        cursor = first[0].signature;
        oldest = first[first.length - 1].signature;
        await parsePage(first);
        if (cancelled) return;
        persist(true);

        if (first.length < PAGE_LIMIT) {
          markComplete();
          return;
        }
      }

      // Older pages are not needed for the first paint; fill them in behind.
      if (!cancelled && !complete && oldest) void walkOlder(oldest);
    };

    const refreshBalances = async () => {
      try {
        const [solAccount, manAccount] = await Promise.all([
          withRetry(() =>
            connection.getTokenAccountBalance(solVaultPk, "confirmed"),
          ),
          withRetry(() =>
            connection.getTokenAccountBalance(manVaultPk, "confirmed"),
          ),
        ]);
        if (cancelled) return;

        const sol = BigInt(solAccount.value.amount);
        const man = BigInt(manAccount.value.amount);
        liveReserves.current = { sol, man };

        const price = priceSolPerMan(sol, man);
        if (price > 0) setLivePrice(price);
      } catch {
        // Keep the last known price while the RPC is unavailable.
      }
    };

    /* Live updates over the same-origin event stream. */
    const source =
      typeof window !== "undefined" && typeof EventSource !== "undefined"
        ? new EventSource(
            `${BASE_PATH}/api/pool/stream?sol=${encodeURIComponent(solVaultKey)}&man=${encodeURIComponent(manVaultKey)}`,
          )
        : null;

    // Both vault accounts change in a swap and arrive as separate events;
    // debounce so the price is computed once both amounts are fresh.
    let accountTimer: number | null = null;
    const onAccount = (event: MessageEvent<string>) => {
      let payload: AccountPayload;
      try {
        payload = JSON.parse(event.data) as AccountPayload;
      } catch {
        return;
      }
      if (typeof payload.amount !== "string") return;

      let amount: bigint;
      try {
        amount = BigInt(payload.amount);
      } catch {
        return;
      }

      if (payload.vault === "sol") liveReserves.current.sol = amount;
      else if (payload.vault === "man") liveReserves.current.man = amount;
      else return;

      if (accountTimer !== null) window.clearTimeout(accountTimer);
      accountTimer = window.setTimeout(() => {
        accountTimer = null;
        const { sol, man } = liveReserves.current;
        if (sol === null || man === null) return;

        const price = priceSolPerMan(sol, man);
        if (price > 0) setLivePrice(price);
      }, 200);
    };

    const onLogs = (event: MessageEvent<string>) => {
      let payload: LivePayload;
      try {
        payload = JSON.parse(event.data) as LivePayload;
      } catch {
        return;
      }
      if (typeof payload.signature !== "string" || payload.err) return;

      const signature = payload.signature;
      if (known.has(signature) || inFlight.has(signature)) return;
      inFlight.add(signature);

      void (async () => {
        try {
          const tx = await fetchParsedTransaction(connection, signature);
          if (cancelled || !tx) return;

          const sample = sampleFromTransaction(
            tx,
            signature,
            tx.blockTime,
            authorityPk,
          );
          if (!sample) return;

          commit([sample]);
          if (!cancelled) setLivePrice(sample.price);
        } catch {
          // The periodic catch-up retries the same signature via `until`.
        } finally {
          inFlight.delete(signature);
        }
      })();
    };

    if (source) {
      source.addEventListener("account", onAccount as EventListener);
      source.addEventListener("logs", onLogs as EventListener);
      // Fires on the first connect and on every automatic reconnect, so any
      // signatures missed while the socket was down are fetched here.
      source.onopen = () => void catchUp();
    }

    void (async () => {
      try {
        await startHistory();
        if (!cancelled) setError(null);
      } catch (cause) {
        if (!cancelled) setError(readableError(cause));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    void refreshBalances();
    const catchUpTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void catchUp();
    }, CATCH_UP_MS);
    const balanceTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshBalances();
    }, BALANCE_POLL_MS);

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void catchUp();
      void refreshBalances();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      source?.close();
      if (accountTimer !== null) window.clearTimeout(accountTimer);
      if (publishTimer !== null) window.clearTimeout(publishTimer);
      window.clearInterval(catchUpTimer);
      window.clearInterval(balanceTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    authorityKey,
    cacheKey,
    connection,
    historyKey,
    manVaultKey,
    solVaultKey,
  ]);

  /*
   * Rebuild the in-progress candle as time passes: `buildCandles` opens the
   * next bucket as soon as `now` crosses an interval boundary.
   */
  useEffect(() => {
    let timer: number;

    const tick = () => {
      const stamp = Date.now();
      setNow(stamp);
      const stepMs = TIMEFRAME_SECONDS[timeframe] * 1000;
      const untilBoundary = stepMs - (stamp % stepMs) + 250;
      timer = window.setTimeout(tick, Math.min(untilBoundary, TICK_MS));
    };

    tick();
    return () => window.clearTimeout(timer);
  }, [timeframe]);

  const candles = useMemo(
    () => buildCandles(samples, timeframe, livePrice, now),
    [livePrice, now, samples, timeframe],
  );

  const stats = useMemo<PoolStats>(() => {
    const cutoff = now / 1000 - 86_400;
    const recent = samples.filter((sample) => sample.t >= cutoff);
    const prices = recent.map((sample) => sample.price).filter((p) => p > 0);

    if (livePrice !== null) prices.push(livePrice);

    const firstPrice =
      recent.length > 0 ? recent[0].price : livePrice ?? 0;
    const price =
      livePrice ?? (recent.length ? recent[recent.length - 1].price : 0);

    const high = prices.length ? Math.max(...prices) : 0;
    const low = prices.length ? Math.min(...prices) : 0;
    const volumeSol = recent.reduce((sum, sample) => sum + sample.solVolume, 0);

    return {
      price,
      changePct:
        firstPrice > 0 && price > 0
          ? ((price - firstPrice) / firstPrice) * 100
          : 0,
      high,
      low,
      volumeSol,
      hasData: price > 0,
    };
  }, [livePrice, now, samples]);

  return { candles, stats, loading, error, progress };
}
