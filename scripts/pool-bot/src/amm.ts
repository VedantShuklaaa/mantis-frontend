// Pure constant-product math in human units (MAN and SOL as plain numbers).
// Mirrors the on-chain program: fee is taken from the input, the full input
// is added to the reserve, and the output comes from the net-of-fee input.

export type Reserves = { man: number; sol: number };
export type Dir = "buy" | "sell"; // buy = pay SOL get MAN (price up), sell = pay MAN get SOL (price down)

/** SOL per 1 MAN. */
export const price = (r: Reserves): number => r.sol / r.man;

export function swapOut(
	r: Reserves,
	dir: Dir,
	amountIn: number,
	feeBps: number,
): { amountOut: number; next: Reserves } {
	const net = amountIn * (1 - feeBps / 10_000);
	if (dir === "buy") {
		const amountOut = (r.man * net) / (r.sol + net);
		return { amountOut, next: { man: r.man - amountOut, sol: r.sol + amountIn } };
	}
	const amountOut = (r.sol * net) / (r.man + net);
	return { amountOut, next: { man: r.man + amountIn, sol: r.sol - amountOut } };
}

/**
 * The swap (direction + input amount) that moves the pool's price onto
 * `target`. Returns null if the pool is already within 0.05% of it.
 * Price is monotonic in the input amount, so a bisection search is enough.
 */
export function tradeToPrice(
	r: Reserves,
	target: number,
	feeBps: number,
): { dir: Dir; amountIn: number } | null {
	const current = price(r);
	if (!(target > 0) || Math.abs(target / current - 1) < 0.0005) return null;

	const dir: Dir = target > current ? "buy" : "sell";
	let lo = 0;
	let hi = (dir === "buy" ? r.sol : r.man) * 1_000;

	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		const p = price(swapOut(r, dir, mid, feeBps).next);
		const tooFar = dir === "buy" ? p > target : p < target;
		if (tooFar) hi = mid;
		else lo = mid;
	}
	return { dir, amountIn: (lo + hi) / 2 };
}