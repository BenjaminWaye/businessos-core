/**
 * Projection engine for the bank module: events -> BankState.
 *
 * Same guarantees as every other module's projection (kernel, accounting-se,
 * expenses): pure, canonical ordering, ignores event types it doesn't
 * recognize — this is the same shared log every other module reads.
 */

import { compareEvents, type StoredEvent } from "@businessos/kernel";
import {
  initialBankState,
  type BankState,
  type BankTransaction,
  type BankTransactionsImported,
  type TransactionMatchCleared,
  type TransactionMatched,
} from "./types.js";

function apply(state: BankState, event: StoredEvent): BankState {
  switch (event.type) {
    case "BankTransactionsImported": {
      const p = event.payload as BankTransactionsImported;
      const imported: BankTransaction[] = p.transactions.map((t) => ({
        id: `${event.id}:${t.externalId}`,
        accountCode: p.accountCode,
        date: t.date,
        amount: t.amount,
        currency: t.currency,
        description: t.description,
        externalId: t.externalId,
        source: p.source,
        matchedVerificationId: null,
        importedAt: event.occurredAt,
      }));
      return { ...state, transactions: [...state.transactions, ...imported] };
    }

    case "TransactionMatched": {
      const p = event.payload as TransactionMatched;
      return {
        ...state,
        transactions: state.transactions.map((t) =>
          t.id === p.transactionId ? { ...t, matchedVerificationId: p.verificationId } : t,
        ),
      };
    }

    case "TransactionMatchCleared": {
      const p = event.payload as TransactionMatchCleared;
      return {
        ...state,
        transactions: state.transactions.map((t) =>
          t.id === p.transactionId ? { ...t, matchedVerificationId: null } : t,
        ),
      };
    }

    // Non-bank events (e.g. VerificationCreated, InvoiceSent) are ignored,
    // not an error — this log is shared with every other module.
    default:
      return state;
  }
}

export function projectBank(events: readonly StoredEvent[]): BankState {
  return [...events].sort(compareEvents).reduce(apply, initialBankState());
}
