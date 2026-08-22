/**
 * Enable Banking API client — the live PSD2 connection for Phase 2's "bank
 * feed" half (importTransactions/CSV handles the other half).
 *
 * Enable Banking (enablebanking.com) was picked over the once-standard
 * GoCardless Bank Account Data (formerly Nordigen) because GoCardless closed
 * that product to new signups in mid-2025 — Enable Banking is the closest
 * self-serve replacement with strong Swedish coverage (Swedbank, SEB,
 * Handelsbanken, Nordea, ...) and a genuine free tier: "Restricted
 * Production" access, free, for accounts the company links itself — exactly
 * this use case, no paid plan required to get started.
 *
 * Auth: every request carries a JWT, signed with an RSA private key the
 * company generates itself (see README) and registers against an
 * application id in Enable Banking's control panel — never a shared
 * API key. `buildJwt` implements exactly the header/claims shape their docs
 * specify (kid = app id, iss/aud = "enablebanking.com"/"api.enablebanking.com",
 * RS256).
 *
 * This client is written against Enable Banking's documented contract but
 * has not been exercised against their live sandbox — this environment has
 * no registered application to test with. Wiring it up for real needs an
 * ENABLE_BANKING_APP_ID + ENABLE_BANKING_PRIVATE_KEY the company generates
 * themselves (see README "Bank feed" section); until then the /bank/connect
 * routes return 501 rather than silently doing nothing.
 */

import { createSign, randomUUID } from "node:crypto";

export interface EnableBankingConfig {
  appId: string;
  /** PEM-encoded RSA private key, matching the certificate uploaded to Enable Banking's control panel. */
  privateKeyPem: string;
  baseUrl?: string;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** Signs a fresh JWT for one request. Enable Banking caps token lifetime at 24h; a short-lived token per call keeps this simple and avoids caching a secret in memory longer than needed. */
export function buildJwt(config: EnableBankingConfig, ttlSeconds = 3600): string {
  const header = { typ: "JWT", alg: "RS256", kid: config.appId };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "enablebanking.com",
    aud: "api.enablebanking.com",
    iat: now,
    exp: now + ttlSeconds,
  };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(config.privateKeyPem);
  return `${signingInput}.${base64url(signature)}`;
}

export interface StartAuthorizationInput {
  /** Where Enable Banking redirects the user's browser after they authenticate with their bank. */
  redirectUrl: string;
  /** ISO 3166-1 alpha-2 country of the bank, e.g. "SE". */
  country: string;
  /** ASPSP (bank) name as listed by Enable Banking, e.g. "Swedbank". */
  aspspName: string;
  /** Opaque value round-tripped back to the redirect — used to carry companyId through the OAuth-style hop. */
  state: string;
}

export interface StartAuthorizationResult {
  url: string;
  authorizationId: string;
}

export interface EnableBankingAccount {
  accountId: string;
  iban: string | null;
  name: string;
  currency: string;
}

export interface EnableBankingTransaction {
  transactionId: string;
  bookingDate: string;
  /** Minor currency units. Positive = credit (money in), negative = debit (money out). */
  amount: number;
  currency: string;
  description: string;
}

export class EnableBankingClient {
  private readonly baseUrl: string;

  constructor(private readonly config: EnableBankingConfig) {
    this.baseUrl = config.baseUrl ?? "https://api.enablebanking.com";
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${buildJwt(this.config)}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`EnableBankingClient: ${init.method ?? "GET"} ${path} failed with ${res.status}: ${body}`);
    }
    return (await res.json()) as T;
  }

  /** POST /auth — starts the consent flow; the caller redirects the user's browser to the returned url. */
  async startAuthorization(input: StartAuthorizationInput): Promise<StartAuthorizationResult> {
    const body = {
      access: { valid_until: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() },
      aspsp: { name: input.aspspName, country: input.country },
      state: input.state,
      redirect_url: input.redirectUrl,
      psu_type: "business",
    };
    const authorizationId = randomUUID();
    const result = await this.request<{ url: string; authorization_id?: string }>("/auth", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return { url: result.url, authorizationId: result.authorization_id ?? authorizationId };
  }

  /** POST /sessions — exchanges the authorization code (from the redirect) for a session and the linked accounts. */
  async createSession(authorizationCode: string): Promise<{ sessionId: string; accounts: EnableBankingAccount[] }> {
    const result = await this.request<{
      session_id: string;
      accounts: { uid: string; account_id?: { iban?: string }; name?: string; currency: string }[];
    }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ code: authorizationCode }),
    });
    return {
      sessionId: result.session_id,
      accounts: result.accounts.map((a) => ({
        accountId: a.uid,
        iban: a.account_id?.iban ?? null,
        name: a.name ?? a.uid,
        currency: a.currency,
      })),
    };
  }

  /** GET /accounts/{id}/transactions — pulls the transaction history for one linked account. */
  async listTransactions(accountId: string, dateFrom?: string): Promise<EnableBankingTransaction[]> {
    const query = dateFrom ? `?date_from=${encodeURIComponent(dateFrom)}` : "";
    const result = await this.request<{
      transactions: {
        entry_reference?: string;
        transaction_id?: string;
        booking_date: string;
        transaction_amount: { amount: string; currency: string };
        credit_debit_indicator: "CRDT" | "DBIT";
        remittance_information?: string[];
      }[];
    }>(`/accounts/${accountId}/transactions${query}`);

    return result.transactions.map((t) => {
      const minorAmount = Math.round(Number.parseFloat(t.transaction_amount.amount) * 100);
      return {
        transactionId: t.transaction_id ?? t.entry_reference ?? `${accountId}:${t.booking_date}:${minorAmount}`,
        bookingDate: t.booking_date,
        amount: t.credit_debit_indicator === "DBIT" ? -Math.abs(minorAmount) : Math.abs(minorAmount),
        currency: t.transaction_amount.currency,
        description: (t.remittance_information ?? []).join(" ").trim(),
      };
    });
  }
}

/** Reads ENABLE_BANKING_APP_ID / ENABLE_BANKING_PRIVATE_KEY from the environment, or returns null if either is unset. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EnableBankingConfig | null {
  const appId = env["ENABLE_BANKING_APP_ID"];
  const privateKeyPem = env["ENABLE_BANKING_PRIVATE_KEY"];
  if (!appId || !privateKeyPem) return null;
  return { appId, privateKeyPem: privateKeyPem.replace(/\\n/g, "\n") };
}
