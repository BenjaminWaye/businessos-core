/**
 * Bank feed & reconciliation — Milestone 4.
 *
 * A `BankTransaction` is a raw fact imported from outside the company (a
 * bank statement line), completely separate from the ledger. Importing one
 * never posts anything — it just gives the company something to reconcile
 * against what accounting-se already posted (via auto-posting or a manual
 * verification). Matching a transaction to a verification is an assertion
 * ("this bank line is that ledger entry"), recorded as its own event so the
 * audit trail shows who confirmed what.
 *
 * Two ways a transaction can enter the log: a CSV upload (available today,
 * `source: "csv"`) or a live PSD2 connection (`source: "enablebanking"`, see
 * enablebanking-client.ts) — same event, same downstream matching, the
 * *source* is just a provenance tag.
 */

export type BankTransactionSource = "csv" | "enablebanking";

export interface BankTransaction {
  id: string;
  /** BAS account code this transaction belongs to, e.g. "1930". */
  accountCode: string;
  /** ISO 8601 date the transaction posted at the bank. */
  date: string;
  /** Minor currency units. Positive = money in, negative = money out. */
  amount: number;
  currency: string;
  description: string;
  /**
   * Dedup key: the bank's own transaction id for a live feed, or a stable
   * hash of (accountCode, date, amount, description) for a CSV row that has
   * none. Unique per accountCode — re-importing the same statement (or an
   * overlapping date range from a live sync) is always safe.
   */
  externalId: string;
  source: BankTransactionSource;
  /** Id of the verification this transaction has been reconciled against, or null. */
  matchedVerificationId: string | null;
  importedAt: string;
}

export interface BankTransactionImportRow {
  externalId?: string;
  date: string;
  amount: number;
  currency?: string;
  description: string;
}

export interface BankTransactionsImported {
  accountCode: string;
  source: BankTransactionSource;
  transactions: {
    externalId: string;
    date: string;
    amount: number;
    currency: string;
    description: string;
  }[];
}

export interface TransactionMatched {
  transactionId: string;
  verificationId: string;
}

export interface TransactionMatchCleared {
  transactionId: string;
}

export interface BankState {
  transactions: BankTransaction[];
}

export function initialBankState(): BankState {
  return { transactions: [] };
}

export interface BankEventMap {
  BankTransactionsImported: BankTransactionsImported;
  TransactionMatched: TransactionMatched;
  TransactionMatchCleared: TransactionMatchCleared;
}

export type BankEventType = keyof BankEventMap;
