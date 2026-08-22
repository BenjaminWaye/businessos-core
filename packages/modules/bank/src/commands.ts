/**
 * Command -> event pipeline for the bank module. Same shape as every other
 * module: pure functions, no DB access, caller loads state via
 * `replayBank`/`projectBank` and passes in the slice a command needs to
 * validate a transition (exactly like accounting-se's createVerification).
 */

import { createHash, randomUUID } from "node:crypto";
import type { EventDraft } from "@businessos/kernel";
import type {
  BankTransaction,
  BankTransactionImportRow,
  BankTransactionSource,
  BankTransactionsImported,
  TransactionMatchCleared,
  TransactionMatched,
} from "./types.js";
import type { BankState } from "./types.js";

export interface CommandDeps {
  newId: () => string;
  now: () => string;
}

export function defaultDeps(): CommandDeps {
  return { newId: () => randomUUID(), now: () => new Date().toISOString() };
}

/**
 * Stable dedup key for a row that doesn't carry the bank's own transaction
 * id (a CSV export never does). Same (accountCode, date, amount,
 * description) always hashes to the same externalId, so re-uploading the
 * same statement — or an overlapping date range — never double-imports a
 * line. A genuine duplicate transaction (same account, date, amount,
 * description on the same day) is rare enough in bank exports that
 * collapsing it is the right default; a user who needs both keeps can still
 * post a manual verification for the second one.
 */
function csvRowHash(accountCode: string, row: BankTransactionImportRow): string {
  return createHash("sha256")
    .update(`${accountCode}|${row.date}|${row.amount}|${row.description}`)
    .digest("hex");
}

export interface ImportTransactionsInput {
  companyId: string;
  accountCode: string;
  source: BankTransactionSource;
  rows: BankTransactionImportRow[];
}

/**
 * ImportTransactions -> BankTransactionsImported.
 *
 * Filters out rows whose externalId (given, or derived via `csvRowHash`)
 * already exists for this account — the caller can re-submit an entire
 * statement or an overlapping sync window without creating duplicates.
 * Throws only if the whole batch turned out to be already-imported, so a
 * well-meaning re-upload gets a clear answer instead of a silent no-op.
 */
export function importTransactions(
  state: BankState,
  input: ImportTransactionsInput,
  deps: CommandDeps,
): EventDraft<BankTransactionsImported> {
  if (input.rows.length === 0) {
    throw new Error("importTransactions: no rows to import");
  }
  const existingIds = new Set(
    state.transactions.filter((t) => t.accountCode === input.accountCode).map((t) => t.externalId),
  );

  const seenInBatch = new Set<string>();
  const transactions: BankTransactionsImported["transactions"] = [];
  for (const row of input.rows) {
    if (!Number.isInteger(row.amount) || row.amount === 0) {
      throw new Error("importTransactions: amount must be a non-zero integer (minor units)");
    }
    if (!row.date) throw new Error("importTransactions: date is required");
    if (!row.description.trim()) throw new Error("importTransactions: description is required");

    const externalId = row.externalId ?? csvRowHash(input.accountCode, row);
    if (existingIds.has(externalId) || seenInBatch.has(externalId)) continue;
    seenInBatch.add(externalId);
    transactions.push({
      externalId,
      date: row.date,
      amount: row.amount,
      currency: row.currency ?? "SEK",
      description: row.description.trim(),
    });
  }

  if (transactions.length === 0) {
    throw new Error(
      `importTransactions: all ${input.rows.length} row(s) were already imported for account ${input.accountCode}`,
    );
  }

  return {
    id: deps.newId(),
    companyId: input.companyId,
    type: "BankTransactionsImported",
    occurredAt: deps.now(),
    payload: { accountCode: input.accountCode, source: input.source, transactions },
  };
}

export interface MatchTransactionInput {
  companyId: string;
  verificationId: string;
}

/** MatchTransaction -> TransactionMatched. Rule: a transaction can only be matched once at a time — clear it first to re-match. */
export function matchTransaction(
  transaction: BankTransaction,
  input: MatchTransactionInput,
  deps: CommandDeps,
): EventDraft<TransactionMatched> {
  if (transaction.matchedVerificationId) {
    throw new Error(
      `matchTransaction: transaction ${transaction.id} is already matched to verification ${transaction.matchedVerificationId}`,
    );
  }
  if (!input.verificationId) {
    throw new Error("matchTransaction: verificationId is required");
  }

  return {
    id: deps.newId(),
    companyId: input.companyId,
    type: "TransactionMatched",
    occurredAt: deps.now(),
    payload: { transactionId: transaction.id, verificationId: input.verificationId },
  };
}

export interface ClearMatchInput {
  companyId: string;
}

/** ClearMatch -> TransactionMatchCleared. Undoes a match — the transaction goes back to unreconciled. */
export function clearMatch(
  transaction: BankTransaction,
  input: ClearMatchInput,
  deps: CommandDeps,
): EventDraft<TransactionMatchCleared> {
  if (!transaction.matchedVerificationId) {
    throw new Error(`clearMatch: transaction ${transaction.id} is not matched`);
  }

  return {
    id: deps.newId(),
    companyId: input.companyId,
    type: "TransactionMatchCleared",
    occurredAt: deps.now(),
    payload: { transactionId: transaction.id },
  };
}
