import type { ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import {
	MAN_DECIMALS,
	MAN_MINT,
	SOL_DECIMALS,
	WSOL_MINT,
} from "./constants";

export type TradeSide = "buy" | "sell";

/** One executed swap, in human units. `buy` = SOL in, MAN out. */
export type Trade = {
	signature: string;
	/** Unix seconds. */
	time: number;
	side: TradeSide;
	man: number;
	sol: number;
	/** Execution price in SOL per MAN (fee included). */
	price: number;
	trader: string;
};

type TokenBalances = NonNullable<
	ParsedTransactionWithMeta["meta"]
>["postTokenBalances"];

function vaultAmount(
	balances: TokenBalances,
	mint: PublicKey,
	owner: PublicKey,
): bigint | null {
	const entry = balances?.find(
		(balance) =>
			balance.mint === mint.toBase58() && balance.owner === owner.toBase58(),
	);
	if (!entry) return null;

	try {
		return BigInt(entry.uiTokenAmount.amount);
	} catch {
		return null;
	}
}

/**
 * Reads a swap out of a parsed transaction by looking at how the pool's two
 * vaults changed. A swap moves them in opposite directions; liquidity adds
 * and removes move both the same way, so they are ignored.
 */
export function parseSwapTrade(
	tx: ParsedTransactionWithMeta | null,
	signature: string,
	authority: PublicKey,
	fallbackTime?: number | null,
): Trade | null {
	if (!tx?.meta || tx.meta.err) return null;

	const time = tx.blockTime ?? fallbackTime ?? null;
	if (!time) return null;

	const preSol = vaultAmount(tx.meta.preTokenBalances, WSOL_MINT, authority);
	const postSol = vaultAmount(tx.meta.postTokenBalances, WSOL_MINT, authority);
	const preMan = vaultAmount(tx.meta.preTokenBalances, MAN_MINT, authority);
	const postMan = vaultAmount(tx.meta.postTokenBalances, MAN_MINT, authority);
	if (preSol === null || postSol === null) return null;
	if (preMan === null || postMan === null) return null;

	const dSol = postSol - preSol;
	const dMan = postMan - preMan;

	let side: TradeSide;
	if (dSol > 0n && dMan < 0n) side = "buy";
	else if (dSol < 0n && dMan > 0n) side = "sell";
	else return null;

	const sol = Math.abs(Number(dSol)) / 10 ** SOL_DECIMALS;
	const man = Math.abs(Number(dMan)) / 10 ** MAN_DECIMALS;
	const price = sol / man;
	if (!Number.isFinite(price) || price <= 0) return null;

	const trader = tx.transaction.message.accountKeys
		.find((key) => key.signer)
		?.pubkey.toBase58();
	if (!trader) return null;

	return { signature, time, side, man, sol, price, trader };
}

/** Newest first, de-duplicated by signature, capped at `max`. */
export function mergeTrades(
	existing: Trade[],
	incoming: Trade[],
	max: number,
): Trade[] {
	const bySignature = new Map<string, Trade>();
	for (const trade of existing) bySignature.set(trade.signature, trade);
	for (const trade of incoming) bySignature.set(trade.signature, trade);

	return [...bySignature.values()]
		.sort((a, b) => b.time - a.time || (a.signature < b.signature ? 1 : -1))
		.slice(0, max);
}

export function isTrade(value: unknown): value is Trade {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.signature === "string" &&
		typeof v.trader === "string" &&
		(v.side === "buy" || v.side === "sell") &&
		[v.time, v.man, v.sol, v.price].every(
			(n) => typeof n === "number" && Number.isFinite(n),
		)
	);
}