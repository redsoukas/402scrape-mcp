#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import {
  createSpendLimiter,
  fetchFreeTier,
  fetchWithX402Payment,
  parseUsdcToRawUnits,
} from "./x402Client.js";

const BASE_URL = process.env.X402SCRAPE_BASE_URL ?? "https://www.402scrape.app";
// Empty, or an unfilled config placeholder like "${user_config.wallet_key}"
// when the plugin's optional key is left blank, means "no wallet": free tier.
const rawWalletKey = process.env.X402SCRAPE_WALLET_KEY?.trim();
const WALLET_KEY = rawWalletKey && !rawWalletKey.startsWith("${") ? rawWalletKey : undefined;
// No per-call confirmation step exists in this protocol, so this is the one
// thing standing between a runaway agent tool-call loop and a drained
// wallet. $1 is deliberately conservative — override it if you need more.
const MAX_SPEND_USDC = process.env.X402SCRAPE_MAX_SPEND_USDC ?? "1.00";
const spendLimiter = createSpendLimiter(parseUsdcToRawUnits(MAX_SPEND_USDC));

// Read from package.json rather than a hardcoded string — a hardcoded
// version here silently drifted from the real package version before
// (reported itself as 0.1.0 over the MCP protocol while npm had 0.2.1
// published), with nothing to catch it.
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8")
) as { version: string };

const PAYMENT_NOTE =
  "Paid per call via x402 (USDC on Base) from the wallet in the X402SCRAPE_WALLET_KEY " +
  "environment variable, up to a session cap (X402SCRAPE_MAX_SPEND_USDC, default $1.00). " +
  "With no wallet configured, uses the free tier: 10 calls a day.";

type RequestSpec = { method: "POST"; body: unknown } | { method: "GET" };

/** Pays with the configured wallet, or falls back to the free tier when there is none. */
async function callApi(url: string, request: RequestSpec) {
  if (WALLET_KEY) {
    const account = privateKeyToAccount(WALLET_KEY as Hex);
    const result = await fetchWithX402Payment(url, request, account, spendLimiter);
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  }
  const { result, remaining } = await fetchFreeTier(url, request);
  const content = [{ type: "text" as const, text: JSON.stringify(result) }];
  if (remaining !== null && remaining <= 3) {
    content.push({
      type: "text" as const,
      text:
        `Free tier: ${remaining} free call${remaining === 1 ? "" : "s"} left today. ` +
        "Set X402SCRAPE_WALLET_KEY (a Base wallet with a little USDC) to keep going after that.",
    });
  }
  return { content };
}

const server = new McpServer({ name: "402scrape", version: packageJson.version });

