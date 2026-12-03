# Pool activity bot

A devnet demo script that keeps the MAN/SOL pool chart moving. Every 6–15 s it
reads the pool, takes the next target price from a seeded random walk, works out
the swap that lands on it, and sends that swap from two wallets at once.

This is **devnet only** (the program ID and mints come from
`lib/amm/constants.ts`). It is not part of the Next.js app and is excluded from
the app's type-check and build.

## Safety

- Keypairs default to `scripts/pool-bot/keys/`, which is git-ignored. Never
  commit keypair JSON, and never point this at mainnet.
- `DRY_RUN=1` reads the pool and logs the intended swaps (amounts, `minOut`,
  wSOL top-ups) without sending anything. Use it first.

## Wallets

Create two keypair files (the standard Solana CLI 64-byte JSON format):

```bash
mkdir -p scripts/pool-bot/keys
solana-keygen new -o scripts/pool-bot/keys/a.json
solana-keygen new -o scripts/pool-bot/keys/b.json
```

Fund each wallet on devnet with:

- **SOL** for the buy side and transaction fees. The startup log prints how much
  the full price band needs (it scales with the pool, not with your balance);
  the bot also keeps a 0.05 SOL fee reserve per wallet.
- **MAN** for the sell side. Transfer the token to each wallet's MAN ATA on
  devnet (the ATA is created by the bot on startup).

The bot never unwraps wSOL: sale proceeds stay wrapped and are spent directly by
later buys.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `RPC_URL` | devnet public RPC | A dedicated devnet endpoint is strongly advised; the confirm loop polls a few times per second. |
| `KEYPAIR_A` | `scripts/pool-bot/keys/a.json` | Path to wallet A's keypair JSON. |
| `KEYPAIR_B` | `scripts/pool-bot/keys/b.json` | Path to wallet B's keypair JSON. |
| `SEED` | `Date.now() % 1_000_000` | Makes the target-price path reproducible. |
| `DRY_RUN` | off | Set to `1` to log intended swaps without sending. |

Relative paths are resolved from the directory you run from, so run from the
repo root.

## Run

```bash
# inspect only
DRY_RUN=1 bun scripts/pool-bot/src/bot.ts

# send swaps
RPC_URL=https://your-devnet-endpoint bun scripts/pool-bot/src/bot.ts
```

Stop with Ctrl-C; the bot finishes the current tick and exits instead of waiting
out the inter-tick sleep. Transient RPC failures back off 15 s, 30 s, then 60 s
between attempts.

## Tests and type-check

```bash
bun test scripts/pool-bot
npx tsc -p scripts/pool-bot --noEmit
```

The pure tick planning lives in `src/plan.ts` so it can be tested without an RPC.
