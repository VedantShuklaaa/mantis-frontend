import { describe, expect, test } from "bun:test";
import { allocate, clampToInventory } from "../src/inventory";

// clampToInventory(dir, wanted, wallet, opts?) -> max amount this wallet may actually spend
//   buy  spends SOL: at most (wallet.sol - solReserve) * maxFraction
//   sell spends MAN: at most wallet.man * maxFraction
// allocate(total, capacities[]) -> how much each wallet should trade (same order)
const opts = { solReserve: 0.1, maxFraction: 0.5 };

describe("clampToInventory", () => {
	test("leaves a small buy untouched", () => {
		expect(clampToInventory("buy", 1, { man: 0, sol: 5 }, opts)).toBe(1);
	});
	test("caps a big buy at (sol - reserve) * maxFraction", () => {
		expect(clampToInventory("buy", 100, { man: 0, sol: 5 }, opts)).toBeCloseTo(2.45, 10);
	});
	test("buy is 0 when SOL is at or below the fee reserve", () => {
		expect(clampToInventory("buy", 1, { man: 10, sol: 0.1 }, opts)).toBe(0);
		expect(clampToInventory("buy", 1, { man: 10, sol: 0.05 }, opts)).toBe(0);
	});
	test("leaves a small sell untouched", () => {
		expect(clampToInventory("sell", 10, { man: 1000, sol: 0 }, opts)).toBe(10);
	});
	test("caps a big sell at man * maxFraction (SOL reserve is irrelevant)", () => {
		expect(clampToInventory("sell", 5000, { man: 1000, sol: 0 }, opts)).toBe(500);
	});
	test("sell is 0 with no MAN", () => {
		expect(clampToInventory("sell", 10, { man: 0, sol: 5 }, opts)).toBe(0);
	});
	test("never returns negative or NaN", () => {
		for (const dir of ["buy", "sell"] as const) {
			const v = clampToInventory(dir, 3, { man: 0, sol: 0 }, opts);
			expect(v).toBeGreaterThanOrEqual(0);
			expect(Number.isNaN(v)).toBe(false);
		}
	});
});

describe("allocate", () => {
	test("splits across wallets and sums to the total when capacity allows", () => {
		const parts = allocate(10, [8, 8]);
		expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(10, 10);
	});
	test("no wallet is asked to exceed its capacity", () => {
		const caps = [3, 20];
		const parts = allocate(15, caps);
		parts.forEach((p, i) => expect(p).toBeLessThanOrEqual(caps[i] + 1e-12));
		expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(15, 10);
	});
	test("if total exceeds combined capacity, everyone maxes out", () => {
		const parts = allocate(100, [3, 4]);
		expect(parts[0]).toBeCloseTo(3, 10);
		expect(parts[1]).toBeCloseTo(4, 10);
	});
	test("a wallet with zero capacity gets zero", () => {
		expect(allocate(5, [0, 10])).toEqual([0, 5]);
	});
	test("zero total -> all zeros", () => {
		expect(allocate(0, [5, 5])).toEqual([0, 0]);
	});
	test("returns one entry per wallet, never negative", () => {
		const parts = allocate(7, [2, 9, 1]);
		expect(parts).toHaveLength(3);
		parts.forEach((p) => expect(p).toBeGreaterThanOrEqual(0));
	});
});