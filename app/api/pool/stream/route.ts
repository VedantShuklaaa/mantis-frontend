import type { NextRequest } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";

/*
 * Same-origin event stream for live pool updates.
 *
 * The JSON-RPC proxy is POST-only and has no WebSocket endpoint, so the
 * upstream websocket is held here, server-side (where `RPC_URL` lives), and
 * forwarded to the browser as Server-Sent Events. The client reconnects on
 * drop and backfills any missed signatures from its last cursor.
 */

const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
const HEARTBEAT_MS = 15_000;
const CLIENT_RETRY_MS = 10_000;

function upstreamRpc(): string {
	return (
		process.env.RPC_URL?.trim() ||
		process.env.NEXT_PUBLIC_RPC_URL?.trim() ||
		PUBLIC_DEVNET_RPC
	);
}

function upstreamWs(rpc: string): string {
	const configured = process.env.RPC_WS_URL?.trim();
	if (configured) return configured;

	return rpc.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
}

function parseKey(value: string | null): PublicKey | null {
	if (!value) return null;
	try {
		return new PublicKey(value);
	} catch {
		return null;
	}
}

/* SPL token account layout: amount is a little-endian u64 at offset 64. */
function tokenAmount(data: Uint8Array): string | null {
	if (data.byteLength < 72) return null;
	try {
		const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		const low = BigInt(view.getUint32(64, true));
		const high = BigInt(view.getUint32(68, true));
		return ((high << 32n) | low).toString();
	} catch {
		return null;
	}
}

export async function GET(request: NextRequest) {
	const sol = parseKey(request.nextUrl.searchParams.get("sol"));
	const man = parseKey(request.nextUrl.searchParams.get("man"));
	if (!sol || !man) {
		return Response.json({ error: "Invalid vault address." }, { status: 400 });
	}

	const rpc = upstreamRpc();
	const connection = new Connection(rpc, {
		commitment: "confirmed",
		wsEndpoint: upstreamWs(rpc),
	});

	const encoder = new TextEncoder();
	const unsubscribers: Array<() => void> = [];
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	let closed = false;

	const close = () => {
		if (closed) return;
		closed = true;
		if (heartbeat) clearInterval(heartbeat);
		for (const stop of unsubscribers.splice(0)) stop();
	};

	const stop = () => {
		close();
		try {
			controller?.close();
		} catch {
			// Already closed by the client.
		}
	};

	const track = (cleanup: () => void) => {
		if (closed) cleanup();
		else unsubscribers.push(cleanup);
	};

	const stream = new ReadableStream<Uint8Array>({
		start(next) {
			controller = next;

			const send = (event: string, data: unknown) => {
				if (closed) return;
				try {
					next.enqueue(
						encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
					);
				} catch {
					stop();
				}
			};

			// Tell EventSource how long to wait before reconnecting.
			next.enqueue(encoder.encode(`retry: ${CLIENT_RETRY_MS}\n\n`));
			heartbeat = setInterval(() => {
				if (closed) return;
				try {
					next.enqueue(encoder.encode(": keep-alive\n\n"));
				} catch {
					stop();
				}
			}, HEARTBEAT_MS);

			send("ready", {});

			try {
				const logsId = connection.onLogs(
					sol,
					(logs) => {
						send("logs", {
							signature: logs.signature,
							err: Boolean(logs.err),
						});
					},
					"confirmed",
				);
				track(() => void connection.removeOnLogsListener(logsId));
			} catch {
				stop();
				return;
			}

			const watch = (vault: PublicKey, name: "sol" | "man") => {
				try {
					const id = connection.onAccountChange(
						vault,
						(account) => {
							const amount = tokenAmount(account.data);
							if (amount !== null) send("account", { vault: name, amount });
						},
						"confirmed",
					);
					track(() => void connection.removeAccountChangeListener(id));
				} catch {
					stop();
				}
			};

			watch(sol, "sol");
			watch(man, "man");
		},
		cancel() {
			close();
		},
	});

	request.signal.addEventListener("abort", stop);

	return new Response(stream, {
		headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		},
	});
}
