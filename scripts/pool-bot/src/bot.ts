/**
 * Mantis pool activity bot (devnet demo).
 *
 * Every tick: read the pool, take the next target price from the generator,
 * work out the swap that lands on it, split that swap across all loaded
 * wallets and send every transaction at the same moment.
 *
 * Run:  bun scripts/pool-bot/src/bot.ts
 * Env:  RPC_URL (devnet, a dedicated endpoint is strongly advised)
 *       KEYS_DIR               folder of Solana keypair JSON files, one wallet per file
 *       SEED (optional)        makes the price path reproducible
 *       DRY_RUN=1 (optional)   log the intended swaps, send nothing
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BN } from "@coral-xyz/anchor";
import {
	TOKEN_PROGRAM_ID,
	createAssociatedTokenAccountIdempotentInstruction,
	createSyncNativeInstruction,
	getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
	Connection,
	Keypair,
	SystemProgram,
	Transaction,
	clusterApiUrl,
	type PublicKey,
	type TransactionInstruction,
} from "@solana/web3.js";
import {
	FALLBACK_FEE_BPS,
	MAN_DECIMALS,
	MAN_MINT,
	MINT_A,
	MINT_B,
	SOL_DECIMALS,
	WSOL_MINT,
	aToB,
} from "../../../lib/amm/constants";
import { authorityPda, poolPda, vaultPda } from "../../../lib/amm/pda";
import { readProgram } from "../../../lib/amm/program";
import { confirmSignature } from "../../../lib/confirmSignature";
import { price, type Reserves } from "./amm";
import {
	isAccountNotFoundError,
	payDecimals,
	planTick,
	type SwapLeg,
} from "./plan";
import { createPathGenerator } from "./price";

// ---- knobs ---------------------------------------------------------------
const TICK_MIN_MS = 6_000;
const TICK_MAX_MS = 15_000;
const MAX_STEP_PCT = 0.03; // max price move per tick
const FLOOR_MULT = 0.95; // price band relative to the price at startup
const CEIL_MULT = 1.15; // wider band = more wallet funding needed (see the startup log)
const SLIPPAGE_BPS = 500; // all wallets hit the pool back to back, so be generous
const CLAMP = { solReserve: 0.05, maxFraction: 0.8 }; // SOL kept for fees, share of balance per trade
const DRY_RUN = process.env.DRY_RUN === "1"; // log intended swaps, send nothing
// --------------------------------------------------------------------------

const connection = new Connection(process.env.RPC_URL || clusterApiUrl("devnet"), "confirmed");
const program = readProgram(connection);

const POOL = poolPda(MINT_A, MINT_B);
const AUTHORITY = authorityPda(POOL);
const VAULT_A = vaultPda(POOL, MINT_A);
const VAULT_B = vaultPda(POOL, MINT_B);

type Bot = {
	name: string;
	kp: Keypair;
	tokenA: ReturnType<typeof ataFor>;
	tokenB: ReturnType<typeof ataFor>;
	wsol: ReturnType<typeof ataFor>;
	man: ReturnType<typeof ataFor>;
};

function ataFor(mint: typeof MAN_MINT, owner: Keypair["publicKey"]) {
	return getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
}

function loadKeypair(path: string): Keypair {
	return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

function makeBot(name: string, path: string): Bot {
	const kp = loadKeypair(path);
	const owner = kp.publicKey;
	return {
		name,
		kp,
		tokenA: ataFor(MINT_A, owner),
		tokenB: ataFor(MINT_B, owner),
		wsol: ataFor(WSOL_MINT, owner),
		man: ataFor(MAN_MINT, owner),
	};
}

function loadBots(dir: string): Bot[] {
	const files = readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort(); // stable order, so walletIndex means the same wallet every run
	if (files.length === 0) throw new Error(`No keypair .json files found in ${dir}`);

	const bots = files.map((f) => makeBot(basename(f, ".json"), join(dir, f)));

	const keys = new Set(bots.map((b) => b.kp.publicKey.toBase58()));
	if (keys.size !== bots.length) throw new Error(`Duplicate keypairs in ${dir}`);

	return bots;
}

let wakeSleep: (() => void) | null = null;
const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			wakeSleep = null;
			resolve();
		}
		wakeSleep = done;
	});
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function tokenBalance(
	address: PublicKey,
	opts: { allowMissing: boolean },
): Promise<bigint> {
	try {
		return BigInt((await connection.getTokenAccountBalance(address)).value.amount);
	} catch (e) {
		// A wallet's ATAs may legitimately not exist yet; a missing pool vault is
		// a real error. Anything else (rate limit, timeout) must reach the back-off.
		if (opts.allowMissing && isAccountNotFoundError(e)) return 0n;
		throw e;
	}
}

async function readPool() {
	const [account, balA, balB] = await Promise.all([
		program.account.pool.fetchNullable(POOL),
		tokenBalance(VAULT_A, { allowMissing: false }),
		tokenBalance(VAULT_B, { allowMissing: false }),
	]);
	if (!account) throw new Error("Pool account not found on this cluster.");

	const [solRaw, manRaw] = MINT_A.equals(WSOL_MINT) ? [balA, balB] : [balB, balA];
	const feeBps = (account as unknown as { feeBps?: number }).feeBps ?? FALLBACK_FEE_BPS;

	return {
		solRaw,
		manRaw,
		feeBps,
		reserves: {
			man: Number(manRaw) / 10 ** MAN_DECIMALS,
			sol: Number(solRaw) / 10 ** SOL_DECIMALS,
		} satisfies Reserves,
	};
}

async function readWallet(b: Bot) {
	const [native, wsol, man] = await Promise.all([
		connection.getBalance(b.kp.publicKey),
		tokenBalance(b.wsol, { allowMissing: true }),
		tokenBalance(b.man, { allowMissing: true }),
	]);
	const nativeRaw = BigInt(native);
	return {
		nativeRaw,
		wsolRaw: wsol,
		// native SOL and wrapped SOL are both spendable on a buy (we wrap on demand)
		human: {
			sol: Number(nativeRaw + wsol) / 10 ** SOL_DECIMALS,
			man: Number(man) / 10 ** MAN_DECIMALS,
		},
	};
}

async function setup(bots: Bot[]) {
	for (const b of bots) {
		const owner = b.kp.publicKey;
		const ixs = [
			createAssociatedTokenAccountIdempotentInstruction(owner, b.tokenA, owner, MINT_A),
			createAssociatedTokenAccountIdempotentInstruction(owner, b.tokenB, owner, MINT_B),
		];
		if (DRY_RUN) {
			log(`[dry-run] ${b.name} ${owner.toBase58()} (token accounts not created)`);
			continue;
		}
		await sendTx(b, ixs, await connection.getLatestBlockhash("confirmed"));
		log(`${b.name} ready: ${owner.toBase58()}`);
	}
}

async function sendTx(
	b: Bot,
	ixs: TransactionInstruction[],
	bh: { blockhash: string; lastValidBlockHeight: number },
): Promise<string> {
	const tx = new Transaction().add(...ixs);
	tx.feePayer = b.kp.publicKey;
	tx.recentBlockhash = bh.blockhash;
	tx.sign(b.kp);
	const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
	await confirmSignature(connection, sig, { lastValidBlockHeight: bh.lastValidBlockHeight });
	return sig;
}

async function swapFor(
	b: Bot,
	leg: SwapLeg,
	bh: { blockhash: string; lastValidBlockHeight: number },
): Promise<string> {
	const owner = b.kp.publicKey;
	const ixs: TransactionInstruction[] = [];

	if (leg.wrapLamports > 0n) {
		// top up the wSOL account from native SOL
		ixs.push(
			SystemProgram.transfer({
				fromPubkey: owner,
				toPubkey: b.wsol,
				lamports: Number(leg.wrapLamports),
			}),
			createSyncNativeInstruction(b.wsol),
		);
	}

	ixs.push(
		await program.methods
			.swap(
				new BN(leg.amountInRaw.toString()),
				new BN(leg.minOutRaw.toString()),
				aToB(leg.dir === "buy" ? WSOL_MINT : MAN_MINT),
			)
			.accounts({
				user: owner,
				pool: POOL,
				poolAuthority: AUTHORITY,
				vaultA: VAULT_A,
				vaultB: VAULT_B,
				userTokenA: b.tokenA,
				userTokenB: b.tokenB,
				tokenProgram: TOKEN_PROGRAM_ID,
			} as never)
			.instruction(),
	);

	return sendTx(b, ixs, bh);
}

async function main() {
	const bots = loadBots(process.env.KEYS_DIR ?? "scripts/pool-bot/keys");
	await setup(bots);

	const start = await readPool();
	const startPrice = price(start.reserves);
	const seed = Number(process.env.SEED ?? Date.now() % 1_000_000);
	const gen = createPathGenerator({
		seed,
		startPrice,
		maxStepPct: MAX_STEP_PCT,
		floor: startPrice * FLOOR_MULT,
		ceil: startPrice * CEIL_MULT,
	});
	log(`start price ${startPrice.toPrecision(5)} SOL/MAN, seed ${seed}, band x${FLOOR_MULT}..x${CEIL_MULT}`);
	log(`pool: ${start.reserves.man.toFixed(2)} MAN / ${start.reserves.sol.toFixed(4)} SOL, fee ${start.feeBps} bps`);

	// Rough funding needed to travel the whole band: SOL to push up to the ceiling,
	// MAN to push down to the floor (constant product: reserves scale by sqrt of the price ratio).
	const needSol = start.reserves.sol * (Math.sqrt(CEIL_MULT) - 1);
	const needMan = start.reserves.man * (1 / Math.sqrt(FLOOR_MULT) - 1);
	const have = await Promise.all(bots.map(readWallet));
	log(
		`band needs ~${needSol.toFixed(2)} SOL (up) and ~${needMan.toFixed(0)} MAN (down); ` +
		`wallets hold ${have.reduce((a, w) => a + w.human.sol, 0).toFixed(2)} SOL, ${have.reduce((a, w) => a + w.human.man, 0).toFixed(0)} MAN`,
	);

	let running = true;
	const stop = () => {
		running = false;
		log("stopping after this tick...");
		wakeSleep?.(); // cut a pending sleep short
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

	let n = 0;
	let failures = 0;
	while (running) {
		n++;
		try {
			await tick(n, bots, gen);
			failures = 0;
		} catch (e) {
			failures++;
			const backoff = Math.min(60_000, 15_000 * 2 ** Math.min(failures - 1, 2));
			log(
				`tick ${n} failed (${failures} in a row):`,
				e instanceof Error ? e.message : e,
				`— backing off ${backoff / 1000}s`,
			);
			if (!running) break;
			await sleep(backoff);
			continue;
		}
		if (!running) break;
		await sleep(rand(TICK_MIN_MS, TICK_MAX_MS));
	}
}

async function tick(n: number, bots: Bot[], gen: ReturnType<typeof createPathGenerator>) {
	const pool = await readPool();
	const current = price(pool.reserves);

	// Never ask for more than ~2 ticks' worth of movement, even if the pool drifted.
	const raw = gen.next();
	const target = Math.min(current * (1 + MAX_STEP_PCT * 2), Math.max(current * (1 - MAX_STEP_PCT * 2), raw));

	const wallets = await Promise.all(bots.map(readWallet));
	const plan = planTick({
		reserves: pool.reserves,
		pool: { solRaw: pool.solRaw, manRaw: pool.manRaw },
		target,
		feeBps: pool.feeBps,
		wallets,
		slippageBps: SLIPPAGE_BPS,
		clamp: CLAMP,
	});
	if (!plan) return log(`#${n} on target (${current.toPrecision(5)})`);
	if (plan.legs.length === 0) {
		return log(`#${n} want ${plan.dir} but no wallet has the inventory, skipping`);
	}

	if (DRY_RUN) {
		const detail = plan.legs.map((leg) => {
			const b = bots[leg.walletIndex];
			const human = Number(leg.amountInRaw) / 10 ** payDecimals(leg.dir);
			const wrap = leg.wrapLamports > 0n ? ` wrap=${leg.wrapLamports} lamports` : "";
			return `${b.name} ${leg.dir} in=${human.toPrecision(4)} (${leg.amountInRaw}) minOut=${leg.minOutRaw}${wrap}`;
		});
		return log(
			`#${n} [dry-run] ${plan.dir} ${plan.totalHuman.toPrecision(4)} ${current.toPrecision(5)} -> ${target.toPrecision(5)} | ${detail.join(" | ")}`,
		);
	}

	const bh = await connection.getLatestBlockhash("confirmed");
	const jobs = plan.legs.map((leg) => {
		const b = bots[leg.walletIndex];
		return swapFor(b, leg, bh).then(
			(sig) => `${b.name} ok ${sig.slice(0, 8)}`,
			(e) => `${b.name} FAILED ${e instanceof Error ? e.message : e}`,
		);
	});

	const results = await Promise.all(jobs); // all swaps go out together
	log(
		`#${n} ${plan.dir} ${plan.totalHuman.toPrecision(4)} ${current.toPrecision(5)} -> ${target.toPrecision(5)} | ${results.join(" | ")}`,
	);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});