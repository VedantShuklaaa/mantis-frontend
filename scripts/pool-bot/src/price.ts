// Seeded target-price generator: log-price random walk with regimes
// (drift + volatility that switch every 30-150 ticks), occasional spikes,
// a per-tick cap, and optional floor/ceil with a soft push back from the edges.

export type PathOptions = {
	seed: number;
	startPrice: number;
	maxStepPct?: number; // max relative move per tick, default 3%
	floor?: number;
	ceil?: number;
};

function mulberry32(seed: number): () => number {
	let a = seed | 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const gauss = (rnd: () => number) =>
	Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

export function createPathGenerator(o: PathOptions) {
	const rnd = mulberry32(o.seed);
	const cap = o.maxStepPct ?? 0.03;
	let p = o.startPrice;
	let ticksLeft = 0;
	let drift = 0;
	let vol = 0.005;

	return {
		next(): number {
			if (ticksLeft <= 0) {
				ticksLeft = 30 + Math.floor(rnd() * 120);
				drift = (rnd() - 0.5) * 0.006;
				vol = 0.004 + rnd() * 0.01;
			}
			ticksLeft--;

			let step = drift + vol * gauss(rnd);
			if (rnd() < 0.01) step += (rnd() < 0.5 ? -1 : 1) * 0.025; // spike

			if (o.floor !== undefined && o.ceil !== undefined) {
				const t = Math.log(p / o.floor) / Math.log(o.ceil / o.floor);
				if (t > 0.85) step -= (0.004 * (t - 0.85)) / 0.15;
				else if (t < 0.15) step += (0.004 * (0.15 - t)) / 0.15;
			}

			step = Math.max(-cap, Math.min(cap, step));
			let next = p * Math.exp(step);
			next = Math.max(p * (1 - cap), Math.min(p * (1 + cap), next));
			if (o.floor !== undefined) next = Math.max(next, o.floor);
			if (o.ceil !== undefined) next = Math.min(next, o.ceil);

			p = next;
			return p;
		},
	};
}