/**
 * Replay: rebuild bank state from the shared event log.
 *
 * Reuses the kernel's `EventStore` directly — this module has no database of
 * its own, same pattern as replayAccounting/replayExpenses.
 */

import type { EventStore } from "@businessos/kernel";
import { projectBank } from "./projection.js";
import type { BankState } from "./types.js";

export async function replayBank(store: EventStore, companyId: string): Promise<BankState> {
  const events = await store.byCompany(companyId);
  return projectBank(events);
}
