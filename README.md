# 402scrape MCP server

[![402scrape-mcp MCP server](https://glama.ai/mcp/servers/redsoukas/402scrape-mcp/badges/score.svg)](https://glama.ai/mcp/servers/redsoukas/402scrape-mcp)

Fetch any public webpage and get back clean, agent-ready Markdown, plain text, or structured JSON — stripped of navigation, ads, and boilerplate — or crawl a whole docs site into Markdown, one entry per page. Also crypto prices computed from on-chain DEX pools, Base wallet analytics (ETH and token balances valued in USD, every token transfer with fake tokens flagged and USDC transfers screened for address poisoning — lookalike addresses, planted zero-value transfers, dust — plus, on request, the wallet's history and age), a pre-payment check of whether an address is safe to pay (including OFAC sanctions screening), and a check of whether a Base token is safe to buy (a simulated buy and sell catches honeypots and taxes). Paid per call via the [x402](https://github.com/coinbase/x402) protocol (USDC on Base), from your own wallet. No API key, no signup — and without a wallet it runs on the free tier (10 calls a day), so you can try it first.

## Setup

**Just trying it?** Skip the wallet: with `X402SCRAPE_WALLET_KEY` unset, the server uses 402scrape's free tier — 10 calls a day across all tools (JS rendering, batches and site crawls excluded). When the allowance runs out, the tools say so; add a wallet as below to keep going.

1. **Use a dedicated wallet, not your main one.** Create a new wallet set aside only for this tool and fund it with a small amount of USDC on Base mainnet — never your primary wallet. Every call is a real, immediate payment with no confirmation step; treat this wallet's balance as the maximum you're willing to lose if something goes wrong.
2. Set its private key as the `X402SCRAPE_WALLET_KEY` environment variable, or — if installed as a Claude plugin — enter it when prompted (stored in Claude's secure credential storage, never written to a config file in plaintext).
3. Run it directly with `npx -y 402scrape-mcp`, or add it to your MCP client's config:

```json
{
  "mcpServers": {
    "402scrape": {
      "command": "npx",
      "args": ["-y", "402scrape-mcp"],
      "env": {
        "X402SCRAPE_WALLET_KEY": "0x...",
        "X402SCRAPE_MAX_SPEND_USDC": "1.00"
      }
    }
  }
}
```

Current price per call is shown live in each tool's own 402 response — check `https://www.402scrape.app/api/v1/extract`, `.../api/v1/crypto-price?coins=BTC`, `.../api/v1/wallet-activity?address=0x...`, `.../api/v1/address-check?to=0x...`, or `.../api/v1/token-check?address=0x...` for the current rate before relying on any number here.

## Tools

**`extract_markdown`** — `{ url: string, format?: "markdown" | "text" | "json", renderJs?: boolean }`. Set `renderJs: true` for JavaScript-heavy pages that need a headless browser to render (priced higher). Uses the site's own markdown when it serves one; `format: "json"` adds page metadata (description, language, image, canonical URL, publish time). Errors, empty pages and sites that answer with a bot check are not charged.

**`extract_markdown_batch`** — `{ urls: string[], format?: "markdown" | "text" | "json" }`. Up to 10 pages in one call and one payment, $0.0015 a page (static fetch, no JavaScript rendering). Returns one result per URL, failed ones with the reason; charged once if at least one page comes back, not at all if none does. Paid-only (not on the free tier).

**`crawl_site`** — `{ url: string, maxPages?: number, waitSeconds?: number }`. Crawls everything under the URL's path into Markdown, one entry per page, preferring the markdown a docs site serves itself and respecting robots.txt. With a sitemap you pay for exactly its pages (up to `maxPages`); without one it follows links and you pay for `maxPages` (default 100). $0.002 a page, minimum $0.05, up to 5,000 pages; paid-only. The crawl runs in the background: the tool waits up to `waitSeconds` (default 25) and returns the job's status and `jobId`.

**`get_crawl_pages`** — `{ jobId: string, offset?: number, limit?: number, maxChars?: number }`. Reads a crawl's pages in order (free; kept 24 hours), stopping at `maxChars` of markdown (default 60,000) so a large site doesn't flood the context. Continue from `nextOffset`.

**`get_crypto_price`** — `{ coins?: string }`. USD spot price of BTC, ETH, SOL, stablecoins (USDC, USDT, DAI, EURC) and major Base tokens (AERO, VIRTUAL, cbETH, wstETH, ...), by ticker (`BTC,ETH,SOL`), `coingecko:<id>` or `base:<address>`, up to 50 per call; omit `coins` for a default set of 10. Prices are computed from on-chain DEX pool state (the deepest Uniswap and Aerodrome pools on Base; Orca and Raydium on Solana for SOL), with 24h and 7d change. A call where no coin can be priced is not charged.

**`get_token_price`** — `{ tokens: string[] }`. USD price of any ERC-20 on Base by contract address (up to 10), read from its own DEX pools (Uniswap v2/v3/v4, Aerodrome): the price, the pool it comes from, total pool liquidity in USD, and `lowLiquidity` under $10,000. Works for new and small tokens that no price API lists; for BTC, ETH or SOL by ticker use `get_crypto_price`. Not charged if none can be priced.

**`get_wallet_activity`** — `{ address: string, tokens?: string[], history?: boolean }`. Wallet analytics for any Base address (0x... or a Basename like `name.base.eth`): native ETH balance, balances of 20 major Base tokens plus up to 20 you name in `tokens` (the major ones valued in USD from on-chain DEX pools, with a wallet total), and every token transfer from roughly the last 17 hours. A token named like a major one but not its real contract is flagged `fake_token`; USDC transfers are screened for address poisoning and flagged `lookalike` (imitates a real counterparty; `lookalikeOf` names which), `zero_value` or `dust`, with a reason; counterparties already recorded poisoning other wallets are listed in `knownPoisoners`. `history: true` adds the account type, transactions sent, first and latest transaction, and wallet age.

**`check_payment_address`** — `{ to: string, from?: string, known?: string[] }`. Call before sending USDC: returns a `verdict` (`safe` / `ok` / `caution` / `danger`) with `reasons`. Screens `to` against the US Treasury's OFAC sanctions list (SDN); a listed address is always `danger`. Pass `from` (the paying wallet) and/or `known` (trusted addresses) to catch lookalikes of your real counterparties; it also flags addresses already recorded poisoning other wallets (a Base USDC address-poisoning database), poisoning senders, burn addresses, the USDC contract itself, bad checksums and never-used addresses. `to` and `from` can be Basenames (`name.base.eth`), resolved to their current address and returned as `toName`.

**`check_transaction`** — `{ hash: string, to?: string, token?: string, amount?: string }`. Did a Base transaction go through, and did it pay what was expected? Returns `status` (`confirmed` / `failed` / `pending` / `not_found`), confirmations, `finalized`, block time, sender, fee, and every ERC-20 transfer in it (USD values for major Base tokens; fake tokens flagged). Pass `to` (a 0x address or a Basename; and optionally `token`, default USDC, and `amount`) to verify a payment: `payment.matches` is true only when the transaction is confirmed and moved at least that amount of the real token contract to `to`.

**`get_base_gas`** — `{}`. The gas price on Base right now: latest and next-block base fee, slow / standard / fast priority fees from the last 20 blocks, block fullness, ready-to-sign EIP-1559 `maxFeePerGas` and `maxPriorityFeePerGas` in wei, and what an ETH transfer, a USDC transfer and a DEX swap cost now in ETH and USD, L1 data fee included.

**`check_token`** — `{ address: string }`. Call before buying a token on Base: returns a `verdict` (`safe` / `ok` / `caution` / `danger`) with `reasons`. Simulates a small buy and an immediate sell on the token's deepest pool (nothing is sent on-chain) to catch honeypots and transfer taxes, and reports pools and USD liquidity on Uniswap v2/v3/v4 and Aerodrome, owner powers (mint, blacklist, pause, tax setters, upgradeable proxy), renounced ownership, insider supply and age.

## Cost and the spending cap

Every call is a real, non-refundable x402 payment from the configured wallet, with no confirmation step (a crawl is one payment for all its pages, so it can cost up to $10.00 at 5,000 pages) — an agent that gets stuck in a tool-call loop will keep paying until it stops. `X402SCRAPE_MAX_SPEND_USDC` (default **$1.00**) caps total spend for the lifetime of the running server process; once reached, further calls are refused with a clear error until the process restarts (which resets the counter). This is a last-resort circuit breaker, not a precise budget — fund the wallet with only what you're comfortable losing regardless of where the cap is set.

## Environment variables

- `X402SCRAPE_WALLET_KEY` (optional) — private key of the paying wallet. Without it, calls use the free tier (10 a day).
- `X402SCRAPE_MAX_SPEND_USDC` (optional) — session spending cap in USDC, default `1.00`.
- `X402SCRAPE_BASE_URL` (optional) — defaults to `https://www.402scrape.app`. Override to point at a self-hosted or testnet deployment.

## Try it on Glama

This server is listed on [Glama](https://glama.ai/mcp/servers/redsoukas/402scrape-mcp), where you can:

- browse its tools and check its quality score
- test it online with the [MCP Inspector](https://glama.ai/mcp/inspector) before installing anything

## More

- Setup for the Vercel AI SDK, LangChain and plain HTTP: https://www.402scrape.app/integrations
- API reference (OpenAPI): https://www.402scrape.app/openapi.json

## Development

```bash
npm ci
npm run build
node dist/index.js   # speaks MCP over stdio
```

Set `X402SCRAPE_BASE_URL` to point it at another deployment.

## License

MIT
