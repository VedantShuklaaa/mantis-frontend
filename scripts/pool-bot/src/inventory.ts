import type { Dir } from "./amm";

export type Wallet = { man: number; sol: number };
export type ClampOptions = { solReserve: number; maxFraction: number };

export const DEFAULT_CLAMP: ClampOptions = { solReserve: 0.05, maxFraction: 0.9 };

/** The most this wallet may spend on a trade (keeps a SOL fee reserve). */
export function clampToInventory(
	dir: Dir,
	wanted: number,
	wallet: Wallet,
	opts: ClampOptions = DEFAULT_CLAMP,
): number {
	const cap =
		dir === "buy"
			? Math.max(0, wallet.sol - opts.solReserve) * opts.maxFraction
			: Math.max(0, wallet.man) * opts.maxFraction;
	return Math.max(0, Math.min(wanted, cap));
}

/** Split `total` across wallets, proportionally to what's left of each capacity. */
export function allocate(total: number, capacities: number[]): number[] {
	const out = capacities.map(() => 0);
	let remaining = Math.min(
		Math.max(0, total),
		capacities.reduce((a, b) => a + Math.max(0, b), 0),
	);
	let open = capacities.map((_, i) => i).filter((i) => capacities[i] > 0);

	while (remaining > 1e-12 && open.length > 0) {
		const share = remaining / open.length;
		const still: number[] = [];
		for (const i of open) {
			const take = Math.min(share, capacities[i] - out[i]);
			out[i] += take;
			remaining -= take;
			if (capacities[i] - out[i] > 1e-12) still.push(i);
		}
		open = still;
	}
	return out;
}