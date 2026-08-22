/**
 * Translator: M2 business events MAY generate accounting entries, but the
 * kernel never generates accounting logic — that rule is implemented here,
 * entirely outside the kernel. These are pure functions: business entity in,
 * verification input out. Nothing is appended by this file; the caller
 * decides whether/when to call `createVerification` with the result (see
 * apps/api or the demo script for the wiring).
 *
 * Swedish standard VAT (25%) is assumed, and invoice/bill `amount` is treated
 * as VAT-inclusive (gross) — i.e. what the customer actually pays/what you
 * actually owe. The net/VAT split is derived by subtraction from the gross
 * amount (`vat = gross - net`), not computed independently, so the two legs
 * always sum to exactly the gross amount in integer minor units — no penny
 * left unbalanced by rounding.
 */

import type { Bill, BillPayment, Invoice, Payment } from "@businessos/kernel";
import type { ExpenseClaim, ExpenseReimbursement } from "@businessos/expenses";
import type { CreateVerificationInput } from "./commands.js";
import type { VerificationRow } from "./types.js";

const VAT_RATE = 0.25;

function splitVat(gross: number): { net: number; vat: number } {
  const net = Math.round(gross / (1 + VAT_RATE));
  return { net, vat: gross - net };
}

type Draft = Omit<CreateVerificationInput, "companyId">;

/**
 * InvoiceSent -> Dr Kundfordringar (1510) / Cr Försäljning (3001) + Utgående moms (2611).
 *
 * `date` must be the InvoiceSent event's own `occurredAt` (not
 * `invoice.createdAt`) — the invoice entity never records when it was sent,
 * only when it was created, and those can be days apart. Dating the entry
 * by creation would post revenue into the wrong accounting period.
 */
export function invoiceSentToVerification(invoice: Invoice, sourceEventId: string, date: string): Draft {
  const { net, vat } = splitVat(invoice.amount);
  const rows: VerificationRow[] = [
    { account: "1510", debit: invoice.amount, credit: 0 },
    { account: "3001", debit: 0, credit: net },
    { account: "2611", debit: 0, credit: vat },
  ];
  return {
    date: date.slice(0, 10),
    description: `Invoice sent to customer ${invoice.customerId}`,
    sourceEventId,
    rows,
  };
}

/** PaymentRegistered -> Dr Bank (1930) / Cr Kundfordringar (1510). */
export function paymentToVerification(payment: Payment, sourceEventId: string): Draft {
  const rows: VerificationRow[] = [
    { account: "1930", debit: payment.amount, credit: 0 },
    { account: "1510", debit: 0, credit: payment.amount },
  ];
  return {
    date: payment.registeredAt.slice(0, 10),
    description: `Payment received for invoice ${payment.invoiceId}`,
    sourceEventId,
    rows,
  };
}

/**
 * BillApproved -> Dr Inköp (4010) + Ingående moms (2641) / Cr Leverantörsskulder (2440).
 *
 * `date` must be the BillApproved event's own `occurredAt` (not
 * `bill.createdAt`, which is when the bill was *received*, not approved) —
 * same reasoning as `invoiceSentToVerification`.
 */
export function billApprovedToVerification(bill: Bill, sourceEventId: string, date: string): Draft {
  const { net, vat } = splitVat(bill.amount);
  const rows: VerificationRow[] = [
    { account: "4010", debit: net, credit: 0 },
    { account: "2641", debit: vat, credit: 0 },
    { account: "2440", debit: 0, credit: bill.amount },
  ];
  return {
    date: date.slice(0, 10),
    description: `Bill approved from supplier ${bill.supplierId}`,
    sourceEventId,
    rows,
  };
}

/** BillPaymentRegistered -> Dr Leverantörsskulder (2440) / Cr Bank (1930). */
export function billPaymentToVerification(billPayment: BillPayment, sourceEventId: string): Draft {
  const rows: VerificationRow[] = [
    { account: "2440", debit: billPayment.amount, credit: 0 },
    { account: "1930", debit: 0, credit: billPayment.amount },
  ];
  return {
    date: billPayment.registeredAt.slice(0, 10),
    description: `Payment made for bill ${billPayment.billId}`,
    sourceEventId,
    rows,
  };
}

/**
 * ExpenseClaimApproved -> Dr Övriga externa kostnader (6991) / Cr Övriga
 * kortfristiga skulder (2890). An approved claim is a liability to the
 * claimant (a debt owed to them, exactly like a supplier bill) until it's
 * reimbursed — no VAT split, since a claim is a lump reimbursable amount,
 * not a purchase with its own invoice line.
 */
export function expenseClaimApprovedToVerification(claim: ExpenseClaim, sourceEventId: string, date: string): Draft {
  const rows: VerificationRow[] = [
    { account: "6991", debit: claim.amount, credit: 0 },
    { account: "2890", debit: 0, credit: claim.amount },
  ];
  return {
    date: date.slice(0, 10),
    description: `Expense claim approved for ${claim.claimantName}`,
    sourceEventId,
    rows,
  };
}

/** ExpenseReimbursementRegistered -> Dr Övriga kortfristiga skulder (2890) / Cr Bank (1930). */
export function expenseReimbursementToVerification(
  reimbursement: ExpenseReimbursement,
  sourceEventId: string,
): Draft {
  const rows: VerificationRow[] = [
    { account: "2890", debit: reimbursement.amount, credit: 0 },
    { account: "1930", debit: 0, credit: reimbursement.amount },
  ];
  return {
    date: reimbursement.registeredAt.slice(0, 10),
    description: `Reimbursement paid for expense claim ${reimbursement.expenseClaimId}`,
    sourceEventId,
    rows,
  };
}
