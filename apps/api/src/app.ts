/**
 * Milestone 2 — minimal HTTP surface over the kernel.
 *
 * Thin and deliberately dumb: every route does input parsing -> load any
 * state a command needs -> call the command -> append -> respond with the
 * freshly replayed state. No business logic lives here; it all lives in
 * @businessos/kernel. This is a visualization/integration layer, not a
 * second copy of the domain.
 */

import express, { type Request, type Response, type NextFunction } from "express";
import {
  EventStore,
  replayCompany,
  createCustomer,
  createSupplier,
  createInvoice,
  sendInvoice,
  registerPayment,
  receiveBill,
  approveBill,
  registerBillPayment,
  defaultDeps,
  type Pool,
} from "@businessos/kernel";
import {
  BAS_ACCOUNTS,
  replayAccounting,
  createVerification,
  reverseVerification,
  createAccount,
  openFiscalYear,
  closeFiscalYear,
  trialBalance,
  incomeStatement,
  balanceSheet,
  computeVatReport,
  exportSie4,
  invoiceSentToVerification,
  paymentToVerification,
  billApprovedToVerification,
  billPaymentToVerification,
  expenseClaimApprovedToVerification,
  expenseReimbursementToVerification,
  defaultDeps as accountingDefaultDeps,
} from "@businessos/accounting-se";
import {
  reactToEvent,
  replayWorkflows,
  startTask,
  applyTaskResult,
  WORKFLOW_REGISTRY,
  defaultDeps as workflowDefaultDeps,
} from "@businessos/workflows";
import {
  replayExpenses,
  submitExpenseClaim,
  approveExpenseClaim,
  registerExpenseReimbursement,
  defaultDeps as expensesDefaultDeps,
} from "@businessos/expenses";
import {
  replayPayroll,
  addEmployee,
  terminateEmployee,
  createPayrollRun,
  finalizePayrollRun,
  generatePayslip,
  WITHHOLDING_TABLE_NUMBERS,
  listMunicipalities,
  suggestTaxTable,
  defaultDeps as payrollDefaultDeps,
} from "@businessos/payroll";
import {
  replayBank,
  importTransactions,
  matchTransaction,
  clearMatch,
  suggestMatches,
  parseCsvTransactions,
  EnableBankingClient,
  configFromEnv,
  defaultDeps as bankDefaultDeps,
} from "@businessos/bank";

