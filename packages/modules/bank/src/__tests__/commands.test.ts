import { describe, expect, it } from "vitest";
import { initialBankState, type BankState, type BankTransaction } from "../types.js";
import { clearMatch, importTransactions, matchTransaction } from "../commands.js";

function fixedDeps(now = "2026-03-01T00:00:00.000Z") {
  let counter = 0;
  return {
    newId: () => `evt-${++counter}`,
    now: () => now,
  };
}

const COMPANY = "company-1";

function txn(overrides: Partial<BankTransaction> = {}): BankTransaction {
  return {
    id: "t1",
    accountCode: "1930",
    date: "2026-03-01",
    amount: 12500,
    currency: "SEK",
    description: "Card payment",
    externalId: "ext-1",
    source: "csv",
    matchedVerificationId: null,
    importedAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("importTransactions", () => {
  it("imports new rows, deriving externalId from account+date+amount+description when absent", () => {
    const draft = importTransactions(
      initialBankState(),
      {
        companyId: COMPANY,
        accountCode: "1930",
        source: "csv",
        rows: [{ date: "2026-03-01", amount: 12500, description: "Card payment" }],
      },
      fixedDeps(),
    );
    expect(draft.payload.transactions).toHaveLength(1);
    expect(draft.payload.transactions[0]!.externalId).toMatch(/^[a-f0-9]{64}$/);
  });

  it("skips rows already imported for the same account (dedup by externalId)", () => {
    const state: BankState = {
      transactions: [txn({ externalId: "ext-1" })],
    };
    const draft = importTransactions(
      state,
      {
        companyId: COMPANY,
        accountCode: "1930",
        source: "enablebanking",
        rows: [
          { externalId: "ext-1", date: "2026-03-01", amount: 12500, description: "Card payment" },
          { externalId: "ext-2", date: "2026-03-02", amount: 5000, description: "Transfer" },
        ],
      },
      fixedDeps(),
    );
    expect(draft.payload.transactions).toHaveLength(1);
    expect(draft.payload.transactions[0]!.externalId).toBe("ext-2");
  });

  it("throws if every row in the batch is already imported", () => {
    const state: BankState = { transactions: [txn({ externalId: "ext-1" })] };
    expect(() =>
      importTransactions(
        state,
        {
          companyId: COMPANY,
          accountCode: "1930",
          source: "csv",
          rows: [{ externalId: "ext-1", date: "2026-03-01", amount: 12500, description: "Card payment" }],
        },
        fixedDeps(),
      ),
    ).toThrow(/already imported/);
  });

  it("the same externalId on a different account is not a duplicate", () => {
    const state: BankState = { transactions: [txn({ accountCode: "1930", externalId: "ext-1" })] };
    const draft = importTransactions(
      state,
      {
        companyId: COMPANY,
        accountCode: "1940",
        source: "csv",
        rows: [{ externalId: "ext-1", date: "2026-03-01", amount: 12500, description: "Card payment" }],
      },
      fixedDeps(),
    );
    expect(draft.payload.transactions).toHaveLength(1);
  });

  it("rejects a zero amount", () => {
    expect(() =>
      importTransactions(
        initialBankState(),
        { companyId: COMPANY, accountCode: "1930", source: "csv", rows: [{ date: "2026-03-01", amount: 0, description: "x" }] },
        fixedDeps(),
      ),
    ).toThrow(/non-zero integer/);
  });
});

describe("matchTransaction", () => {
  it("matches an unmatched transaction to a verification", () => {
    const draft = matchTransaction(txn(), { companyId: COMPANY, verificationId: "ver-1" }, fixedDeps());
    expect(draft.payload).toEqual({ transactionId: "t1", verificationId: "ver-1" });
  });

  it("rejects matching an already-matched transaction", () => {
    expect(() =>
      matchTransaction(txn({ matchedVerificationId: "ver-1" }), { companyId: COMPANY, verificationId: "ver-2" }, fixedDeps()),
    ).toThrow(/already matched/);
  });
});

describe("clearMatch", () => {
  it("clears an existing match", () => {
    const draft = clearMatch(txn({ matchedVerificationId: "ver-1" }), { companyId: COMPANY }, fixedDeps());
    expect(draft.payload).toEqual({ transactionId: "t1" });
  });

  it("rejects clearing an unmatched transaction", () => {
    expect(() => clearMatch(txn(), { companyId: COMPANY }, fixedDeps())).toThrow(/not matched/);
  });
});