server.registerTool(
  "extract_markdown",
  {
    title: "Extract Markdown",
    description:
      "Fetch any public webpage and return clean, agent-ready content for RAG, LLM " +
      "context, research, and summarization. Uses the site's own markdown when it serves " +
      "one; otherwise strips navigation, ads, and boilerplate from static or " +
      "JavaScript-rendered pages. format json adds page metadata (description, language, " +
      "image, canonical URL, publish time). Errors, empty pages and sites that answer " +
      "with a bot check are not charged; the error says which. " + PAYMENT_NOTE,
    inputSchema: z.object({
      url: z.string().describe("The public http(s) page to fetch and clean"),
      format: z
        .enum(["markdown", "text", "json"])
        .optional()
        .describe("Output format (default: markdown)"),
      renderJs: z
        .boolean()
        .optional()
        .describe("Render with a headless browser for JS-heavy pages (priced higher)"),
    }),
  },
  async ({ url, format, renderJs }) => {
    try {
      return await callApi(`${BASE_URL}/api/v1/extract`, {
        method: "POST",
        body: { url, format, renderJs },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "extract_markdown_batch",
  {
    title: "Extract Markdown (batch)",
    description:
      "Fetch up to 10 public webpages in one call and one payment, each as clean " +
      "Markdown, text or JSON, for reading several sources at once (research, RAG, " +
      "comparing pages). Cheaper per page than extract_markdown ($0.0015 a page) but " +
      "static fetch only, no JavaScript rendering. Returns one result per URL, failed " +
      "ones with the reason; charged once if at least one page comes back, not at all " +
      "if none does. Not on the free tier. " + PAYMENT_NOTE,
    inputSchema: z.object({
      urls: z
        .array(z.string())
        .min(1)
        .max(10)
        .describe("Up to 10 public http(s) pages to fetch and clean"),
      format: z
        .enum(["markdown", "text", "json"])
        .optional()
        .describe("Output format for every page (default: markdown)"),
    }),
  },
  async ({ urls, format }) => {
    try {
      return await callApi(`${BASE_URL}/api/v1/extract`, {
        method: "POST",
        body: { urls, format },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "get_crypto_price",
  {
    title: "Get Crypto Price",
    description:
      "Current USD spot price of BTC, ETH, SOL, stablecoins (USDC, USDT, DAI, EURC) and major " +
      "Base tokens (AERO, VIRTUAL, cbETH, wstETH, ...), computed from on-chain DEX pools on " +
      "Base and Solana, with 24h and 7d change. By ticker, coingecko:<id> or base:<address>, " +
      "up to 50 per call; without coins, a default set of 10. Not charged if no coin can be " +
      "priced. " + PAYMENT_NOTE,
    inputSchema: z.object({
      coins: z
        .string()
        .optional()
        .describe("Comma-separated tickers (BTC,ETH,SOL), coingecko:<id> or base:<address>; omit for a default set"),
    }),
  },
  async ({ coins }) => {
    try {
      const url = coins?.trim()
        ? `${BASE_URL}/api/v1/crypto-price?coins=${encodeURIComponent(coins)}`
        : `${BASE_URL}/api/v1/crypto-price`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "get_token_price",
  {
    title: "Get Base Token Price",
    description:
      "USD price of any ERC-20 token on Base by contract address, read from its own DEX pools " +
      "(Uniswap v2/v3/v4, Aerodrome): the price, the pool it comes from, total pool liquidity " +
      "in USD, and lowLiquidity when that is under $10,000 (the price is then easy to move). " +
      "Works for new and small tokens no price API lists. Up to 10 tokens per call. For BTC, " +
      "ETH, SOL or major tokens by ticker use get_crypto_price. Not charged if none can be " +
      "priced. " + PAYMENT_NOTE,
    inputSchema: z.object({
      tokens: z
        .array(z.string())
        .min(1)
        .max(10)
        .describe("Token contract addresses on Base (0x...), up to 10"),
    }),
  },
  async ({ tokens }) => {
    try {
      const url = `${BASE_URL}/api/v1/token-price?${new URLSearchParams({ tokens: tokens.join(",") })}`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "get_wallet_activity",
  {
    title: "Get Wallet Activity",
    description:
      "Wallet analytics for a Base address: native ETH, balances of 20 major Base tokens " +
      "(USDC, WETH, cbBTC, USDT, DAI, EURC, AERO, ...) plus any you name in tokens, each " +
      "valued in USD with a wallet total, and every token transfer from the last ~300k " +
      "blocks (~17h). Tokens named like a major one but not its real contract are flagged " +
      "fake_token; USDC transfers are screened for address poisoning — lookalike addresses " +
      "imitating a real counterparty (lookalikeOf names which), planted zero-value " +
      "transfers, and dust; counterparties already recorded poisoning other wallets are " +
      "listed in knownPoisoners. history: true adds the account type, transactions sent, first " +
      "and latest transaction, and wallet age (a few seconds longer). " + PAYMENT_NOTE,
    inputSchema: z.object({
      address: z.string().describe("A Base wallet: a 0x... address or a Basename (name.base.eth)"),
      tokens: z
        .array(z.string())
        .max(20)
        .optional()
        .describe("Extra ERC-20 token addresses on Base to report balances for (up to 20)"),
      history: z
        .boolean()
        .optional()
        .describe("Add the account's history: type, transactions sent, first and latest transaction, wallet age"),
    }),
  },
  async ({ address, tokens, history }) => {
    try {
      const params = new URLSearchParams({ address });
      if (tokens?.length) params.set("tokens", tokens.join(","));
      if (history) params.set("history", "true");
      const url = `${BASE_URL}/api/v1/wallet-activity?${params}`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "check_payment_address",
  {
    title: "Check Payment Address",
    description:
      "Call before sending USDC on Base: is it safe to pay this address? Returns a verdict " +
      "(safe / ok / caution / danger) with reasons. Screens the address against the US " +
      "Treasury's OFAC sanctions list (SDN), and catches address-poisoning lookalikes of " +
      "your real counterparties (pass `from` = the wallet making the payment and/or `known` " +
      "= trusted addresses), addresses already recorded poisoning other wallets (a Base USDC " +
      "address-poisoning database updated every 10 minutes), addresses that behave like " +
      "poisoning senders, burn addresses, " +
      "the USDC contract itself, bad checksums (likely typos) and never-used addresses. Do " +
      "not pay on 'danger'; confirm with the recipient on 'caution'. `to` and `from` can be " +
      "Basenames (name.base.eth): they are resolved to their current address, returned as toName. " +
      PAYMENT_NOTE,
    inputSchema: z.object({
      to: z
        .string()
        .describe("The Base address about to be paid, exactly as you have it: 0x... or a Basename (name.base.eth)"),
      from: z
        .string()
        .optional()
        .describe("The wallet making the payment (0x... or a Basename), to compare `to` against its real counterparties"),
      known: z
        .array(z.string())
        .max(50)
        .optional()
        .describe("Trusted 0x addresses (address book) to check `to` against for lookalikes"),
    }),
  },
  async ({ to, from, known }) => {
    try {
      const params = new URLSearchParams({ to });
      if (from) params.set("from", from);
      if (known?.length) params.set("known", known.join(","));
      const url = `${BASE_URL}/api/v1/address-check?${params}`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "check_token",
  {
    title: "Check Base Token",
    description:
      "Call before buying a token on Base: is it safe? Simulates a small buy and an immediate " +
      "sell on the token's deepest pool (nothing is sent on-chain) to catch honeypots and " +
      "transfer taxes; reports its pools and USD liquidity on Uniswap v2/v3/v4 and Aerodrome, " +
      "owner powers read from the contract (mint, blacklist, pause, tax setters, trading " +
      "switch, upgradeable proxy) and whether ownership is renounced, supply held by insiders, " +
      "and age. Returns a verdict (safe / ok / caution / danger) with reasons. Do not buy on " +
      "'danger'; read the reasons on 'caution'. Includes shareUrl, a public page with the " +
      "result. Not financial advice. " + PAYMENT_NOTE,
    inputSchema: z.object({
      address: z.string().describe("The token's contract address on Base (0x...)"),
    }),
  },
  async ({ address }) => {
    try {
      const url = `${BASE_URL}/api/v1/token-check?${new URLSearchParams({ address })}`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "check_transaction",
  {
    title: "Check Base Transaction",
    description:
      "Did a Base transaction go through, and did it pay what was expected? Given a transaction " +
      "hash, returns its status (confirmed / failed / pending / not_found), confirmations, " +
      "whether it is finalized, block time, sender, fee, and every ERC-20 transfer in it (USD " +
      "values for major Base tokens; fake tokens imitating real ones flagged). Pass `to` (and " +
      "optionally `token`, default USDC, and `amount`) to verify a payment: payment.matches is " +
      "true only when the transaction is confirmed and moved at least that amount of the real " +
      "token contract to `to`. Use it before delivering something someone says they paid for. " +
      PAYMENT_NOTE,
    inputSchema: z.object({
      hash: z.string().describe("The transaction hash on Base (0x + 64 hex characters)"),
      to: z
        .string()
        .optional()
        .describe("The address (0x... or a Basename) that should have been paid; turns on the payment check"),
      token: z
        .string()
        .optional()
        .describe("ETH, a token contract address, or a known symbol (USDC, USDT, EURC, WETH...). Default USDC"),
      amount: z.string().optional().describe("Minimum amount expected, in whole units, e.g. \"5\" or \"0.25\""),
    }),
  },
  async ({ hash, to, token, amount }) => {
    try {
      const params = new URLSearchParams({ hash });
      if (to) params.set("to", to);
      if (token) params.set("token", token);
      if (amount) params.set("amount", amount);
      const url = `${BASE_URL}/api/v1/tx-status?${params}`;
      return await callApi(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "get_base_gas",
  {
    title: "Base Gas Price",
    description:
      "Current gas price on Base, read from the chain: latest and next-block base fee, slow / " +
      "standard / fast priority fees (median 10th/50th/90th percentile over the last 20 " +
      "blocks), block fullness, ready-to-sign EIP-1559 maxFeePerGas and maxPriorityFeePerGas " +
      "in wei, and what an ETH transfer, a USDC transfer and a DEX swap cost now in ETH and " +
      "USD, L1 data fee included (USD from the WETH/USDC pools on Base). Use it before " +
      "sending a Base transaction or to quote its cost. " +
      PAYMENT_NOTE,
    inputSchema: z.object({}),
  },
  async () => {
    try {
      return await callApi(`${BASE_URL}/api/v1/base-gas`, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

/** Unpaid GET (crawl status and results: the job id is the credential). */
async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { "User-Agent": "402scrape-mcp" } });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !json) {
    throw new Error(`402scrape request failed: ${json && "error" in json ? String(json.error) : `HTTP ${response.status}`}`);
  }
  return json;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const JOB_ID = /^crawl_[0-9a-f]{32}$/;

server.registerTool(
  "crawl_site",
  {
    title: "Crawl Site to Markdown",
    description:
      "Crawl a whole docs site or section (everything under the URL's path) into clean " +
      "Markdown, one entry per page: for loading documentation into context or a RAG index. " +
      "Uses the site's sitemap when it has one (you pay for exactly its pages, up to " +
      "maxPages), otherwise follows links (you pay for maxPages). Prefers markdown the site " +
      "serves itself. $0.002 per page, minimum $0.05, up to 5000 pages; respects robots.txt. " +
      "Runs in the background: waits up to waitSeconds, then returns the job's status. Read " +
      "the pages with get_crawl_pages. Paid-only: needs X402SCRAPE_WALLET_KEY, and the price " +
      "counts toward the session cap (X402SCRAPE_MAX_SPEND_USDC, default $1.00).",
    inputSchema: z.object({
      url: z.string().describe("Where to start, e.g. https://docs.example.com/guide"),
      maxPages: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .optional()
        .describe("Most pages to crawl and pay for (default 100 = at most $0.20)"),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(50)
        .optional()
        .describe("How long to wait for the crawl to finish before returning (default 25)"),
    }),
  },
  async ({ url, maxPages, waitSeconds }) => {
    try {
      if (!WALLET_KEY) {
        throw new Error(
          "crawl_site is paid-only ($0.002 per page, minimum $0.05). Set X402SCRAPE_WALLET_KEY " +
            "to the private key of a Base-mainnet wallet holding a little USDC. For single pages, " +
            "extract_markdown works on the free tier."
        );
      }
      const account = privateKeyToAccount(WALLET_KEY as Hex);
      let job = (await fetchWithX402Payment(
        `${BASE_URL}/api/v1/crawl`,
        { method: "POST", body: { url, maxPages } },
        account,
        spendLimiter
      )) as Record<string, unknown>;

      const waitUntil = Date.now() + (waitSeconds ?? 25) * 1000;
      while (job.status === "running" && Date.now() < waitUntil) {
        await sleep(Math.min(3000, Math.max(0, waitUntil - Date.now())));
        job = await getJson(String(job.statusUrl));
      }
      const next =
        job.status === "running"
          ? `Still running: call get_crawl_pages with jobId ${job.jobId} to read pages done so far, or again later for the rest.`
          : `Done: call get_crawl_pages with jobId ${job.jobId} to read the pages.`;
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(job) },
          { type: "text" as const, text: next },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

server.registerTool(
  "get_crawl_pages",
  {
    title: "Get Crawl Pages",
    description:
      "Read pages from a crawl_site job, in crawl order, with the job's status. Free (the job " +
      "id is the credential); results are kept 24 hours. Pages come back whole until maxChars " +
      "is reached; continue from nextOffset.",
    inputSchema: z.object({
      jobId: z.string().describe("The jobId crawl_site returned (crawl_...)"),
      offset: z.number().int().min(0).optional().describe("First page to return (default 0)"),
      limit: z.number().int().min(1).max(100).optional().describe("Most pages to return (default 20)"),
      maxChars: z
        .number()
        .int()
        .min(1000)
        .max(500000)
        .optional()
        .describe("Stop adding pages once their markdown passes this many characters (default 60000)"),
    }),
  },
  async ({ jobId, offset, limit, maxChars }) => {
    try {
      if (!JOB_ID.test(jobId)) throw new Error("jobId should look like crawl_ followed by 32 hex characters");
      const start = offset ?? 0;
      const params = new URLSearchParams({ offset: String(start), limit: String(limit ?? 20) });
      const result = await getJson(`${BASE_URL}/api/v1/crawl/${jobId}/pages?${params}`);
      const pages = (result.pages as { markdown: string }[]) ?? [];
      const budget = maxChars ?? 60000;
      const kept: unknown[] = [];
      let used = 0;
      for (const page of pages) {
        if (kept.length > 0 && used + page.markdown.length > budget) break;
        kept.push(page);
        used += page.markdown.length;
      }
      const nextOffset = kept.length < pages.length ? start + kept.length : result.nextOffset;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ jobId, status: result.status, total: result.total, offset: start, nextOffset, pages: kept }),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
