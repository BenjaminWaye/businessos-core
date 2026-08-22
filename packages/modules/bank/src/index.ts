/**
 * @businessos/bank — public surface (Milestone 4: bank feed & reconciliation).
 *
 * Raw bank transactions (CSV or a live Enable Banking connection) and
 * matching them against verifications accounting-se already posted. Built
 * entirely on the kernel's public API plus read-only types from
 * accounting-se (for matching) — same pattern as every other module.
 */

export type {
  BankTransaction,
  BankTransactionSource,
  BankTransactionImportRow,
  BankTransactionsImported,
  TransactionMatched,
  TransactionMatchCleared,
  BankState,
  BankEventMap,
  BankEventType,
} from "./types.js";
export { initialBankState } from "./types.js";

export { projectBank } from "./projection.js";
export { replayBank } from "./replay.js";

export type { CommandDeps, ImportTransactionsInput, MatchTransactionInput, ClearMatchInput } from "./commands.js";
export { defaultDeps, importTransactions, matchTransaction, clearMatch } from "./commands.js";

export type { MatchCandidate } from "./matching.js";
export { suggestMatches } from "./matching.js";

export { parseCsvTransactions } from "./csv.js";

export type {
  EnableBankingConfig,
  StartAuthorizationInput,
  StartAuthorizationResult,
  EnableBankingAccount,
  EnableBankingTransaction,
} from "./enablebanking-client.js";
export { EnableBankingClient, buildJwt, configFromEnv } from "./enablebanking-client.js";
