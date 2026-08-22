/**
 * API integration tests.
 *
 * Not a re-test of business rules — the kernel's own test suite already
 * covers those exhaustively (invoice/bill lifecycle, partial payment,
 * overdue derivation, replay). These tests exist to prove the HTTP wiring
 * itself: routes call the right command with the right loaded state, status
 * codes are correct (201 on create, 404 on unknown ids, 400 on validation/
 * rule failures), and a full lifecycle survives a round trip through JSON.
 *
 * Runs Supertest directly against the Express app object (no listening
 * socket), against the real `businessos_test` database.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { newCompanyId, resetEvents, testPool } from "./helpers.js";

const pool = testPool();
const app = createApp(pool);

beforeEach(() => resetEvents(pool));
afterAll(() => pool.end());

describe("customers", () => {
  it("POST /customers creates a customer, GET /customers lists it", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/customers")
      .send({ companyId, name: "Ada Lovelace", email: "ada@acme.test" })
      .expect(201);
    expect(created.body.customerId).toEqual(expect.any(String));

    const list = await request(app).get(`/customers?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({ id: created.body.customerId, name: "Ada Lovelace" }),
    ]);
  });

  it("POST /customers without companyId is a 400", async () => {
    const res = await request(app)
      .post("/customers")
      .send({ name: "Ada" })
      .expect(400);
    expect(res.body.error).toMatch(/companyId is required/);
  });
});

describe("suppliers", () => {
  it("POST /suppliers creates a supplier, GET /suppliers lists it", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/suppliers")
      .send({ companyId, name: "Acme Supplies", email: "billing@acme.test" })
      .expect(201);
    expect(created.body.supplierId).toEqual(expect.any(String));

    const list = await request(app).get(`/suppliers?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({ id: created.body.supplierId, name: "Acme Supplies" }),
    ]);
  });
});

describe("invoice lifecycle over HTTP", () => {
  it("create -> send -> partial payment -> full payment -> paid", async () => {
    const companyId = newCompanyId();
    const customer = await request(app)
      .post("/customers")
      .send({ companyId, name: "Ada" })
      .expect(201);

    const invoice = await request(app)
      .post("/invoices")
      .send({
        companyId,
        customerId: customer.body.customerId,
        amount: 100000,
        dueDate: "2026-12-31",
      })
      .expect(201);
    const invoiceId = invoice.body.invoiceId;

    await request(app)
      .post(`/invoices/${invoiceId}/send`)
      .send({ companyId })
      .expect(200)
      .expect((res) => expect(res.body.status).toBe("sent"));

    const partial = await request(app)
      .post("/payments")
      .send({ companyId, invoiceId, amount: 40000 })
      .expect(201);
    expect(partial.body).toMatchObject({ status: "partially_paid", amountPaid: 40000 });

    const full = await request(app)
      .post("/payments")
      .send({ companyId, invoiceId, amount: 60000 })
      .expect(201);
    expect(full.body).toMatchObject({ status: "paid", amountPaid: 100000 });

    const invoices = await request(app).get(`/invoices?companyId=${companyId}`).expect(200);
    expect(invoices.body).toEqual([expect.objectContaining({ id: invoiceId, status: "paid" })]);

    const state = await request(app).get(`/state?companyId=${companyId}`).expect(200);
    expect(state.body.payments).toHaveLength(2);
  });

  it("sending an unknown invoice is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post(`/invoices/00000000-0000-0000-0000-000000000000/send`)
      .send({ companyId })
      .expect(404);
  });

  it("paying an unknown invoice is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/payments")
      .send({ companyId, invoiceId: "00000000-0000-0000-0000-000000000000", amount: 100 })
      .expect(404);
  });

  it("a payment exceeding the balance is a 400 with the kernel's rule error", async () => {
    const companyId = newCompanyId();
    const customer = await request(app)
      .post("/customers")
      .send({ companyId, name: "Ada" })
      .expect(201);
    const invoice = await request(app)
      .post("/invoices")
      .send({ companyId, customerId: customer.body.customerId, amount: 1000, dueDate: "2026-12-31" })
      .expect(201);
    await request(app).post(`/invoices/${invoice.body.invoiceId}/send`).send({ companyId }).expect(200);

    const res = await request(app)
      .post("/payments")
      .send({ companyId, invoiceId: invoice.body.invoiceId, amount: 5000 })
      .expect(400);
    expect(res.body.error).toMatch(/exceeds remaining balance/);
  });
});

describe("bill lifecycle over HTTP", () => {
  it("receive -> approve -> pay -> paid", async () => {
    const companyId = newCompanyId();
    const supplier = await request(app)
      .post("/suppliers")
      .send({ companyId, name: "Acme Supplies" })
      .expect(201);

    const bill = await request(app)
      .post("/bills")
      .send({ companyId, supplierId: supplier.body.supplierId, amount: 50000, dueDate: "2026-12-31" })
      .expect(201);
    const billId = bill.body.billId;

    await request(app)
      .post(`/bills/${billId}/approve`)
      .send({ companyId })
      .expect(200)
      .expect((res) => expect(res.body.status).toBe("approved"));

    const paid = await request(app)
      .post("/bill-payments")
      .send({ companyId, billId, amount: 50000 })
      .expect(201);
    expect(paid.body).toMatchObject({ status: "paid", amountPaid: 50000 });

    const bills = await request(app).get(`/bills?companyId=${companyId}`).expect(200);
    expect(bills.body).toEqual([expect.objectContaining({ id: billId, status: "paid" })]);
  });

  it("approving an unknown bill is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post(`/bills/00000000-0000-0000-0000-000000000000/approve`)
      .send({ companyId })
      .expect(404);
  });

  it("paying an unknown bill is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/bill-payments")
      .send({ companyId, billId: "00000000-0000-0000-0000-000000000000", amount: 100 })
      .expect(404);
  });
});

describe("expense claim lifecycle over HTTP", () => {
  it("submit -> approve -> reimburse -> reimbursed", async () => {
    const companyId = newCompanyId();

    const claim = await request(app)
      .post("/expenses")
      .send({ companyId, claimantName: "Ada Lovelace", description: "Conference travel", amount: 150000 })
      .expect(201);
    const expenseClaimId = claim.body.expenseClaimId;

    await request(app)
      .post(`/expenses/${expenseClaimId}/approve`)
      .send({ companyId })
      .expect(200)
      .expect((res) => expect(res.body.status).toBe("approved"));

    const reimbursed = await request(app)
      .post("/expense-reimbursements")
      .send({ companyId, expenseClaimId, amount: 150000 })
      .expect(201);
    expect(reimbursed.body).toMatchObject({ status: "reimbursed", amountReimbursed: 150000 });

    const claims = await request(app).get(`/expenses?companyId=${companyId}`).expect(200);
    expect(claims.body).toEqual([expect.objectContaining({ id: expenseClaimId, status: "reimbursed" })]);
  });

  it("approving an unknown claim is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post(`/expenses/00000000-0000-0000-0000-000000000000/approve`)
      .send({ companyId })
      .expect(404);
  });

  it("reimbursing an unknown claim is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/expense-reimbursements")
      .send({ companyId, expenseClaimId: "00000000-0000-0000-0000-000000000000", amount: 100 })
      .expect(404);
  });

  it("reimbursing before approval is a 400", async () => {
    const companyId = newCompanyId();
    const claim = await request(app)
      .post("/expenses")
      .send({ companyId, claimantName: "Ada", description: "Taxi", amount: 1000 })
      .expect(201);

    const res = await request(app)
      .post("/expense-reimbursements")
      .send({ companyId, expenseClaimId: claim.body.expenseClaimId, amount: 1000 })
      .expect(400);
    expect(res.body.error).toMatch(/has not been approved yet/);
  });
});

describe("auto-posting: business events post their own ledger entries", () => {
  it("sending an invoice and paying it books AR/revenue/VAT then bank/AR, with no manual verification call", async () => {
    const companyId = newCompanyId();
    const customer = await request(app).post("/customers").send({ companyId, name: "Ada" }).expect(201);
    const invoice = await request(app)
      .post("/invoices")
      .send({ companyId, customerId: customer.body.customerId, amount: 125000, dueDate: "2026-12-31" })
      .expect(201);
    const invoiceId = invoice.body.invoiceId;

    await request(app).post(`/invoices/${invoiceId}/send`).send({ companyId }).expect(200);
    await request(app).post("/payments").send({ companyId, invoiceId, amount: 125000 }).expect(201);

    const verifications = await request(app)
      .get(`/accounting/verifications?companyId=${companyId}`)
      .expect(200);
    expect(verifications.body).toHaveLength(2);

    const sentEntry = verifications.body.find((v: { description: string }) => v.description.includes("Invoice sent"));
    expect(sentEntry.rows).toEqual(
      expect.arrayContaining([
        { account: "1510", debit: 125000, credit: 0 },
        { account: "3001", debit: 0, credit: 100000 },
        { account: "2611", debit: 0, credit: 25000 },
      ]),
    );
    const paymentEntry = verifications.body.find((v: { description: string }) => v.description.includes("Payment received"));
    expect(paymentEntry.rows).toEqual(
      expect.arrayContaining([
        { account: "1930", debit: 125000, credit: 0 },
        { account: "1510", debit: 0, credit: 125000 },
      ]),
    );

    const trialBalance = await request(app).get(`/accounting/trial-balance?companyId=${companyId}`).expect(200);
    expect(trialBalance.body.balanced).toBe(true);
  });

  it("approving and paying a bill books the ledger without a manual verification call", async () => {
    const companyId = newCompanyId();
    const supplier = await request(app).post("/suppliers").send({ companyId, name: "Acme Supplies" }).expect(201);
    const bill = await request(app)
      .post("/bills")
      .send({ companyId, supplierId: supplier.body.supplierId, amount: 62500, dueDate: "2026-12-31" })
      .expect(201);
    const billId = bill.body.billId;

    await request(app).post(`/bills/${billId}/approve`).send({ companyId }).expect(200);
    await request(app).post("/bill-payments").send({ companyId, billId, amount: 62500 }).expect(201);

    const verifications = await request(app)
      .get(`/accounting/verifications?companyId=${companyId}`)
      .expect(200);
    expect(verifications.body).toHaveLength(2);

    const trialBalance = await request(app).get(`/accounting/trial-balance?companyId=${companyId}`).expect(200);
    expect(trialBalance.body.balanced).toBe(true);
  });

  it("approving and reimbursing an expense claim books the ledger without a manual verification call", async () => {
    const companyId = newCompanyId();
    const claim = await request(app)
      .post("/expenses")
      .send({ companyId, claimantName: "Ada Lovelace", description: "Conference travel", amount: 15000 })
      .expect(201);
    const expenseClaimId = claim.body.expenseClaimId;

    await request(app).post(`/expenses/${expenseClaimId}/approve`).send({ companyId }).expect(200);
    await request(app).post("/expense-reimbursements").send({ companyId, expenseClaimId, amount: 15000 }).expect(201);

    const verifications = await request(app)
      .get(`/accounting/verifications?companyId=${companyId}`)
      .expect(200);
    expect(verifications.body).toHaveLength(2);
    expect(verifications.body.map((v: { rows: unknown }) => v.rows)).toEqual([
      [
        { account: "6991", debit: 15000, credit: 0 },
        { account: "2890", debit: 0, credit: 15000 },
      ],
      [
        { account: "2890", debit: 15000, credit: 0 },
        { account: "1930", debit: 0, credit: 15000 },
      ],
    ]);

    const trialBalance = await request(app).get(`/accounting/trial-balance?companyId=${companyId}`).expect(200);
    expect(trialBalance.body.balanced).toBe(true);
  });
});

describe("bank feed & reconciliation over HTTP", () => {
  it("imports a CSV statement, auto-suggests a match against the auto-posted verification, and can be matched/unmatched", async () => {
    const companyId = newCompanyId();
    const customer = await request(app).post("/customers").send({ companyId, name: "Ada" }).expect(201);
    const invoice = await request(app)
      .post("/invoices")
      .send({ companyId, customerId: customer.body.customerId, amount: 12500, dueDate: "2026-12-31" })
      .expect(201);
    await request(app).post(`/invoices/${invoice.body.invoiceId}/send`).send({ companyId }).expect(200);
    await request(app).post("/payments").send({ companyId, invoiceId: invoice.body.invoiceId, amount: 12500 }).expect(201);

    const today = new Date().toISOString().slice(0, 10);
    const csv = `date,description,amount\n${today},Kundinbetalning,125.00`;
    const imported = await request(app)
      .post("/bank/transactions/import-csv")
      .send({ companyId, accountCode: "1930", csv })
      .expect(201);
    expect(imported.body).toEqual({ imported: 1 });

    const transactions = await request(app).get(`/bank/transactions?companyId=${companyId}`).expect(200);
    expect(transactions.body).toHaveLength(1);
    const transactionId = transactions.body[0].id;
    expect(transactions.body[0].matchedVerificationId).toBeNull();

    const suggestions = await request(app).get(`/bank/transactions/suggested-matches?companyId=${companyId}`).expect(200);
    expect(suggestions.body).toHaveLength(1);
    expect(suggestions.body[0].transactionId).toBe(transactionId);
    const verificationId = suggestions.body[0].verificationId;

    await request(app)
      .post(`/bank/transactions/${transactionId}/match`)
      .send({ companyId, verificationId })
      .expect(200);

    let after = await request(app).get(`/bank/transactions?companyId=${companyId}`).expect(200);
    expect(after.body[0].matchedVerificationId).toBe(verificationId);

    await request(app).post(`/bank/transactions/${transactionId}/unmatch`).send({ companyId }).expect(200);
    after = await request(app).get(`/bank/transactions?companyId=${companyId}`).expect(200);
    expect(after.body[0].matchedVerificationId).toBeNull();
  });

  it("re-importing the same CSV is a 400 (already imported), not a duplicate", async () => {
    const companyId = newCompanyId();
    const csv = "date,description,amount\n2026-01-15,Card fee,-25.00";
    await request(app).post("/bank/transactions/import-csv").send({ companyId, accountCode: "1930", csv }).expect(201);
    const res = await request(app)
      .post("/bank/transactions/import-csv")
      .send({ companyId, accountCode: "1930", csv })
      .expect(400);
    expect(res.body.error).toMatch(/already imported/);
  });

  it("matching an unknown transaction is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/bank/transactions/00000000-0000-0000-0000-000000000000/match")
      .send({ companyId, verificationId: "v1" })
      .expect(404);
  });

  it("live bank connection routes are 501 without Enable Banking credentials configured", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/bank/connect")
      .send({ companyId, redirectUrl: "https://example.test/callback", country: "SE", aspspName: "Swedbank" })
      .expect(501);
  });
});

describe("GET /events", () => {
  it("returns the raw event log in canonical order", async () => {
    const companyId = newCompanyId();
    await request(app).post("/customers").send({ companyId, name: "Ada" }).expect(201);
    await request(app).post("/suppliers").send({ companyId, name: "Acme" }).expect(201);

    const events = await request(app).get(`/events?companyId=${companyId}`).expect(200);
    expect(events.body.map((e: { type: string }) => e.type)).toEqual([
      "CustomerCreated",
      "SupplierCreated",
    ]);
    expect(events.body[0]).toEqual(
      expect.objectContaining({ seq: expect.any(Number), id: expect.any(String), companyId }),
    );
  });

  it("without companyId is a 400", async () => {
    await request(app).get("/events").expect(400);
  });
});

describe("GET /accounting/accounts", () => {
  it("returns the curated BAS chart for a company with no custom accounts yet", async () => {
    const companyId = newCompanyId();
    const res = await request(app).get("/accounting/accounts").query({ companyId }).expect(200);
    expect(res.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "1930", name: "Företagskonto/bank", class: "asset" }),
        expect.objectContaining({ code: "3001", class: "revenue" }),
      ]),
    );
  });

  it("includes a company's own custom accounts alongside the BAS template", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/accounting/accounts")
      .send({ companyId, code: "1931", name: "Savings account", class: "asset" })
      .expect(201);

    const res = await request(app).get("/accounting/accounts").query({ companyId }).expect(200);
    expect(res.body).toEqual(expect.arrayContaining([expect.objectContaining({ code: "1931", name: "Savings account", class: "asset" })]));
  });

  it("doesn't leak one company's custom accounts into another's", async () => {
    const companyA = newCompanyId();
    const companyB = newCompanyId();
    await request(app)
      .post("/accounting/accounts")
      .send({ companyId: companyA, code: "1931", name: "Company A's savings", class: "asset" })
      .expect(201);

    const res = await request(app).get("/accounting/accounts").query({ companyId: companyB }).expect(200);
    expect(res.body).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "1931" })]));
  });
});

describe("POST /accounting/accounts", () => {
  it("rejects a code that already exists in the BAS template", async () => {
    const companyId = newCompanyId();
    const res = await request(app)
      .post("/accounting/accounts")
      .send({ companyId, code: "1930", name: "Duplicate", class: "asset" })
      .expect(400);
    expect(res.body.error).toMatch(/already exists/);
  });

  it("rejects a malformed code", async () => {
    const companyId = newCompanyId();
    const res = await request(app)
      .post("/accounting/accounts")
      .send({ companyId, code: "abc", name: "Bad code", class: "asset" })
      .expect(400);
    expect(res.body.error).toMatch(/4-digit/);
  });

  it("lets a verification post against a newly created custom account", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/accounting/accounts")
      .send({ companyId, code: "1931", name: "Savings account", class: "asset" })
      .expect(201);

    await request(app)
      .post("/accounting/verifications")
      .send({
        companyId,
        date: "2024-01-01",
        description: "Transfer to savings",
        rows: [
          { account: "1930", debit: 0, credit: 10000 },
          { account: "1931", debit: 10000, credit: 0 },
        ],
      })
      .expect(201);
  });

  it("still rejects a verification against an account that was never created", async () => {
    const companyId = newCompanyId();
    const res = await request(app)
      .post("/accounting/verifications")
      .send({
        companyId,
        date: "2024-01-01",
        description: "Transfer to savings",
        rows: [
          { account: "1930", debit: 0, credit: 10000 },
          { account: "1932", debit: 10000, credit: 0 },
        ],
      })
      .expect(400);
    expect(res.body.error).toMatch(/unknown account/);
  });
});

describe("GET /accounting/verifications", () => {
  it("lists verifications posted for a company", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/accounting/verifications")
      .send({
        companyId,
        series: "A",
        date: "2026-01-15",
        description: "Test entry",
        rows: [
          { account: "1930", debit: 1000, credit: 0 },
          { account: "3001", debit: 0, credit: 1000 },
        ],
      })
      .expect(201);

    const list = await request(app).get(`/accounting/verifications?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({ id: created.body.verificationId, number: created.body.number }),
    ]);
  });
});

describe("POST /accounting/verifications/:id/reverse", () => {
  it("posts a mirrored reversal and marks the original as reversed", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/accounting/verifications")
      .send({
        companyId,
        date: "2026-01-15",
        description: "Original entry",
        rows: [
          { account: "1930", debit: 1000, credit: 0 },
          { account: "3001", debit: 0, credit: 1000 },
        ],
      })
      .expect(201);

    await request(app)
      .post(`/accounting/verifications/${created.body.verificationId}/reverse`)
      .send({ companyId, date: "2026-01-16" })
      .expect(201);

    const list = await request(app).get(`/accounting/verifications?companyId=${companyId}`).expect(200);
    expect(list.body).toHaveLength(2);
    expect(list.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: created.body.verificationId, reversed: true, reversedBy: expect.any(String) }),
        expect.objectContaining({ description: expect.stringContaining("Reversal of") }),
      ]),
    );
  });

  it("404s for a verification that doesn't exist", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post(`/accounting/verifications/does-not-exist/reverse`)
      .send({ companyId, date: "2026-01-16" })
      .expect(404);
  });
});

describe("GET /accounting/fiscal-years", () => {
  it("lists fiscal years opened for a company", async () => {
    const companyId = newCompanyId();
    const opened = await request(app)
      .post("/accounting/fiscal-years")
      .send({ companyId, startDate: "2026-01-01", endDate: "2026-12-31" })
      .expect(201);

    const list = await request(app).get(`/accounting/fiscal-years?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([expect.objectContaining({ id: opened.body.fiscalYearId, closed: false })]);
  });

  it("reflects a closed fiscal year", async () => {
    const companyId = newCompanyId();
    const opened = await request(app)
      .post("/accounting/fiscal-years")
      .send({ companyId, startDate: "2026-01-01", endDate: "2026-12-31" })
      .expect(201);
    await request(app)
      .post(`/accounting/fiscal-years/${opened.body.fiscalYearId}/close`)
      .send({ companyId })
      .expect(200);

    const list = await request(app).get(`/accounting/fiscal-years?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([expect.objectContaining({ id: opened.body.fiscalYearId, closed: true })]);
  });
});

describe("task actions", () => {
  async function seedTask(companyId: string) {
    const customer = await request(app).post("/customers").send({ companyId, name: "Ada" }).expect(201);
    const invoice = await request(app)
      .post("/invoices")
      .send({ companyId, customerId: customer.body.customerId, amount: 1000, dueDate: "2026-12-31" })
      .expect(201);
    // Creating an invoice drives invoice-workflow, which creates a SendInvoiceTask.
    const tasks = await request(app).get(`/tasks?companyId=${companyId}`).expect(200);
    return { invoiceId: invoice.body.invoiceId, taskId: tasks.body[0].id };
  }

  it("start -> complete moves a task through created -> in_progress -> completed", async () => {
    const companyId = newCompanyId();
    const { taskId } = await seedTask(companyId);

    const started = await request(app)
      .post(`/tasks/${taskId}/start`)
      .send({ companyId })
      .expect(200);
    expect(started.body).toMatchObject({ id: taskId, status: "in_progress" });

    const completed = await request(app)
      .post(`/tasks/${taskId}/complete`)
      .send({ companyId, output: { sent: true } })
      .expect(200);
    expect(completed.body).toMatchObject({ id: taskId, status: "completed", output: { sent: true } });
  });

  it("completing a task that hasn't been started is a 400", async () => {
    const companyId = newCompanyId();
    const { taskId } = await seedTask(companyId);

    const res = await request(app)
      .post(`/tasks/${taskId}/complete`)
      .send({ companyId })
      .expect(400);
    expect(res.body.error).toMatch(/must be "in_progress"/);
  });

  it("starting an unknown task is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/tasks/00000000-0000-0000-0000-000000000000/start")
      .send({ companyId })
      .expect(404);
  });
});

describe("payroll", () => {
  it("GET /payroll/tax-tables lists known table numbers", async () => {
    const res = await request(app).get("/payroll/tax-tables").expect(200);
    expect(res.body).toEqual(expect.arrayContaining([33]));
  });

  it("GET /payroll/municipalities lists municipalities with suggested tables", async () => {
    const res = await request(app).get("/payroll/municipalities").expect(200);
    expect(res.body).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "UPPSALA", suggestedTable: 33 })]),
    );
  });

  it("POST /employees creates an employee, GET /employees lists it", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/employees")
      .send({ companyId, name: "Ada Lovelace", monthlySalary: 35000_00, taxTable: 33 })
      .expect(201);
    expect(created.body.employeeId).toEqual(expect.any(String));

    const list = await request(app).get(`/employees?companyId=${companyId}`).expect(200);
    expect(list.body).toEqual([
      expect.objectContaining({ id: created.body.employeeId, name: "Ada Lovelace", status: "active" }),
    ]);
  });

  it("POST /employees/:id/terminate marks an employee terminated", async () => {
    const companyId = newCompanyId();
    const created = await request(app)
      .post("/employees")
      .send({ companyId, name: "Ada", monthlySalary: 1000, taxTable: 33 })
      .expect(201);

    const res = await request(app)
      .post(`/employees/${created.body.employeeId}/terminate`)
      .send({ companyId })
      .expect(200);
    expect(res.body).toMatchObject({ employeeId: created.body.employeeId, status: "terminated" });
  });

  it("terminating an unknown employee is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/employees/00000000-0000-0000-0000-000000000000/terminate")
      .send({ companyId })
      .expect(404);
  });

  it("payroll run lifecycle: create -> generate payslip -> finalize", async () => {
    const companyId = newCompanyId();
    const employee = await request(app)
      .post("/employees")
      .send({ companyId, name: "Ada", monthlySalary: 6850_00, taxTable: 33 })
      .expect(201);

    const run = await request(app)
      .post("/payroll-runs")
      .send({ companyId, year: 2026, month: 6 })
      .expect(201);

    const runsList = await request(app).get(`/payroll-runs?companyId=${companyId}`).expect(200);
    expect(runsList.body).toEqual([expect.objectContaining({ id: run.body.payrollRunId, status: "draft" })]);

    const payslip = await request(app)
      .post("/payslips")
      .send({ companyId, payrollRunId: run.body.payrollRunId, employeeId: employee.body.employeeId })
      .expect(201);
    expect(payslip.body).toMatchObject({ grossSalary: 6850_00, taxWithheld: 578_00 });

    const payslipsList = await request(app)
      .get(`/payslips?companyId=${companyId}&payrollRunId=${run.body.payrollRunId}`)
      .expect(200);
    expect(payslipsList.body).toHaveLength(1);

    const finalized = await request(app)
      .post(`/payroll-runs/${run.body.payrollRunId}/finalize`)
      .send({ companyId })
      .expect(200);
    expect(finalized.body).toMatchObject({ payrollRunId: run.body.payrollRunId, status: "finalized" });
  });

  it("generating a payslip against an unknown payroll run is a 404", async () => {
    const companyId = newCompanyId();
    const employee = await request(app)
      .post("/employees")
      .send({ companyId, name: "Ada", monthlySalary: 1000, taxTable: 33 })
      .expect(201);

    await request(app)
      .post("/payslips")
      .send({ companyId, payrollRunId: "00000000-0000-0000-0000-000000000000", employeeId: employee.body.employeeId })
      .expect(404);
  });

  it("finalizing an unknown payroll run is a 404", async () => {
    const companyId = newCompanyId();
    await request(app)
      .post("/payroll-runs/00000000-0000-0000-0000-000000000000/finalize")
      .send({ companyId })
      .expect(404);
  });
});
