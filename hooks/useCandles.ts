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
import { readableError } from "@/lib/amm/tx";

export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type PoolStats = {
  price: number;
  changePct: number;
  high: number;
  low: number;
  volumeSol: number;
  hasData: boolean;
};

type TokenBalances = NonNullable<
  ParsedTransactionWithMeta["meta"]
>["postTokenBalances"];

const MAX_CANDLES = 300;
const FULL_LIMIT = 1000; // first visit: one page of signatures
const SYNC_LIMIT = 100; // later visits: only what's newer than the cursor
const BATCH = 50;
const FETCH_CONCURRENCY = 4;
const MAX_OLDER_PAGES = 2;
const MAX_WINDOW_SECONDS = TIMEFRAME_SECONDS["1h"] * MAX_CANDLES;
const CACHE_WRITE_INTERVAL_MS = 500;

/*
 * `useLayoutEffect` does not run during SSR, but React warns if it is called
 * on the server. Pick the safe one once per environment.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

function sampleFromTransaction(
  tx: ParsedTransactionWithMeta | null,
  signature: string | undefined,
  fallbackTime: number | null | undefined,
  authority: PublicKey,
): Sample | null {
  const blockTime = tx?.blockTime ?? fallbackTime ?? null;
  if (!signature || blockTime === null || !tx?.meta) return null;

  const postSol = vaultAmount(tx.meta.postTokenBalances, WSOL_MINT, authority);
  const postMan = vaultAmount(tx.meta.postTokenBalances, MAN_MINT, authority);

  if (postSol === null || postMan === null) return null;
  if (postSol <= 0n || postMan <= 0n) return null;

  const preSol =
    vaultAmount(tx.meta.preTokenBalances, WSOL_MINT, authority) ?? postSol;

  const price = Number(postSol) / 1e9 / (Number(postMan) / 1e6);
  if (!Number.isFinite(price) || price <= 0) return null;

  const solVolume = Math.abs(Number(postSol - preSol)) / 1e9;

  return {
    signature,
    t: blockTime,
    price,
    solVolume: Number.isFinite(solVolume) ? solVolume : 0,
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
  onBatch?: (samples: Sample[]) => void,
): Promise<Sample[]> {
  const chunks: ConfirmedSignatureInfo[][] = [];
  for (let index = 0; index < signatures.length; index += BATCH) {
    chunks.push(signatures.slice(index, index + BATCH));
  }

  const found: Sample[] = [];
  let next = 0;

  const worker = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];

      let parsed: (ParsedTransactionWithMeta | null)[];
      try {
        parsed = await connection.getParsedTransactions(
          chunk.map((item) => item.signature),
          { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
        );
      } catch {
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

      found.push(...batch);
      onBatch?.(batch);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, chunks.length) }, worker),
  );

  return found;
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
      });
    } else {
      candle.high = Math.max(candle.high, sample.price);
      candle.low = Math.min(candle.low, sample.price);
      candle.close = sample.price;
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
        });
      }
    }
    filled.push(candle);
    previous = candle;
  }

  return filled.slice(-MAX_CANDLES);
}

function priceForReserves(
  reserveSol: bigint,
  reserveMan: bigint,
): number {
  return priceSolPerMan(reserveSol, reserveMan);
}

export function useCandles(pool: PoolState | null, timeframe: Timeframe) {
  const { connection } = useConnection();
  const [samples, setSamples] = useState<Sample[]>([]);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const fetchedFor = useRef<string | null>(null);

  // The first fetch is sized for whichever timeframe was showing at mount;
  // later timeframe switches rebuild the candles from the same sample cache.
  const [requestedTimeframe] = useState(timeframe);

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
    setSamples(cached?.samples ?? []);
    if (cached?.samples.length) {
      setLoading(false);
      setError(null);
    }
  }, [cacheKey]);

  useEffect(() => {
    if (!cacheKey || !historyKey || !solVaultKey || !manVaultKey || !authorityKey) {
      return;
    }
    if (fetchedFor.current === historyKey) return;

    let cancelled = false;
    const solVaultPk = new PublicKey(solVaultKey);
    const authorityPk = new PublicKey(authorityKey);

    const nowSec = Math.floor(Date.now() / 1000);
    const initialCutoff = nowSec - TIMEFRAME_SECONDS[requestedTimeframe] * MAX_CANDLES;
    const maxCutoff = nowSec - MAX_WINDOW_SECONDS;

    let merged: Sample[] = [];
    let cursor: string | null = null;
    let complete = false;
    let lastWrite = 0;

    const persist = (force = false) => {
      const stamp = Date.now();
      if (!force && stamp - lastWrite < CACHE_WRITE_INTERVAL_MS) return;
      lastWrite = stamp;
      writeSampleCache(cacheKey, { cursor, samples: merged, complete });
    };

    const commit = (incoming: Sample[]) => {
      merged = mergeSamples(merged, incoming, maxCutoff);
      if (cancelled) return;
      setSamples(merged);
      persist();
    };

    const markLoaded = () => {
      if (!cancelled) setLoading(false);
    };

    /*
     * Walks back through older signatures until the largest timeframe's window
     * is covered. Runs after the current timeframe's history has painted, so
     * switching to a longer timeframe later stays instant.
     */
    const extendOlder = async (
      firstPage: ConfirmedSignatureInfo[],
      beforeSignature: string | null,
      canPage: boolean,
    ) => {
      if (complete) return;

      let page = firstPage;
      let before = beforeSignature;
      let canGoOlder = canPage;
      let pages = 0;

      while (!cancelled) {
        if (merged.length > 0 && merged[0].t <= maxCutoff) {
          complete = true;
          persist(true);
          return;
        }

        if (page.length === 0) {
          if (!canGoOlder) {
            complete = true;
            persist(true);
            return;
          }
          if (!before || pages >= MAX_OLDER_PAGES) {
            if (!before) {
              complete = true;
              persist(true);
            }
            return;
          }

          pages += 1;
          const older = await connection.getSignaturesForAddress(
            solVaultPk,
            { limit: FULL_LIMIT, before },
            "confirmed",
          );
          if (cancelled) return;
          if (older.length === 0) {
            complete = true;
            persist(true);
            return;
          }

          page = older;
          before = older[older.length - 1]?.signature ?? null;
          canGoOlder = older.length >= FULL_LIMIT;
        }

        const relevant = usableSignatures(page, maxCutoff);
        page = [];

        if (relevant.length > 0) {
          await samplesFromSignatures(connection, relevant, authorityPk, commit);
          if (cancelled) return;
        }

        if (!canGoOlder) complete = true;
        persist(true);
      }
    };

    /*
     * First visit (or a cursor gap): take one page of signatures and parse only
     * what the current timeframe needs, painting each batch as it lands. Older
     * history is left to `extendOlder` so the first candles appear sooner.
     */
    const fullBackfill = async () => {
      const signatures = await connection.getSignaturesForAddress(
        solVaultPk,
        { limit: FULL_LIMIT },
        "confirmed",
      );
      if (cancelled) return;

      cursor = signatures[0]?.signature ?? null;

      if (signatures.length === 0) {
        complete = true;
        markLoaded();
        persist(true);
        return;
      }

      const initial = usableSignatures(signatures, initialCutoff);

      if (initial.length > 0) {
        await samplesFromSignatures(connection, initial, authorityPk, (batch) => {
          commit(batch);
          markLoaded();
        });
        if (cancelled) return;
      }

      markLoaded();
      persist(true);
      setError(null);
      fetchedFor.current = historyKey;

      const rest = usableSignatures(signatures, maxCutoff).filter(
        (item) => (item.blockTime ?? 0) < initialCutoff,
      );
      const oldest = signatures[signatures.length - 1]?.signature ?? null;

      await extendOlder(rest, oldest, signatures.length >= FULL_LIMIT);
    };

    const sync = async () => {
      const cached = readSampleCache(cacheKey);
      merged = cached?.samples ?? [];
      cursor = cached?.cursor ?? null;
      complete = cached?.complete ?? false;

      if (!cancelled && merged.length > 0) setSamples(merged);

      if (!cursor) {
        await fullBackfill();
        return;
      }

      const recent = await connection.getSignaturesForAddress(
        solVaultPk,
        { limit: SYNC_LIMIT, until: cursor },
        "confirmed",
      );
      if (cancelled) return;

      // A full page means there may be a hole between the cache and now; drop
      // the stale samples rather than leaving a gap in the chart.
      if (recent.length >= SYNC_LIMIT) {
        merged = [];
        cursor = null;
        complete = false;
        await fullBackfill();
        return;
      }

      cursor = recent[0]?.signature ?? cursor;

      const fresh = usableSignatures(recent, maxCutoff);
      if (fresh.length > 0) {
        await samplesFromSignatures(connection, fresh, authorityPk, (batch) => {
          commit(batch);
          markLoaded();
        });
        if (cancelled) return;
      }

      markLoaded();
      persist(true);
      setError(null);
      fetchedFor.current = historyKey;

      await extendOlder([], merged[0]?.signature ?? null, true);
    };

    void (async () => {
      try {
        await sync();
      } catch (cause) {
        if (!cancelled) {
          setError(readableError(cause));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    authorityKey,
    cacheKey,
    connection,
    historyKey,
    manVaultKey,
    requestedTimeframe,
    solVaultKey,
  ]);

  useEffect(() => {
    if (!solVaultKey || !manVaultKey) return;

    const solKey = new PublicKey(solVaultKey);
    const manKey = new PublicKey(manVaultKey);
    let cancelled = false;

    const read = async () => {
      try {
        const [solAccount, manAccount] = await Promise.all([
          connection.getTokenAccountBalance(solKey).catch(() => null),
          connection.getTokenAccountBalance(manKey).catch(() => null),
        ]);

        if (cancelled || !solAccount || !manAccount) return;

        const price = priceForReserves(
          BigInt(solAccount.value.amount),
          BigInt(manAccount.value.amount),
        );

        setLivePrice(price > 0 ? price : null);
      } catch {
        // Keep the last known price while the RPC is unavailable.
      }
    };

    void read();
    const timer = window.setInterval(() => void read(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connection, manVaultKey, solVaultKey]);

  const candles = useMemo(
    () => buildCandles(samples, timeframe, livePrice, now),
    [livePrice, now, samples, timeframe],
  );

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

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

  return { candles, stats, loading, error };
}
