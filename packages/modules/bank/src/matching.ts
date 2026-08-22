/**
 * Matching engine: suggests which unmatched bank transaction corresponds to
 * which unreconciled ledger verification. Pure and read-only — it never
 * emits an event itself; a human (or a future auto-confirm policy) turns a
 * suggestion into a real match via `matchTransaction`.
 *
 * The heuristic: same BAS account, the verification's row on that account
 * has a debit (for a money-in transaction) or credit (money-out) equal to
 * the transaction's absolute amount, dated within a week of each other, and
 * the verification isn't already claimed by a better-fitting transaction in
 * the same pass. This catches the common case — an auto-posted payment
 * verification and the bank line that cleared it — without needing any
 * shared identifier between accounting-se and a bank feed.
 */

import type { Verification } from "@businessos/accounting-se";
import type { BankTransaction } from "./types.js";

export interface MatchCandidate {
  transactionId: string;
  verificationId: string;
  confidence: "exact" | "likely";
  dateDiffDays: number;
}

const MAX_DATE_DIFF_DAYS = 7;
const EXACT_DATE_DIFF_DAYS = 1;

function daysBetween(a: string, b: string): number {
  const ms = new Date(a).getTime() - new Date(b).getTime();
  return Math.abs(ms) / (1000 * 60 * 60 * 24);
}

export function suggestMatches(
  transactions: readonly BankTransaction[],
  verifications: readonly Verification[],
): MatchCandidate[] {
  const claimedVerificationIds = new Set(
    transactions.filter((t) => t.matchedVerificationId).map((t) => t.matchedVerificationId as string),
  );
  const candidates: MatchCandidate[] = [];

  for (const tx of transactions) {
    if (tx.matchedVerificationId) continue;

    let best: { verificationId: string; dateDiffDays: number } | null = null;
    for (const v of verifications) {
      if (v.reversed || claimedVerificationIds.has(v.id)) continue;
      const row = v.rows.find((r) => r.account === tx.accountCode);
      if (!row) continue;

      const expectedAmount = tx.amount >= 0 ? row.debit : row.credit;
      if (expectedAmount !== Math.abs(tx.amount)) continue;

      const dateDiffDays = daysBetween(tx.date, v.date);
      if (dateDiffDays > MAX_DATE_DIFF_DAYS) continue;
      if (!best || dateDiffDays < best.dateDiffDays) best = { verificationId: v.id, dateDiffDays };
    }

    if (best) {
      candidates.push({
        transactionId: tx.id,
        verificationId: best.verificationId,
        confidence: best.dateDiffDays <= EXACT_DATE_DIFF_DAYS ? "exact" : "likely",
        dateDiffDays: best.dateDiffDays,
      });
      // Greedy reservation: don't suggest the same verification for a second
      // transaction in this pass, even though a later iteration might also
      // fit — one bank line, one ledger entry, in the common case.
      claimedVerificationIds.add(best.verificationId);
    }
  }

  return candidates;
}
