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

const BASE_URL = process.env.X402SCRAPE_BASE_URL ?? "https://402scrape.vercel.app";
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
      "context, research, and summarization. Strips navigation, ads, and boilerplate " +
      "from static or JavaScript-rendered pages. " + PAYMENT_NOTE,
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
  "get_crypto_price",
  {
    title: "Get Crypto Price",
    description:
      "Current spot price for one or more crypto tokens by ticker (BTC, ETH, SOL, ...), " +
      "CoinGecko id, or chain:address, up to 50 per call. Sourced live from DefiLlama " +
      "across every major chain. " + PAYMENT_NOTE,
    inputSchema: z.object({
      coins: z
        .string()
        .describe("Comma-separated tickers (BTC,ETH,SOL), coingecko ids, or chain:address"),
    }),
  },
  async ({ coins }) => {
    try {
      const url = `${BASE_URL}/api/v1/crypto-price?coins=${encodeURIComponent(coins)}`;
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
      "Recent activity for a Base address: native ETH balance, USDC balance, and USDC " +
      "transfers from the last ~300k blocks (roughly a day). Each transfer is screened " +
      "for address poisoning — lookalike addresses imitating a real counterparty " +
      "(lookalikeOf names which), planted zero-value transfers, and dust — and flagged " +
      "with a type and reason. " + PAYMENT_NOTE,
    inputSchema: z.object({
      address: z.string().describe("A Base (0x...) wallet address"),
    }),
  },
  async ({ address }) => {
    try {
      const url = `${BASE_URL}/api/v1/wallet-activity?address=${encodeURIComponent(address)}`;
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
      "(safe / ok / caution / danger) with reasons. Catches address-poisoning lookalikes of " +
      "your real counterparties (pass `from` = the wallet making the payment and/or `known` " +
      "= trusted addresses), addresses that behave like poisoning senders, burn addresses, " +
      "the USDC contract itself, bad checksums (likely typos) and never-used addresses. Do " +
      "not pay on 'danger'; confirm with the recipient on 'caution'. " + PAYMENT_NOTE,
    inputSchema: z.object({
      to: z.string().describe("The Base (0x...) address about to be paid, exactly as you have it"),
      from: z
        .string()
        .optional()
        .describe("The wallet making the payment, to compare `to` against its real counterparties"),
      known: z
        .array(z.string())
        .max(50)
        .optional()
        .describe("Trusted addresses (address book) to check `to` against for lookalikes"),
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

const transport = new StdioServerTransport();
await server.connect(transport);
