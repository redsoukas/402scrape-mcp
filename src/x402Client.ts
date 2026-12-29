import type { Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";

/** A GET request has no body — its params are already baked into endpointUrl's query string. */
type RequestSpec = { method: "POST"; body: unknown } | { method: "GET" };

interface PaymentRequirements {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string };
}

/**
 * Caps cumulative spend for the lifetime of this process (one MCP server
 * session). An LLM agent stuck in a tool-call loop has no other circuit
 * breaker here — every call is a real, immediate payment with no
 * confirmation step — so this is the one thing standing between a runaway
 * loop and a drained wallet.
 */
export interface SpendLimiter {
  /** Throws if adding `amountRaw` would exceed the cap; otherwise reserves it. */
  reserve(amountRaw: bigint): void;
  /** Gives back a reservation after a payment attempt didn't actually succeed. */
  release(amountRaw: bigint): void;
}

/**
 * The buyer-side half of the x402 handshake: POST once, and if the server
 * answers 402, sign the EIP-3009 TransferWithAuthorization it asks for and
 * retry with a PAYMENT-SIGNATURE header carrying the standard PaymentPayload
 * envelope. Mirrors the EIP-712 domain the server verifies against, and
 * uses standard base64 (not URL-safe), as the x402 reference client does.
 */
export async function fetchWithX402Payment(
  endpointUrl: string,
  request: RequestSpec,
  account: PrivateKeyAccount,
  spendLimiter: SpendLimiter
): Promise<unknown> {
  const firstResponse = await fetch(endpointUrl, buildFetchInit(request));

  if (firstResponse.status !== 402) {
    return parseResponse(firstResponse);
  }

  const challenge = (await firstResponse.json()) as { accepts?: PaymentRequirements[] };
  const requirements = challenge.accepts?.[0];
  if (!requirements) {
    throw new Error("402 response did not include valid payment requirements");
  }

  const amountRaw = BigInt(requirements.amount);
  // Reserve before signing/sending anything, so a call that would exceed the
  // cap never even reaches the network — not just counted after the fact.
  spendLimiter.reserve(amountRaw);

  try {
    return await signAndPay(endpointUrl, request, account, requirements);
  } catch (error) {
    // Nothing was actually charged — a signature/network/server failure,
    // not a completed payment — so give the reservation back.
    spendLimiter.release(amountRaw);
    throw error;
  }
}

export interface FreeTierResult {
  result: unknown;
  /** Free calls left today for this IP, as reported by the server (null if not reported). */
  remaining: number | null;
}

/**
 * Calls an endpoint on the free tier (no wallet needed): opts in with the
 * X-Free-Trial header. Once the daily allowance is used up — or for calls
 * the free tier doesn't cover, like JS rendering — the server answers with
 * its normal 402, which surfaces here as an error explaining how to pay.
 */
export async function fetchFreeTier(endpointUrl: string, request: RequestSpec): Promise<FreeTierResult> {
  const init = buildFetchInit(request);
  const response = await fetch(endpointUrl, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), "X-Free-Trial": "true" },
  });
  if (response.status === 402) {
    const remaining = response.headers.get("X-Free-Trial-Remaining");
    throw new Error(
      (remaining === "0"
        ? "The free tier's daily allowance is used up."
        : "This call isn't available on the free tier (JS rendering and batches are paid-only).") +
        " To keep going, set X402SCRAPE_WALLET_KEY to the private key of a Base-mainnet wallet " +
        "holding a little USDC: calls then cost $0.001–$0.005 each (batches $0.0015 a page, site crawls $0.002 a page), capped per session by " +
        "X402SCRAPE_MAX_SPEND_USDC (default $1.00)."
    );
  }
  const remainingHeader = response.headers.get("X-Free-Trial-Remaining");
  return {
    result: await parseResponse(response),
    remaining: remainingHeader === null ? null : Number(remainingHeader),
  };
}

// Identifies calls made through this MCP server, so the API's own
// metrics can tell them apart from direct HTTP callers.
const USER_AGENT = "402scrape-mcp";

function buildFetchInit(request: RequestSpec): RequestInit {
  if (request.method === "GET") return { method: "GET", headers: { "User-Agent": USER_AGENT } };
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify(request.body),
  };
}

async function signAndPay(
  endpointUrl: string,
  request: RequestSpec,
  account: PrivateKeyAccount,
  requirements: PaymentRequirements
): Promise<unknown> {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: requirements.payTo,
    value: requirements.amount,
    validAfter: String(now - 60),
    validBefore: String(now + 300),
    nonce: randomNonce(),
  };

  const [, chainIdStr] = requirements.network.split(":");
  const signature = await account.signTypedData({
    domain: {
      name: requirements.extra?.name,
      version: requirements.extra?.version,
      chainId: Number(chainIdStr),
      verifyingContract: requirements.asset as Hex,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from,
      to: authorization.to as Hex,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });

  const envelope = {
    x402Version: 2,
    accepted: requirements,
    payload: { signature, authorization },
  };

  const paidInit = buildFetchInit(request);
  const paidResponse = await fetch(endpointUrl, {
    ...paidInit,
    headers: {
      ...("headers" in paidInit ? paidInit.headers : {}),
      // Standard base64 (Buffer.toString("base64")), matching the real
      // @x402/core reference implementation — not URL-safe.
      "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(envelope), "utf-8").toString("base64"),
    },
  });

  return parseResponse(paidResponse);
}

async function parseResponse(response: Response): Promise<unknown> {
  const json = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      json && typeof json === "object" && "error" in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(`402scrape request failed: ${message}`);
  }
  return json;
}

function randomNonce(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
}

/** Parses a decimal USD string ("1.50") into raw USDC units (6 decimals). */
export function parseUsdcToRawUnits(decimalStr: string): bigint {
  const [whole, frac = ""] = decimalStr.trim().split(".");
  const fracPadded = (frac + "000000").slice(0, 6);
  return BigInt(whole || "0") * 1_000_000n + BigInt(fracPadded);
}

/** A simple process-lifetime (one MCP session) cumulative spend cap. */
export function createSpendLimiter(maxSpendRaw: bigint): SpendLimiter {
  let spentRaw = 0n;
  return {
    reserve(amountRaw: bigint) {
      if (spentRaw + amountRaw > maxSpendRaw) {
        throw new Error(
          `Refusing payment: this would exceed the session spending cap. ` +
            `Set X402SCRAPE_MAX_SPEND_USDC to raise it, or restart the server to reset the counter.`
        );
      }
      spentRaw += amountRaw;
    },
    release(amountRaw: bigint) {
      spentRaw -= amountRaw;
    },
  };
}
