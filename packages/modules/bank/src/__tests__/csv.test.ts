import { describe, expect, it } from "vitest";
import { parseCsvTransactions } from "../csv.js";

describe("parseCsvTransactions", () => {
  it("parses date/description/amount columns and converts major units to minor", () => {
    const csv = ["date,description,amount", "2026-03-01,Card payment,125.00", "2026-03-02,ATM withdrawal,-40.50"].join("\n");
    const rows = parseCsvTransactions(csv);
    expect(rows).toEqual([
      { date: "2026-03-01", description: "Card payment", amount: 12500 },
      { date: "2026-03-02", description: "ATM withdrawal", amount: -4050 },
    ]);
  });

  it("recognizes Swedish column headers", () => {
    const csv = ["Bokföringsdatum,Beskrivning,Belopp", "2026-03-01,Kortköp,-99.90"].join("\n");
    const rows = parseCsvTransactions(csv);
    expect(rows).toEqual([{ date: "2026-03-01", description: "Kortköp", amount: -9990 }]);
  });

  it("handles quoted fields containing commas", () => {
    const csv = ['date,description,amount', '2026-03-01,"Restaurant, downtown",-250.00'].join("\n");
    const rows = parseCsvTransactions(csv);
    expect(rows).toEqual([{ date: "2026-03-01", description: "Restaurant, downtown", amount: -25000 }]);
  });

  it("treats parenthesized amounts as negative", () => {
    const csv = ["date,description,amount", "2026-03-01,Fee,(15.00)"].join("\n");
    const rows = parseCsvTransactions(csv);
    expect(rows[0]!.amount).toBe(-1500);
  });

  it("throws when a required column is missing", () => {
    expect(() => parseCsvTransactions("date,amount\n2026-03-01,10.00")).toThrow(/must include/);
  });

  it("throws on an empty file", () => {
    expect(() => parseCsvTransactions("")).toThrow(/empty file/);
  });
});
