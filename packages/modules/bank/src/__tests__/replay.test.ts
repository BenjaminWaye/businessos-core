/**
 * Integration test — proves bank events replay deterministically from the
 * shared log, same guarantee as every other module.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { EventStore, type Pool } from "@businessos/kernel";
import { replayBank } from "../replay.js";
import { importTransactions, matchTransaction, clearMatch, defaultDeps } from "../commands.js";
import { initialBankState } from "../types.js";
import { resetEvents, testPool } from "./helpers.js";

const pool: Pool = testPool();
const store = new EventStore(pool);

beforeEach(() => resetEvents(pool));
afterAll(() => pool.end());

const COMPANY = "00000000-0000-0000-0000-000000000050";

describe("bank replay", () => {
  it("imports, matches, and clears a match, replaying deterministically", async () => {
    const deps = defaultDeps();

    const importDraft = importTransactions(
      initialBankState(),
      {
        companyId: COMPANY,
        accountCode: "1930",
        source: "csv",
        rows: [{ date: "2026-03-01", amount: 12500, description: "Card payment" }],
      },
      deps,
    );
    await store.append([importDraft]);

    let state = await replayBank(store, COMPANY);
    expect(state.transactions).toHaveLength(1);
    const transaction = state.transactions[0]!;
    expect(transaction.matchedVerificationId).toBeNull();

    const matchDraft = matchTransaction(transaction, { companyId: COMPANY, verificationId: "ver-1" }, deps);
    await store.append([matchDraft]);
    state = await replayBank(store, COMPANY);
    expect(state.transactions[0]!.matchedVerificationId).toBe("ver-1");

    const clearDraft = clearMatch(state.transactions[0]!, { companyId: COMPANY }, deps);
    await store.append([clearDraft]);
    state = await replayBank(store, COMPANY);
    expect(state.transactions[0]!.matchedVerificationId).toBeNull();

    const first = await replayBank(store, COMPANY);
    const second = await replayBank(store, COMPANY);
    expect(second).toEqual(first);
  });
});
