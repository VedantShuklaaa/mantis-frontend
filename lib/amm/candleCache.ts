/*
 * Candle samples are cached in localStorage so the chart can paint on a
 * return visit before any RPC round-trip. `cursor` is the newest vault
 * signature already looked at, so the next sync can ask the RPC for just the
 * newer ones, and `complete` records that no older vault history exists.
 */

export type Sample = {
	signature: string;
	/** Unix seconds. */
	t: number;
	/** Price in SOL per MAN. */
	price: number;
	solVolume: number;
};

export type SampleCache = {
	cursor: string | null;
	samples: Sample[];
	complete: boolean;
};

const VERSION = 1;
const MAX_SAMPLES = 1500;

export const sampleCacheKey = (historyKey: string) =>
	`mantis:pool.samples:v${VERSION}:${historyKey}`;

function isSample(value: unknown): value is Sample {
	if (typeof value !== "object" || value === null) return false;
	const sample = value as Record<string, unknown>;

	return (
		typeof sample.signature === "string" &&
		typeof sample.t === "number" &&
		Number.isFinite(sample.t) &&
		typeof sample.price === "number" &&
		Number.isFinite(sample.price) &&
		sample.price > 0 &&
		typeof sample.solVolume === "number" &&
		Number.isFinite(sample.solVolume)
	);
}

export function readSampleCache(key: string): SampleCache | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.localStorage.getItem(key);
		if (!raw) return null;

		const parsed = JSON.parse(raw) as {
			cursor?: unknown;
			samples?: unknown;
			complete?: unknown;
		};
		if (!(parsed.cursor === null || typeof parsed.cursor === "string")) {
			return null;
		}
		if (!Array.isArray(parsed.samples)) return null;

		const samples = parsed.samples
			.filter(isSample)
			.sort((a, b) => a.t - b.t)
			.slice(-MAX_SAMPLES);

		if (samples.length === 0) return null;

		return {
			cursor: parsed.cursor ?? null,
			samples,
			complete: parsed.complete === true,
		};
	} catch {
		return null;
	}
}

export function writeSampleCache(key: string, cache: SampleCache) {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(
			key,
			JSON.stringify({
				cursor: cache.cursor,
				samples: cache.samples.slice(-MAX_SAMPLES),
				complete: cache.complete,
			}),
		);
	} catch {
		// Storage can be full or unavailable (private mode); the chart still works.
	}
}

/** Newest-last, de-duplicated by signature, pruned to `cutoff` and `max`. */
export function mergeSamples(
	existing: Sample[],
	incoming: Sample[],
	cutoff: number,
	max: number = MAX_SAMPLES,
): Sample[] {
	const bySignature = new Map<string, Sample>();

	for (const sample of existing) {
		if (sample.t >= cutoff) bySignature.set(sample.signature, sample);
	}
	for (const sample of incoming) {
		if (sample.t >= cutoff) bySignature.set(sample.signature, sample);
	}

	return [...bySignature.values()].sort((a, b) => a.t - b.t).slice(-max);
}
