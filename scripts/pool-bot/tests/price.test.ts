import { describe, expect, test } from "bun:test";
import { createPathGenerator } from "../src/price";

// createPathGenerator({ seed, startPrice, maxStepPct?, floor?, ceil? }) -> { next(): number }
// Each next() is the target price for the next tick.
const MAX_STEP = 0.03;
const START = 0.0005;
const N = 2000;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function run(seed: number, n = N, extra: object = {}) {
	const g = createPathGenerator({ seed, startPrice: START, maxStepPct: MAX_STEP, ...extra });
	return Array.from({ length: n }, () => g.next());
}

describe("determinism", () => {
	test("same seed -> identical path", () => {
		expect(run(42, 300)).toEqual(run(42, 300));
	});
	test("different seed -> different path", () => {
		expect(run(42, 300)).not.toEqual(run(43, 300));
	});
});

describe("validity", () => {
	test.each(SEEDS)("seed %p: every price is positive and finite", (seed) => {
		for (const p of run(seed)) {
			expect(Number.isFinite(p)).toBe(true);
			expect(p).toBeGreaterThan(0);
		}
	});

	test.each(SEEDS)("seed %p: no tick moves more than maxStepPct", (seed) => {
		const path = [START, ...run(seed)];
		for (let i = 1; i < path.length; i++) {
			expect(Math.abs(path[i] / path[i - 1] - 1)).toBeLessThanOrEqual(MAX_STEP + 1e-9);
		}
	});

	test.each(SEEDS)("seed %p: floor/ceil do not break the per-tick cap", (seed) => {
		const floor = START * 0.6;
		const ceil = START * 1.6;
		const g = createPathGenerator({
			seed,
			startPrice: START,
			maxStepPct: MAX_STEP,
			floor,
			ceil,
		});
		let prev = START;
		for (let i = 0; i < N; i++) {
			const p = g.next();
			expect(Math.abs(p / prev - 1)).toBeLessThanOrEqual(MAX_STEP + 1e-9);
			prev = p;
		}
	});

	test("floor and ceil are respected", () => {
		const floor = START * 0.5;
		const ceil = START * 3;
		for (const seed of SEEDS) {
			for (const p of run(seed, N, { floor, ceil })) {
				expect(p).toBeGreaterThanOrEqual(floor - 1e-15);
				expect(p).toBeLessThanOrEqual(ceil + 1e-15);
			}
		}
	});
});

describe("the chart actually looks alive", () => {
	// A "breakout" = a tick that beats every price in the previous WINDOW ticks
	// (new local high) or undercuts all of them (new local low).
	const WINDOW = 200;
	function breakouts(path: number[]) {
		let highs = 0;
		let lows = 0;
		for (let i = WINDOW; i < path.length; i++) {
			const win = path.slice(i - WINDOW, i);
			if (path[i] > Math.max(...win)) highs++;
			if (path[i] < Math.min(...win)) lows++;
		}
		return { highs, lows };
	}

	test.each(SEEDS)("seed %p: keeps breaking out to new highs AND new lows", (seed) => {
		const { highs, lows } = breakouts(run(seed));
		expect(highs).toBeGreaterThanOrEqual(3);
		expect(lows).toBeGreaterThanOrEqual(3);
	});

	test.each(SEEDS)("seed %p: is not stuck in a flat band (max/min >= 1.3)", (seed) => {
		const path = run(seed);
		expect(Math.max(...path) / Math.min(...path)).toBeGreaterThanOrEqual(1.3);
	});

	test.each(SEEDS)("seed %p: has at least one big candle (a tick > 1%)", (seed) => {
		const path = [START, ...run(seed)];
		let biggest = 0;
		for (let i = 1; i < path.length; i++) biggest = Math.max(biggest, Math.abs(path[i] / path[i - 1] - 1));
		expect(biggest).toBeGreaterThan(0.01);
	});

	test.each(SEEDS)("seed %p: goes both up and down (neither side < 30% of ticks)", (seed) => {
		const path = [START, ...run(seed)];
		let up = 0;
		for (let i = 1; i < path.length; i++) if (path[i] > path[i - 1]) up++;
		const frac = up / (path.length - 1);
		expect(frac).toBeGreaterThan(0.3);
		expect(frac).toBeLessThan(0.7);
	});
});