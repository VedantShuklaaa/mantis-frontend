import { describe, expect, test } from "bun:test";
import { price, swapOut, tradeToPrice, type Reserves } from "../src/amm";

// Convention: price = SOL per 1 MAN = reserves.sol / reserves.man
// "buy"  = pay SOL, receive MAN  -> price goes UP
// "sell" = pay MAN, receive SOL  -> price goes DOWN
// Set FEE_BPS to whatever your on-chain program charges.
const FEE_BPS = 30;
const pool: Reserves = { man: 1_000_000, sol: 500 }; // price = 0.0005

describe("price", () => {
	test("is the reserve ratio", () => {
		expect(price(pool)).toBeCloseTo(0.0005, 10);
	});
});

describe("swapOut", () => {
	test("buy raises price, sell lowers it", () => {
		expect(price(swapOut(pool, "buy", 5, FEE_BPS).next)).toBeGreaterThan(price(pool));
		expect(price(swapOut(pool, "sell", 10_000, FEE_BPS).next)).toBeLessThan(price(pool));
	});

	test("output is always less than the pool's reserve of the output token", () => {
		const { amountOut } = swapOut(pool, "buy", 1_000_000, FEE_BPS);
		expect(amountOut).toBeLessThan(pool.man);
		expect(amountOut).toBeGreaterThan(0);
	});

	test("fee makes you receive less than the zero-fee quote", () => {
		const withFee = swapOut(pool, "buy", 10, FEE_BPS).amountOut;
		const noFee = swapOut(pool, "buy", 10, 0).amountOut;
		expect(withFee).toBeLessThan(noFee);
	});

	test("k = man * sol never decreases (fees stay in the pool)", () => {
		const k0 = pool.man * pool.sol;
		for (const dir of ["buy", "sell"] as const) {
			const amt = dir === "buy" ? 20 : 40_000;
			const { next } = swapOut(pool, dir, amt, FEE_BPS);
			expect(next.man * next.sol).toBeGreaterThanOrEqual(k0 * (1 - 1e-12));
		}
	});

	test("with zero fee, k is preserved", () => {
		const { next } = swapOut(pool, "buy", 20, 0);
		expect(next.man * next.sol).toBeCloseTo(pool.man * pool.sol, 3);
	});

	test("zero input gives zero output and unchanged reserves", () => {
		const r = swapOut(pool, "sell", 0, FEE_BPS);
		expect(r.amountOut).toBe(0);
		expect(r.next).toEqual(pool);
	});

	test("does not mutate the input reserves", () => {
		const copy = { ...pool };
		swapOut(pool, "buy", 10, FEE_BPS);
		expect(pool).toEqual(copy);
	});
});

describe("tradeToPrice", () => {
	const targets = [0.0006, 0.00055, 0.00051, 0.00049, 0.00045, 0.0004, 0.0008, 0.0003];

	test.each(targets)("landing on target %p (within 0.1%) after the returned swap", (target) => {
		const t = tradeToPrice(pool, target, FEE_BPS);
		expect(t).not.toBeNull();
		const after = swapOut(pool, t!.dir, t!.amountIn, FEE_BPS).next;
		expect(Math.abs(price(after) / target - 1)).toBeLessThan(0.001);
	});

	test("direction: target above price -> buy, below -> sell", () => {
		expect(tradeToPrice(pool, 0.0006, FEE_BPS)!.dir).toBe("buy");
		expect(tradeToPrice(pool, 0.0004, FEE_BPS)!.dir).toBe("sell");
	});

	test("returns null when already within 0.05% of target", () => {
		expect(tradeToPrice(pool, 0.0005 * 1.0002, FEE_BPS)).toBeNull();
		expect(tradeToPrice(pool, 0.0005, FEE_BPS)).toBeNull();
	});

	test("works after reserves have drifted (not just on the initial pool)", () => {
		const drifted = swapOut(pool, "buy", 80, FEE_BPS).next;
		const target = price(drifted) * 0.9;
		const t = tradeToPrice(drifted, target, FEE_BPS)!;
		const after = swapOut(drifted, t.dir, t.amountIn, FEE_BPS).next;
		expect(Math.abs(price(after) / target - 1)).toBeLessThan(0.001);
	});

	test("bigger price gap needs a bigger trade", () => {
		const small = tradeToPrice(pool, 0.00052, FEE_BPS)!.amountIn;
		const big = tradeToPrice(pool, 0.0007, FEE_BPS)!.amountIn;
		expect(big).toBeGreaterThan(small);
	});

	test("amountIn is positive and finite", () => {
		for (const target of targets) {
			const t = tradeToPrice(pool, target, FEE_BPS)!;
			expect(t.amountIn).toBeGreaterThan(0);
			expect(Number.isFinite(t.amountIn)).toBe(true);
		}
	});
});