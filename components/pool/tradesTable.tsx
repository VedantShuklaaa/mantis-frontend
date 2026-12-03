"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { motion } from "framer-motion";
import { ArrowDownRight, ArrowUpRight, ExternalLink } from "lucide-react";
import { usePoolData } from "@/app/providers";
import { useTrades } from "@/hooks/useTrades";
import {
	formatNumber,
	formatPrice,
	shortKey,
	solscanAccount,
	solscanTx,
} from "@/lib/amm/format";

function timeAgo(nowMs: number, unixSeconds: number): string {
	const seconds = Math.max(0, Math.floor(nowMs / 1_000 - unixSeconds));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
	return `${Math.floor(seconds / 86_400)}d ago`;
}

const HEAD = "px-4 py-2 font-medium";

export default function TradesTable() {
	const { pool } = usePoolData();
	const { publicKey } = useWallet();
	const { trades, loading, error } = useTrades(pool);
	const me = publicKey?.toBase58() ?? null;

	// Tick once a second so the "Ns ago" column stays live.
	// null until mounted, so prerender never reads the clock.
	const [now, setNow] = useState<number | null>(null);
	useEffect(() => {
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, []);

	// Rows already on screen when the list first filled don't animate in;
	// anything that arrives afterwards does.
	const baseline = useRef<Set<string> | null>(null);
	if (baseline.current === null && trades.length > 0) {
		baseline.current = new Set(trades.map((trade) => trade.signature));
	}

	if (loading && trades.length === 0) {
		return (
			<div className="space-y-2 p-4" aria-label="Loading trades">
				{[0, 1, 2, 3, 4].map((item) => (
					<div
						key={item}
						className="h-9 animate-pulse rounded-lg bg-black/[0.05]"
					/>
				))}
			</div>
		);
	}

	if (error && trades.length === 0) {
		return (
			<p className="px-4 py-10 text-center text-xs text-pool-muted">{error}</p>
		);
	}

	if (trades.length === 0) {
		return (
			<p className="px-4 py-10 text-center text-xs text-pool-muted">
				No trades yet.
			</p>
		);
	}

	return (
		<div className="max-h-[420px] overflow-auto">
			<table className="w-full min-w-[680px] text-left text-xs">
				<thead className="sticky top-0 z-10 bg-pool-panel">
					<tr className="border-b border-pool-border text-[10px] uppercase tracking-wide text-pool-muted">
						<th className={HEAD}>Date</th>
						<th className={HEAD}>Type</th>
						<th className={`${HEAD} text-right`}>MAN</th>
						<th className={`${HEAD} text-right`}>SOL</th>
						<th className={`${HEAD} text-right`}>Price (SOL)</th>
						<th className={HEAD}>Trader</th>
						<th className={`${HEAD} text-right`}>Txn</th>
					</tr>
				</thead>
				<tbody>
					{trades.map((trade) => {
						const buy = trade.side === "buy";
						const mine = me !== null && trade.trader === me;
						const fresh =
							baseline.current !== null &&
							!baseline.current.has(trade.signature);
						const tone = buy ? "text-pool-accent" : "text-pool-danger";

						return (
							<motion.tr
								key={trade.signature}
								initial={fresh ? { opacity: 0 } : false}
								animate={{ opacity: 1 }}
								transition={{ duration: 0.25, ease: "easeOut" }}
								className={`border-b border-pool-border/60 last:border-0 ${mine
									? "bg-pool-accent/10 shadow-[inset_3px_0_0_0_var(--color-pool-accent)] hover:bg-pool-accent/15"
									: "hover:bg-black/[0.03]"
									}`}
							>
								<td
									className="whitespace-nowrap px-4 py-2.5 font-mono text-pool-muted"
									title={new Date(trade.time * 1_000).toLocaleString()}
								>
									{now === null ? "–" : timeAgo(now, trade.time)}
								</td>
								<td className={`px-4 py-2.5 font-medium ${tone}`}>
									<span className="inline-flex items-center gap-1">
										{buy ? (
											<ArrowUpRight className="size-3.5" />
										) : (
											<ArrowDownRight className="size-3.5" />
										)}
										{buy ? "Buy" : "Sell"}
									</span>
								</td>
								<td className={`px-4 py-2.5 text-right font-mono ${tone}`}>
									{formatNumber(trade.man, 2)}
								</td>
								<td className={`px-4 py-2.5 text-right font-mono ${tone}`}>
									{formatNumber(trade.sol, 4)}
								</td>
								<td className={`px-4 py-2.5 text-right font-mono ${tone}`}>
									{formatPrice(trade.price, 8)}
								</td>
								<td className="px-4 py-2.5">
									<span className="inline-flex items-center gap-1.5">
										<a
											href={solscanAccount(trade.trader)}
											target="_blank"
											rel="noreferrer"
											className="font-mono text-pool-muted hover:text-pool-text hover:underline"
										>
											{shortKey(trade.trader, 4)}
										</a>
										{mine ? (
											<span className="rounded-full bg-pool-accent px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-pool-bg">
												You
											</span>
										) : null}
									</span>
								</td>
								<td className="px-4 py-2.5 text-right">
									<a
										href={solscanTx(trade.signature)}
										target="_blank"
										rel="noreferrer"
										aria-label="View transaction on Solscan"
										className="inline-flex text-pool-muted hover:text-pool-accent"
									>
										<ExternalLink className="size-3.5" />
									</a>
								</td>
							</motion.tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}