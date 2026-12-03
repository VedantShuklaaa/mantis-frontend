import { describe, expect, test } from "bun:test";
import { quoteSwap, withSlippage } from "../../../lib/amm/math";
import { price, swapOut, type Reserves } from "../src/amm";
import {
	isAccountNotFoundError,
	payDecimals,
	planTick,
	receiveDecimals,
	reservesFor,
	toRaw,
	wrapLamports,
} from "../src/plan";

const FEE_BPS = 30;
const SLIPPAGE_BPS = 500;
const CLAMP = { solReserve: 0.05, maxFraction: 0.8 };
const SOL_RAW = 500n * 10n ** 9n;
const MAN_RAW = 1_000_000n * 10n ** 6n;
const pool = { solRaw: SOL_RAW, manRaw: MAN_RAW };
const reserves: Reserves = { man: 1_000_000, sol: 500 };

const buyWallet = () => ({ human: { sol: 20, man: 0 }, wsolRaw: 0n });
const sellWallet = () => ({ human: { sol: 0, man: 1_000_000 }, wsolRaw: 0n });

function plan(mult: number, wallets = [buyWallet()]) {
	return planTick({
		reserves,
		pool,
		target: price(reserves) * mult,
		feeBps: FEE_BPS,
		wallets,
		slippageBps: SLIPPAGE_BPS,
		clamp: CLAMP,
	});
}

describe("reservesFor", () => {
	test("buy quotes SOL in, MAN out; sell the reverse", () => {
		expect(reservesFor("buy", pool)).toEqual({
			reserveIn: SOL_RAW,
			reserveOut: MAN_RAW,
		});
		expect(reservesFor("sell", pool)).toEqual({
			reserveIn: MAN_RAW,
			reserveOut: SOL_RAW,
		});
	});
});

describe("decimals", () => {
	test("a buy pays 9-dec SOL and receives 6-dec MAN", () => {
		expect(payDecimals("buy")).toBe(9);
		expect(receiveDecimals("buy")).toBe(6);
	});
	test("a sell pays 6-dec MAN and receives 9-dec SOL", () => {
		expect(payDecimals("sell")).toBe(6);
		expect(receiveDecimals("sell")).toBe(9);
	});
});

describe("toRaw", () => {
	test("floors human amounts to base units", () => {
		expect(toRaw(1.2345678901, 9)).toBe(1_234_567_890n);
		expect(toRaw(1.2345678, 6)).toBe(1_234_567n);
	});
	test("never returns negative or non-finite values", () => {
		expect(toRaw(0, 9)).toBe(0n);
		expect(toRaw(-1, 9)).toBe(0n);
		expect(toRaw(Number.NaN, 9)).toBe(0n);
		expect(toRaw(Number.POSITIVE_INFINITY, 9)).toBe(0n);
	});
});

describe("wrapLamports", () => {
	test("wraps only the wSOL shortfall of a buy", () => {
		expect(wrapLamports("buy", 1000n, 1000n)).toBe(0n);
		expect(wrapLamports("buy", 1001n, 1000n)).toBe(1n);
		expect(wrapLamports("buy", 1000n, 0n)).toBe(1000n);
	});
	test("never wraps for a sell", () => {
		expect(wrapLamports("sell", 1000n, 0n)).toBe(0n);
	});
});

