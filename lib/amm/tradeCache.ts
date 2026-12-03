import { isTrade, type Trade } from "./trades";

/*
 * Trades are cached in localStorage so the panel renders instantly on a
 * return visit and only has to fetch what happened since. `cursor` is the
 * newest signature already looked at (swap or not), so the next poll can ask
 * the RPC for just the newer ones.
 */

export type TradeCache = {
	cursor: string;
	trades: Trade[];
};

const VERSION = 1;

export const tradeCacheKey = (poolAddress: string) =>
	`mantis:trades:v${VERSION}:${poolAddress}`;

export function readTradeCache(key: string): TradeCache | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.localStorage.getItem(key);
		if (!raw) return null;

		const parsed = JSON.parse(raw) as Partial<TradeCache>;
		if (typeof parsed.cursor !== "string" || !Array.isArray(parsed.trades)) {
			return null;
		}
		return { cursor: parsed.cursor, trades: parsed.trades.filter(isTrade) };
	} catch {
		return null;
	}
}

export function writeTradeCache(key: string, cache: TradeCache) {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(key, JSON.stringify(cache));
	} catch {
		// Storage can be full or unavailable (private mode); the feed still works.
	}
}