export function createApp(pool: Pool): express.Express {
  const store = new EventStore(pool);
  const deps = defaultDeps();
  const accountingDeps = accountingDefaultDeps();
  const workflowDeps = workflowDefaultDeps();
  const expensesDeps = expensesDefaultDeps();
  const payrollDeps = payrollDefaultDeps();
  const bankDeps = bankDefaultDeps();
  const enableBankingConfig = configFromEnv();
  const app = express();
  app.use(express.json());

  function requireCompanyId(value: unknown): string {
    if (typeof value !== "string" || value.trim() === "") {
      throw new HttpError(400, "companyId is required");
    }
    return value;
  }

  /**
   * Auto-posting: translate a just-appended business fact into a ledger
   * verification and append it too, in the same request. This is the only
   * thing that stands between "the ledger" and "a diary of things a human
   * remembered to also type into the ledger" — every route below that
   * changes AR/AP/cash state calls this immediately after appending its own
   * domain event, mirroring how `reactToEvent` drives the workflow engine.
   */
  async function autoPost(
    companyId: string,
    draft: { date: string; description: string; sourceEventId?: string | null; rows: { account: string; debit: number; credit: number }[] },
  ): Promise<void> {
    const accounting = await replayAccounting(store, companyId);
    const verification = createVerification(accounting, { companyId, ...draft }, accountingDeps);
    await store.append([verification]);
  }

  app.post("/customers", asyncRoute(async (req, res) => {
    const { companyId, name, email } = req.body ?? {};
    const draft = createCustomer({ companyId: requireCompanyId(companyId), name, email }, deps);
    await store.append([draft]);
    res.status(201).json({ customerId: draft.payload.customerId });
  }));

  app.get("/customers", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayCompany(store, companyId);
    res.json(state.customers);
  }));

  app.post("/suppliers", asyncRoute(async (req, res) => {
    const { companyId, name, email } = req.body ?? {};
    const draft = createSupplier({ companyId: requireCompanyId(companyId), name, email }, deps);
    await store.append([draft]);
    res.status(201).json({ supplierId: draft.payload.supplierId });
  }));

  app.get("/suppliers", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayCompany(store, companyId);
    res.json(state.suppliers);
  }));

  app.post("/invoices", asyncRoute(async (req, res) => {
    const { companyId, customerId, amount, currency, dueDate } = req.body ?? {};
    const draft = createInvoice(
      { companyId: requireCompanyId(companyId), customerId, amount, currency, dueDate },
      deps,
    );
    const [stored] = await store.append([draft]);
    // InvoiceCreated is a workflow trigger — the engine reacts and may post
    // WorkflowStarted/TaskCreated. This route never decides that itself.
    await reactToEvent(store, stored!, WORKFLOW_REGISTRY, workflowDeps);
    res.status(201).json({ invoiceId: draft.payload.invoiceId });
  }));

  app.get("/invoices", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayCompany(store, companyId);
    res.json(state.invoices);
  }));

  app.post("/invoices/:id/send", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayCompany(store, companyId);
    const invoice = state.invoices.find((i) => i.id === req.params["id"]);
    if (!invoice) throw new HttpError(404, "invoice not found");

    const draft = sendInvoice(invoice, { companyId }, deps);
    const [stored] = await store.append([draft]);
    await reactToEvent(store, stored!, WORKFLOW_REGISTRY, workflowDeps);
    const after = await replayCompany(store, companyId);
    const sentInvoice = after.invoices.find((i) => i.id === invoice.id)!;
    await autoPost(companyId, invoiceSentToVerification(sentInvoice, stored!.id, stored!.occurredAt));
    res.status(200).json({ invoiceId: invoice.id, status: "sent" });
  }));

  app.post("/payments", asyncRoute(async (req, res) => {
    const { companyId, invoiceId, amount } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayCompany(store, company);
    const invoice = state.invoices.find((i) => i.id === invoiceId);
    if (!invoice) throw new HttpError(404, "invoice not found");

    const draft = registerPayment(invoice, { companyId: company, amount }, deps);
    const [stored] = await store.append([draft]);
    await reactToEvent(store, stored!, WORKFLOW_REGISTRY, workflowDeps);
    const after = await replayCompany(store, company);
    const payment = after.payments.find((p) => p.invoiceId === invoiceId && p.id === draft.payload.paymentId)!;
    await autoPost(company, paymentToVerification(payment, stored!.id));
    res.status(201).json(after.invoices.find((i) => i.id === invoiceId));
  }));

  app.post("/bills", asyncRoute(async (req, res) => {
    const { companyId, supplierId, amount, currency, dueDate } = req.body ?? {};
    const draft = receiveBill(
      { companyId: requireCompanyId(companyId), supplierId, amount, currency, dueDate },
      deps,
    );
    await store.append([draft]);
    res.status(201).json({ billId: draft.payload.billId });
  }));

  app.get("/bills", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayCompany(store, companyId);
    res.json(state.bills);
  }));

  app.post("/bills/:id/approve", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayCompany(store, companyId);
    const bill = state.bills.find((b) => b.id === req.params["id"]);
    if (!bill) throw new HttpError(404, "bill not found");

    const draft = approveBill(bill, { companyId }, deps);
    const [stored] = await store.append([draft]);
    const after = await replayCompany(store, companyId);
    const approvedBill = after.bills.find((b) => b.id === bill.id)!;
    await autoPost(companyId, billApprovedToVerification(approvedBill, stored!.id, stored!.occurredAt));
    res.status(200).json({ billId: bill.id, status: "approved" });
  }));

  app.post("/bill-payments", asyncRoute(async (req, res) => {
    const { companyId, billId, amount } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayCompany(store, company);
    const bill = state.bills.find((b) => b.id === billId);
    if (!bill) throw new HttpError(404, "bill not found");

    const draft = registerBillPayment(bill, { companyId: company, amount }, deps);
    const [stored] = await store.append([draft]);
    const after = await replayCompany(store, company);
    const billPayment = after.billPayments.find((p) => p.id === draft.payload.billPaymentId)!;
    await autoPost(company, billPaymentToVerification(billPayment, stored!.id));
    res.status(201).json(after.bills.find((b) => b.id === billId));
  }));

  app.get("/accounting/accounts", asyncRoute(async (req, res) => {
    // The static BAS template plus whatever this company has added itself
    // (see POST below) -- company-scoped like every other route, since the
    // custom half of the chart genuinely differs per company.
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json([...BAS_ACCOUNTS, ...accounting.customAccounts]);
  }));

  app.post("/accounting/accounts", asyncRoute(async (req, res) => {
    const { companyId, code, name, class: accountClass } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const accounting = await replayAccounting(store, company);
    const draft = createAccount(accounting, { companyId: company, code, name, class: accountClass }, accountingDeps);
    await store.append([draft]);
    res.status(201).json({ accountId: draft.payload.accountId, code: draft.payload.code });
  }));

  app.get("/accounting/verifications", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json(accounting.verifications);
  }));

  app.post("/accounting/verifications", asyncRoute(async (req, res) => {
    const { companyId, series, date, description, rows, sourceEventId } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const accounting = await replayAccounting(store, company);
    const draft = createVerification(
      accounting,
      { companyId: company, series, date, description, rows, sourceEventId },
      accountingDeps,
    );
    await store.append([draft]);
    res.status(201).json({ verificationId: draft.payload.verificationId, number: draft.payload.number });
  }));

  app.post("/accounting/verifications/:id/reverse", asyncRoute(async (req, res) => {
    const { companyId, date, description } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const accounting = await replayAccounting(store, company);
    const verification = accounting.verifications.find((v) => v.id === req.params["id"]);
    if (!verification) throw new HttpError(404, "verification not found");

    const draft = reverseVerification(accounting, verification, { companyId: company, date, description }, accountingDeps);
    await store.append([draft]);
    res.status(201).json({ verificationId: draft.payload.verificationId, number: draft.payload.number });
  }));

  app.get("/accounting/fiscal-years", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json(accounting.fiscalYears);
  }));

  app.post("/accounting/fiscal-years", asyncRoute(async (req, res) => {
    const { companyId, startDate, endDate } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const accounting = await replayAccounting(store, company);
    const draft = openFiscalYear(accounting, { companyId: company, startDate, endDate }, accountingDeps);
    await store.append([draft]);
    res.status(201).json({ fiscalYearId: draft.payload.fiscalYearId });
  }));

  app.post("/accounting/fiscal-years/:id/close", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const accounting = await replayAccounting(store, companyId);
    const fiscalYear = accounting.fiscalYears.find((f) => f.id === req.params["id"]);
    if (!fiscalYear) throw new HttpError(404, "fiscal year not found");

    const draft = closeFiscalYear(fiscalYear, { companyId }, accountingDeps);
    await store.append([draft]);
    res.status(200).json({ fiscalYearId: fiscalYear.id, closed: true });
  }));

  app.get("/accounting/trial-balance", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json(trialBalance(accounting.verifications, accounting.customAccounts));
  }));

  app.get("/accounting/income-statement", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json(incomeStatement(accounting.verifications, accounting.customAccounts));
  }));

  app.get("/accounting/balance-sheet", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accounting = await replayAccounting(store, companyId);
    res.json(balanceSheet(accounting.verifications, accounting.customAccounts));
  }));

  app.get("/accounting/vat-report", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const periodStart = String(req.query["periodStart"] ?? "");
    const periodEnd = String(req.query["periodEnd"] ?? "");
    const accounting = await replayAccounting(store, companyId);
    res.json(computeVatReport(accounting.verifications, periodStart, periodEnd));
  }));

  app.get("/accounting/sie", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const fiscalYearId = String(req.query["fiscalYearId"] ?? "");
    const orgNumber = String(req.query["orgNumber"] ?? "");
    const name = String(req.query["name"] ?? "");
    const accounting = await replayAccounting(store, companyId);
    const fiscalYear = accounting.fiscalYears.find((f) => f.id === fiscalYearId);
    if (!fiscalYear) throw new HttpError(404, "fiscal year not found");

    const text = exportSie4(
      { orgNumber, name },
      { startDate: fiscalYear.startDate, endDate: fiscalYear.endDate },
      accounting.verifications,
    );
    res.type("text/plain").send(text);
  }));

  app.get("/workflows", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const workflows = await replayWorkflows(store, companyId);
    res.json(workflows.instances);
  }));

  app.get("/tasks", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const workflows = await replayWorkflows(store, companyId);
    res.json(workflows.tasks);
  }));

  app.post("/tasks/:id/start", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const workflows = await replayWorkflows(store, companyId);
    const task = workflows.tasks.find((t) => t.id === req.params["id"]);
    if (!task) throw new HttpError(404, "task not found");

    const draft = startTask(task, { companyId }, workflowDeps);
    await store.append([draft]);
    const after = await replayWorkflows(store, companyId);
    res.status(200).json(after.tasks.find((t) => t.id === task.id));
  }));

  app.post("/tasks/:id/complete", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const workflows = await replayWorkflows(store, companyId);
    const task = workflows.tasks.find((t) => t.id === req.params["id"]);
    if (!task) throw new HttpError(404, "task not found");

    const draft = applyTaskResult(
      task,
      { companyId, result: { taskId: task.id, status: "completed", output: req.body?.output } },
      workflowDeps,
    );
    await store.append([draft]);
    const after = await replayWorkflows(store, companyId);
    res.status(200).json(after.tasks.find((t) => t.id === task.id));
  }));

  app.get("/events", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    res.json(await store.byCompany(companyId));
  }));

  app.post("/expenses", asyncRoute(async (req, res) => {
    const { companyId, claimantName, claimantEmail, description, amount, currency } = req.body ?? {};
    const draft = submitExpenseClaim(
      { companyId: requireCompanyId(companyId), claimantName, claimantEmail, description, amount, currency },
      expensesDeps,
    );
    await store.append([draft]);
    res.status(201).json({ expenseClaimId: draft.payload.expenseClaimId });
  }));

  app.get("/expenses", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayExpenses(store, companyId);
    res.json(state.claims);
  }));

  app.post("/expenses/:id/approve", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayExpenses(store, companyId);
    const claim = state.claims.find((c) => c.id === req.params["id"]);
    if (!claim) throw new HttpError(404, "expense claim not found");

    const draft = approveExpenseClaim(claim, { companyId }, expensesDeps);
    const [stored] = await store.append([draft]);
    const after = await replayExpenses(store, companyId);
    const approvedClaim = after.claims.find((c) => c.id === claim.id)!;
    await autoPost(companyId, expenseClaimApprovedToVerification(approvedClaim, stored!.id, stored!.occurredAt));
    res.status(200).json({ expenseClaimId: claim.id, status: "approved" });
  }));

  app.post("/expense-reimbursements", asyncRoute(async (req, res) => {
    const { companyId, expenseClaimId, amount } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayExpenses(store, company);
    const claim = state.claims.find((c) => c.id === expenseClaimId);
    if (!claim) throw new HttpError(404, "expense claim not found");

    const draft = registerExpenseReimbursement(claim, { companyId: company, amount }, expensesDeps);
    const [stored] = await store.append([draft]);
    const after = await replayExpenses(store, company);
    const reimbursement = after.reimbursements.find((r) => r.id === draft.payload.reimbursementId)!;
    await autoPost(company, expenseReimbursementToVerification(reimbursement, stored!.id));
    res.status(201).json(after.claims.find((c) => c.id === expenseClaimId));
  }));

  app.post("/employees", asyncRoute(async (req, res) => {
    const { companyId, name, email, personalNumber, birthDate, monthlySalary, taxTable } = req.body ?? {};
    const draft = addEmployee(
      { companyId: requireCompanyId(companyId), name, email, personalNumber, birthDate, monthlySalary, taxTable },
      payrollDeps,
    );
    await store.append([draft]);
    res.status(201).json({ employeeId: draft.payload.employeeId });
  }));

  app.get("/employees", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayPayroll(store, companyId);
    res.json(state.employees);
  }));

  app.post("/employees/:id/terminate", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayPayroll(store, companyId);
    const employee = state.employees.find((e) => e.id === req.params["id"]);
    if (!employee) throw new HttpError(404, "employee not found");

    const draft = terminateEmployee(employee, { companyId }, payrollDeps);
    await store.append([draft]);
    res.status(200).json({ employeeId: employee.id, status: "terminated" });
  }));

  app.get("/payroll/tax-tables", asyncRoute(async (_req, res) => {
    res.json(WITHHOLDING_TABLE_NUMBERS);
  }));

  app.get("/payroll/municipalities", asyncRoute(async (_req, res) => {
    res.json(listMunicipalities().map((name) => ({ name, suggestedTable: suggestTaxTable(name) })));
  }));

  app.post("/payroll-runs", asyncRoute(async (req, res) => {
    const { companyId, year, month } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayPayroll(store, company);
    const draft = createPayrollRun(state, { companyId: company, year, month }, payrollDeps);
    await store.append([draft]);
    res.status(201).json({ payrollRunId: draft.payload.payrollRunId });
  }));

  app.get("/payroll-runs", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const state = await replayPayroll(store, companyId);
    res.json(state.payrollRuns);
  }));

  app.post("/payroll-runs/:id/finalize", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayPayroll(store, companyId);
    const run = state.payrollRuns.find((r) => r.id === req.params["id"]);
    if (!run) throw new HttpError(404, "payroll run not found");

    const draft = finalizePayrollRun(run, { companyId }, payrollDeps);
    await store.append([draft]);
    res.status(200).json({ payrollRunId: run.id, status: "finalized" });
  }));

  app.post("/payslips", asyncRoute(async (req, res) => {
    const { companyId, payrollRunId, employeeId } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayPayroll(store, company);
    const run = state.payrollRuns.find((r) => r.id === payrollRunId);
    if (!run) throw new HttpError(404, "payroll run not found");
    const employee = state.employees.find((e) => e.id === employeeId);
    if (!employee) throw new HttpError(404, "employee not found");

    const draft = generatePayslip(state, run, employee, { companyId: company }, payrollDeps);
    await store.append([draft]);
    const after = await replayPayroll(store, company);
    res.status(201).json(after.payslips.find((p) => p.payrollRunId === payrollRunId && p.employeeId === employeeId));
  }));

  app.get("/payslips", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const payrollRunId = req.query["payrollRunId"];
    const state = await replayPayroll(store, companyId);
    const payslips = typeof payrollRunId === "string" ? state.payslips.filter((p) => p.payrollRunId === payrollRunId) : state.payslips;
    res.json(payslips);
  }));

  app.post("/bank/transactions/import-csv", asyncRoute(async (req, res) => {
    const { companyId, accountCode, csv } = req.body ?? {};
    const company = requireCompanyId(companyId);
    if (typeof accountCode !== "string" || !accountCode) throw new HttpError(400, "accountCode is required");
    if (typeof csv !== "string" || !csv) throw new HttpError(400, "csv is required");

    const rows = parseCsvTransactions(csv);
    const state = await replayBank(store, company);
    const draft = importTransactions(state, { companyId: company, accountCode, source: "csv", rows }, bankDeps);
    await store.append([draft]);
    res.status(201).json({ imported: draft.payload.transactions.length });
  }));

  app.get("/bank/transactions", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const accountCode = req.query["accountCode"];
    const state = await replayBank(store, companyId);
    const transactions =
      typeof accountCode === "string" ? state.transactions.filter((t) => t.accountCode === accountCode) : state.transactions;
    res.json(transactions);
  }));

  app.get("/bank/transactions/suggested-matches", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    const [bank, accounting] = await Promise.all([replayBank(store, companyId), replayAccounting(store, companyId)]);
    res.json(suggestMatches(bank.transactions, accounting.verifications));
  }));

  app.post("/bank/transactions/:id/match", asyncRoute(async (req, res) => {
    const { companyId, verificationId } = req.body ?? {};
    const company = requireCompanyId(companyId);
    const state = await replayBank(store, company);
    const transaction = state.transactions.find((t) => t.id === req.params["id"]);
    if (!transaction) throw new HttpError(404, "bank transaction not found");

    const draft = matchTransaction(transaction, { companyId: company, verificationId }, bankDeps);
    await store.append([draft]);
    res.status(200).json({ transactionId: transaction.id, matchedVerificationId: verificationId });
  }));

  app.post("/bank/transactions/:id/unmatch", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.body?.companyId);
    const state = await replayBank(store, companyId);
    const transaction = state.transactions.find((t) => t.id === req.params["id"]);
    if (!transaction) throw new HttpError(404, "bank transaction not found");

    const draft = clearMatch(transaction, { companyId }, bankDeps);
    await store.append([draft]);
    res.status(200).json({ transactionId: transaction.id, matchedVerificationId: null });
  }));

  // --- Live bank connection (Enable Banking). Requires ENABLE_BANKING_APP_ID
  // + ENABLE_BANKING_PRIVATE_KEY; without them these return 501 rather than
  // silently no-op'ing. See packages/modules/bank/src/enablebanking-client.ts.

  app.post("/bank/connect", asyncRoute(async (req, res) => {
    if (!enableBankingConfig) throw new HttpError(501, "bank connection is not configured (ENABLE_BANKING_APP_ID/ENABLE_BANKING_PRIVATE_KEY unset)");
    const { companyId, redirectUrl, country, aspspName } = req.body ?? {};
    const company = requireCompanyId(companyId);
    if (!redirectUrl || !country || !aspspName) throw new HttpError(400, "redirectUrl, country, and aspspName are required");

    const client = new EnableBankingClient(enableBankingConfig);
    const result = await client.startAuthorization({ redirectUrl, country, aspspName, state: company });
    res.status(200).json(result);
  }));

  app.post("/bank/sessions", asyncRoute(async (req, res) => {
    if (!enableBankingConfig) throw new HttpError(501, "bank connection is not configured (ENABLE_BANKING_APP_ID/ENABLE_BANKING_PRIVATE_KEY unset)");
    const { authorizationCode } = req.body ?? {};
    if (!authorizationCode) throw new HttpError(400, "authorizationCode is required");

    const client = new EnableBankingClient(enableBankingConfig);
    const result = await client.createSession(authorizationCode);
    res.status(200).json(result);
  }));

  app.post("/bank/accounts/:externalAccountId/sync", asyncRoute(async (req, res) => {
    if (!enableBankingConfig) throw new HttpError(501, "bank connection is not configured (ENABLE_BANKING_APP_ID/ENABLE_BANKING_PRIVATE_KEY unset)");
    const { companyId, accountCode, dateFrom } = req.body ?? {};
    const company = requireCompanyId(companyId);
    if (!accountCode) throw new HttpError(400, "accountCode is required");

    const client = new EnableBankingClient(enableBankingConfig);
    const transactions = await client.listTransactions(String(req.params["externalAccountId"]), dateFrom);
    const rows = transactions.map((t) => ({
      externalId: t.transactionId,
      date: t.bookingDate,
      amount: t.amount,
      currency: t.currency,
      description: t.description,
    }));
    const state = await replayBank(store, company);
    const draft = importTransactions(state, { companyId: company, accountCode, source: "enablebanking", rows }, bankDeps);
    await store.append([draft]);
    res.status(201).json({ imported: draft.payload.transactions.length });
  }));

  app.get("/state", asyncRoute(async (req, res) => {
    const companyId = requireCompanyId(req.query["companyId"]);
    res.json(await replayCompany(store, companyId));
  }));

  app.use(errorHandler);
  return app;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Wrap an async Express handler so rejected promises reach the error handler. */
function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}

function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof Error) {
    // Command validation errors (bad amount, wrong invoice status, etc.) are
    // thrown as plain Errors by the kernel — treat them as client errors.
    res.status(400).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: "internal error" });
}
