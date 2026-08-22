/**
 * CSV import — the fallback for any bank Enable Banking doesn't reach, and
 * the fastest path to a usable bank feed while a live connection is being
 * set up. Deliberately dependency-free: a small RFC 4180-ish parser (quoted
 * fields, escaped quotes, CRLF/LF) rather than pulling in a CSV library for
 * one job.
 *
 * Expects a header row naming three columns, matched case-insensitively:
 * "date", "description" (or "text"/"memo"), and "amount". Amount is parsed
 * as a decimal string in major units (bank exports never use minor units)
 * and converted to integer öre; a leading "-" or parentheses mean money out,
 * matching how every Swedish bank exports it.
 */

import type { BankTransactionImportRow } from "./types.js";

function parseRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (inQuotes) {
      if (c === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      pushField();
    } else if (c === "\n") {
      pushRow();
    } else if (c === "\r") {
      // swallow — \r\n handled by the following \n
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) pushRow();
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

function parseAmount(raw: string): number {
  const trimmed = raw.trim();
  const negative = trimmed.startsWith("-") || (trimmed.startsWith("(") && trimmed.endsWith(")"));
  const cleaned = trimmed.replace(/[()\s]/g, "").replace(/^-/, "").replace(/,/g, ".");
  const major = Number.parseFloat(cleaned);
  if (!Number.isFinite(major)) {
    throw new Error(`parseCsvTransactions: could not parse amount "${raw}"`);
  }
  const minor = Math.round(major * 100);
  return negative ? -minor : minor;
}

const DATE_COLUMN_NAMES = ["date", "bokföringsdatum", "transaction date"];
const DESCRIPTION_COLUMN_NAMES = ["description", "text", "memo", "beskrivning"];
const AMOUNT_COLUMN_NAMES = ["amount", "belopp"];

function findColumn(header: string[], names: string[]): number {
  const lower = header.map((h) => h.trim().toLowerCase());
  for (const name of names) {
    const idx = lower.indexOf(name);
    if (idx !== -1) return idx;
  }
  return -1;
}

export function parseCsvTransactions(csv: string): BankTransactionImportRow[] {
  const rows = parseRows(csv);
  if (rows.length < 1) throw new Error("parseCsvTransactions: empty file");

  const [header, ...dataRows] = rows;
  const dateCol = findColumn(header!, DATE_COLUMN_NAMES);
  const descCol = findColumn(header!, DESCRIPTION_COLUMN_NAMES);
  const amountCol = findColumn(header!, AMOUNT_COLUMN_NAMES);
  if (dateCol === -1 || descCol === -1 || amountCol === -1) {
    throw new Error(
      'parseCsvTransactions: header must include a date, description, and amount column (e.g. "date,description,amount")',
    );
  }

  return dataRows.map((cols) => ({
    date: (cols[dateCol] ?? "").trim(),
    description: (cols[descCol] ?? "").trim(),
    amount: parseAmount(cols[amountCol] ?? "0"),
  }));
}
