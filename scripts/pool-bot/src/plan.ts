// Pure tick planning: turn (pool reserves, target price, wallet balances) into
// concrete per-wallet swap legs. Kept free of any RPC/signing so it can be
// tested directly. bot.ts only builds and sends what this returns.
import { MAN_DECIMALS, SOL_DECIMALS } from "../../../lib/amm/constants";
import { quoteSwap, withSlippage } from "../../../lib/amm/math";
import { tradeToPrice, type Dir, type Reserves } from "./amm";
import {
	allocate,
	clampToInventory,
	type ClampOptions,
	type Wallet,
} from "./inventory";

/** Raw (base-unit) reserves, which is what the swap instruction quotes against. */
export type RawReserves = { solRaw: bigint; manRaw: bigint };

/** The token a `dir` trade pays with. */
export function payDecimals(dir: Dir): number {
	return dir === "buy" ? SOL_DECIMALS : MAN_DECIMALS;
}

/** The token a `dir` trade receives. */
export function receiveDecimals(dir: Dir): number {
	return dir === "buy" ? MAN_DECIMALS : SOL_DECIMALS;
}

/** Pay/receive reserves for a `dir` swap (pay side first). */
export function reservesFor(dir: Dir, pool: RawReserves): {
	reserveIn: bigint;
	reserveOut: bigint;
} {
	return dir === "buy"
		? { reserveIn: pool.solRaw, reserveOut: pool.manRaw }
		: { reserveIn: pool.manRaw, reserveOut: pool.solRaw };
}

/** Human amount -> base units, flooring so we never ask for more than we have. */
export function toRaw(human: number, decimals: number): bigint {
	if (!Number.isFinite(human) || human <= 0) return 0n;
	return BigInt(Math.floor(human * 10 ** decimals));
}

/** Native lamports to wrap into the wSOL account before a buy. */
export function wrapLamports(
	dir: Dir,
	amountInRaw: bigint,
	wsolRaw: bigint,
): bigint {
	if (dir !== "buy" || amountInRaw <= wsolRaw) return 0n;
	return amountInRaw - wsolRaw;
}

export type SwapLeg = {
	/** Index into the wallet list this leg belongs to. */
	walletIndex: number;
	dir: Dir;
	amountInRaw: bigint;
	minOutRaw: bigint;
	wrapLamports: bigint;
};

export type TickPlan = {
	dir: Dir;
	/** Total human amount that would move the pool onto the target. */
	totalHuman: number;
	/** Per-wallet allocation in human units (aligned with the input wallets). */
	parts: number[];
	/** Non-dust legs, ready to send. */
	legs: SwapLeg[];
};

export type PlanWallet = {
	human: Wallet;
	wsolRaw: bigint;
};

export type PlanArgs = {
	reserves: Reserves;
	pool: RawReserves;
	target: number;
	feeBps: number;
	wallets: PlanWallet[];
	slippageBps: number;
	clamp?: ClampOptions;
};

/**
 * Work out the swaps for one tick, splitting the total across wallets.
 * Returns null when the pool is already within 0.05% of `target`.
 */
export function planTick(args: PlanArgs): TickPlan | null {
	const trade = tradeToPrice(args.reserves, args.target, args.feeBps);
	if (!trade) return null;

	const capacities = args.wallets.map((w) =>
		clampToInventory(trade.dir, trade.amountIn, w.human, args.clamp),
	);
	const parts = allocate(trade.amountIn, capacities);

	const { reserveIn, reserveOut } = reservesFor(trade.dir, args.pool);
	const decimals = payDecimals(trade.dir);

	const legs: SwapLeg[] = [];
	parts.forEach((part, walletIndex) => {
		const amountInRaw = toRaw(part, decimals);
		if (amountInRaw <= 0n) return; // dust after flooring
		const minOutRaw = withSlippage(
			quoteSwap(amountInRaw, reserveIn, reserveOut, args.feeBps),
			args.slippageBps,
		);
		legs.push({
			walletIndex,
			dir: trade.dir,
			amountInRaw,
			minOutRaw,
			wrapLamports: wrapLamports(
				trade.dir,
				amountInRaw,
				args.wallets[walletIndex].wsolRaw,
			),
		});
	});

	return { dir: trade.dir, totalHuman: trade.amountIn, parts, legs };
}

/**
 * A missing associated token account reads as a zero balance; every other RPC
 * failure must surface so the loop can back off instead of trading on bad data.
 */
export function isAccountNotFoundError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /could not find account|account not found/i.test(message);
}
