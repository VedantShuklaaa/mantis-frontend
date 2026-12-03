"use client";

import { useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import {
	PublicKey,
	type ConfirmedSignatureInfo,
	type Connection,
} from "@solana/web3.js";
import { vaultsFor, type PoolState } from "@/lib/amm/constants";
import { readableError } from "@/lib/amm/tx";
import { readTradeCache, tradeCacheKey, writeTradeCache } from "@/lib/amm/tradeCache";
import { mergeTrades, parseSwapTrade, type Trade } from "@/lib/amm/trades";

const MAX_TRADES = 200; // kept in memory and in localStorage
const BACKFILL_LIMIT = 100; // first visit: how far back to look
const SYNC_LIMIT = 50; // later polls: only what's newer than the cursor
const POLL_MS = 8_000;
const BATCH = 50;

async function fetchTrades(
	connection: Connection,
	signatures: ConfirmedSignatureInfo[],
	authority: PublicKey,
): Promise<Trade[]> {
	const valid = signatures.filter((item) => !item.err);
	const found: Trade[] = [];

	for (let index = 0; index < valid.length; index += BATCH) {
		const chunk = valid.slice(index, index + BATCH);
		const parsed = await connection.getParsedTransactions(
			chunk.map((item) => item.signature),
			{ maxSupportedTransactionVersion: 0, commitment: "confirmed" },
		);

		parsed.forEach((tx, position) => {
			const trade = parseSwapTrade(
				tx,
				chunk[position].signature,
				authority,
				chunk[position].blockTime,
			);
			if (trade) found.push(trade);
		});
	}
	return found;
}

export function useTrades(pool: PoolState) {
	const { connection } = useConnection();
	const [trades, setTrades] = useState<Trade[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	// Primitive keys, so the 5s pool refresh doesn't restart the effect.
	const solVaultKey = vaultsFor(pool).sol.toBase58();
	const authorityKey = pool.authority.toBase58();
	const cacheKey = tradeCacheKey(pool.address.toBase58());

	useEffect(() => {
		const solVault = new PublicKey(solVaultKey);
		const authority = new PublicKey(authorityKey);

		let cancelled = false;
		let busy = false;

		const cached = readTradeCache(cacheKey);
		let current: Trade[] = cached?.trades ?? [];
		let cursor: string | null = cached?.cursor ?? null;

		if (cached) {
			setTrades(current);
			setLoading(false);
		}

		const sync = async () => {
			if (busy) return;
			busy = true;

			try {
				const limit = cursor ? SYNC_LIMIT : BACKFILL_LIMIT;
				const signatures = await connection.getSignaturesForAddress(
					solVault,
					cursor ? { limit, until: cursor } : { limit },
					"confirmed",
				);
				if (cancelled || signatures.length === 0) return;

				// A full page means there may be more between the cache and now.
				// Drop the stale cache instead of leaving a hole in the list.
				const gap = cursor !== null && signatures.length >= limit;
				const incoming = await fetchTrades(connection, signatures, authority);
				if (cancelled) return;

				current = mergeTrades(gap ? [] : current, incoming, MAX_TRADES);
				cursor = signatures[0].signature;

				setTrades(current);
				writeTradeCache(cacheKey, { cursor, trades: current });
				setError(null);
			} catch (cause) {
				// The cursor only moves on success, so the next poll retries.
				if (!cancelled) setError(readableError(cause));
			} finally {
				busy = false;
				if (!cancelled) setLoading(false);
			}
		};

		void sync();
		const timer = window.setInterval(() => {
			if (document.visibilityState === "visible") void sync();
		}, POLL_MS);

		const onVisible = () => {
			if (document.visibilityState === "visible") void sync();
		};
		document.addEventListener("visibilitychange", onVisible);

		return () => {
			cancelled = true;
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [authorityKey, cacheKey, connection, solVaultKey]);

	return { trades, loading, error };
}