describe("planTick", () => {
	test("returns null when already on target", () => {
		expect(plan(1.0002)).toBeNull();
	});

	test("a target above spot produces a buy leg quoted from SOL -> MAN", () => {
		const p = plan(1.03)!;
		expect(p.dir).toBe("buy");
		expect(p.legs).toHaveLength(1);
		const leg = p.legs[0];
		expect(leg.walletIndex).toBe(0);
		expect(leg.amountInRaw).toBeGreaterThan(0n);
		expect(leg.minOutRaw).toBe(
			withSlippage(quoteSwap(leg.amountInRaw, SOL_RAW, MAN_RAW, FEE_BPS), SLIPPAGE_BPS),
		);
		expect(leg.minOutRaw).toBeGreaterThan(0n);
		expect(leg.wrapLamports).toBe(leg.amountInRaw);
	});

	test("a target below spot produces a sell leg quoted from MAN -> SOL", () => {
		const p = plan(0.97, [sellWallet()])!;
		expect(p.dir).toBe("sell");
		const leg = p.legs[0];
		expect(leg.amountInRaw).toBeGreaterThan(0n);
		expect(leg.wrapLamports).toBe(0n);
		expect(leg.minOutRaw).toBe(
			withSlippage(quoteSwap(leg.amountInRaw, MAN_RAW, SOL_RAW, FEE_BPS), SLIPPAGE_BPS),
		);
	});

	test("an empty wallet produces no legs (and no send)", () => {
		const empty = { human: { sol: 0, man: 0 }, wsolRaw: 0n };
		const p = plan(1.03, [empty])!;
		expect(p).not.toBeNull();
		expect(p.parts.every((part) => part === 0)).toBe(true);
		expect(p.legs).toEqual([]);
	});

	test("splits the trade across both wallets", () => {
		const wallets = [buyWallet(), buyWallet()];
		const p = plan(1.03, wallets)!;
		expect(p.legs).toHaveLength(2);
		expect(p.legs.map((leg) => leg.walletIndex)).toEqual([0, 1]);
		expect(p.legs[0].amountInRaw + p.legs[1].amountInRaw).toBe(
			toRaw(p.parts[0], 9) + toRaw(p.parts[1], 9),
		);
	});

	test("a buy can never wrap more than native SOL, nor drain the fee reserve", () => {
		const cases = [
			{ nativeRaw: 1_000_000_000n, wsolRaw: 0n },
			{ nativeRaw: 1_000_000_000n, wsolRaw: 500_000_000n },
			{ nativeRaw: 60_000_000n, wsolRaw: 0n }, // just above the 0.05 SOL reserve
			{ nativeRaw: 200_000_000n, wsolRaw: 1_900_000_000n }, // mostly already wrapped
		];
		for (const c of cases) {
			const human = {
				sol: Number(c.nativeRaw + c.wsolRaw) / 1e9,
				man: 0,
			};
			const p = plan(1.5, [{ human, wsolRaw: c.wsolRaw }])!;
			expect(p.legs.length).toBeGreaterThan(0);
			for (const leg of p.legs) {
				expect(leg.wrapLamports).toBeGreaterThanOrEqual(0n);
				expect(leg.wrapLamports).toBeLessThanOrEqual(c.nativeRaw);
				expect(c.nativeRaw - leg.wrapLamports).toBeGreaterThanOrEqual(50_000_000n);
			}
		}
	});

	test("two back-to-back legs still clear their minOut at the per-tick cap", () => {
		// The bot caps a tick at +/- 2 * MAX_STEP_PCT (6%). Both legs quote against
		// the pre-trade reserves, so execute them in order and check the second one.
		for (const mult of [1.06, 0.94]) {
			const wallet = mult > 1 ? buyWallet() : sellWallet();
			const p = plan(mult, [wallet, { ...wallet }])!;
			expect(p.legs).toHaveLength(2);

			let r = reserves;
			for (const leg of p.legs) {
				const humanIn = Number(leg.amountInRaw) / 10 ** payDecimals(leg.dir);
				const after = swapOut(r, leg.dir, humanIn, FEE_BPS);
				const actualRaw = BigInt(
					Math.floor(after.amountOut * 10 ** receiveDecimals(leg.dir)),
				);
				expect(actualRaw).toBeGreaterThanOrEqual(leg.minOutRaw);
				r = after.next;
			}
		}
	});
});

describe("isAccountNotFoundError", () => {
	test("matches the RPC's missing-account error", () => {
		expect(
			isAccountNotFoundError(
				new Error("failed to get token account balance: Invalid param: could not find account"),
			),
		).toBe(true);
		expect(isAccountNotFoundError("account not found")).toBe(true);
	});

	test("does not swallow other failures", () => {
		expect(isAccountNotFoundError(new Error("fetch failed"))).toBe(false);
		expect(isAccountNotFoundError(new Error("Invalid param: not a Token account"))).toBe(false);
		expect(isAccountNotFoundError(undefined)).toBe(false);
	});
});
