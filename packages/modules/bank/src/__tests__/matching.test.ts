import { describe, expect, it } from "vitest";
import type { Verification } from "@businessos/accounting-se";
import type { BankTransaction } from "../types.js";
import { suggestMatches } from "../matching.js";

function txn(overrides: Partial<BankTransaction> = {}): BankTransaction {
  return {
    id: "t1",
    accountCode: "1930",
    date: "2026-03-05",
    amount: 12500,
    currency: "SEK",
    description: "Card payment",
    externalId: "ext-1",
    source: "csv",
    matchedVerificationId: null,
    importedAt: "2026-03-05T00:00:00.000Z",
    ...overrides,
  };
}

function verification(overrides: Partial<Verification> = {}): Verification {
  return {
    id: "v1",
    series: "A",
    number: 1,
    date: "2026-03-05",
    description: "Payment received",
    rows: [
      { account: "1930", debit: 12500, credit: 0 },
      { account: "1510", debit: 0, credit: 12500 },
    ],
    sourceEventId: null,
    reversed: false,
    reversedBy: null,
    createdAt: "2026-03-05T00:00:00.000Z",
    ...overrides,
  };
}

describe("suggestMatches", () => {
  it("matches a money-in transaction to a verification with a matching debit on the same account", () => {
    const candidates = suggestMatches([txn()], [verification()]);
    expect(candidates).toEqual([{ transactionId: "t1", verificationId: "v1", confidence: "exact", dateDiffDays: 0 }]);
  });

  it("matches a money-out transaction against a credit row, not a debit", () => {
    const outTxn = txn({ amount: -12500 });
    const v = verification({
      rows: [
        { account: "2440", debit: 12500, credit: 0 },
        { account: "1930", debit: 0, credit: 12500 },
      ],
    });
    const candidates = suggestMatches([outTxn], [v]);
    expect(candidates).toEqual([{ transactionId: "t1", verificationId: "v1", confidence: "exact", dateDiffDays: 0 }]);
  });

  it("does not match when the amount differs", () => {
    const candidates = suggestMatches([txn({ amount: 100 })], [verification()]);
    expect(candidates).toEqual([]);
  });

  it("does not match when the date is more than a week apart", () => {
    const candidates = suggestMatches([txn({ date: "2026-03-20" })], [verification()]);
    expect(candidates).toEqual([]);
  });

  it("marks a same-account, same-amount match more than a day apart as merely likely", () => {
    const candidates = suggestMatches([txn({ date: "2026-03-08" })], [verification()]);
    expect(candidates).toEqual([{ transactionId: "t1", verificationId: "v1", confidence: "likely", dateDiffDays: 3 }]);
  });

  it("skips an already-matched transaction", () => {
    const candidates = suggestMatches([txn({ matchedVerificationId: "v0" })], [verification()]);
    expect(candidates).toEqual([]);
  });

  it("skips a reversed verification", () => {
    const candidates = suggestMatches([txn()], [verification({ reversed: true })]);
    expect(candidates).toEqual([]);
  });

  it("never suggests the same verification for two different transactions in one pass", () => {
    const t1 = txn({ id: "t1", externalId: "e1" });
    const t2 = txn({ id: "t2", externalId: "e2" });
    const candidates = suggestMatches([t1, t2], [verification()]);
    expect(candidates).toHaveLength(1);
  });

  it("does not re-suggest a verification a transaction is already matched to elsewhere", () => {
    const alreadyMatched = txn({ id: "t0", matchedVerificationId: "v1" });
    const candidate = txn({ id: "t1", externalId: "e1" });
    const candidates = suggestMatches([alreadyMatched, candidate], [verification()]);
    expect(candidates).toEqual([]);
  });
});
