import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { expect, it } from "vitest";
import { accountingFixture } from "./accounting.test-helper.ts";

const ENTRIES = 240;
const BANK_ROWS = 240;

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}
const day = (index: number, count: number) => {
  const date = new Date(Date.UTC(2025, 0, 1) + Math.floor((index * 364) / count) * 86_400_000);
  return date.toISOString().slice(0, 10);
};
function journal(next: () => number) {
  return Array.from({ length: ENTRIES }, (_, index) => {
    const date = day(index, ENTRIES);
    const a = 1_000 + Math.floor(next() * 250_000);
    const b = 100 + Math.floor(next() * 25_000);
    const lines: AppBackendJson[] =
      index % 2 === 0
        ? [
            { accountId: "1000", debitCents: a + b - 35 },
            { accountId: "6300", debitCents: 35 },
            { accountId: "4000", creditCents: a },
            { accountId: "2100", creditCents: b },
          ]
        : [
            {
              accountId: ["6000", "6100", "6200", "6400"][index % 4 === 1 ? 0 : 1 + (index % 3)]!,
              debitCents: a,
            },
            { accountId: "6500", debitCents: b },
            { accountId: "1000", creditCents: a },
            { accountId: "2200", creditCents: b },
          ];
    return { date, currency: "USD", memo: `Synthetic entry ${index + 1}`, lines };
  });
}
function statement(next: () => number) {
  const payees = [
    "Coffee Shop",
    "Hardware Store",
    "Client payment",
    "Software subscription",
    "Transit card",
    "Bank fee",
  ];
  return Array.from({ length: BANK_ROWS }, (_, index) => {
    const cents = (next() < 0.25 ? 1 : -1) * (100 + Math.floor(next() * 90_000));
    const amount = `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
    return [
      day(index, BANK_ROWS),
      `POS ${payees[index % payees.length]} #${1000 + (index % 97)} SYNTHETIC CITY`,
      amount,
    ];
  });
}
function batches<T>(items: T[]) {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += 100) out.push(items.slice(start, start + 100));
  return out;
}
async function failure(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const refusal = (error as { refusal?: { code: string; message: string } }).refusal;
    return refusal
      ? `refusal ${refusal.code}: ${refusal.message}`
      : String((error as Error).message);
  }
  return "accepted";
}

it(
  "posts entries, imports a bank statement once, balances the reports, and refuses oversized input",
  { timeout: 60_000 },
  async () => {
    const f = await accountingFixture();
    try {
      await f.result("addFiscalYear", { year: 2025 });
      const next = random(0x5eed);
      for (const chunk of batches(journal(next)))
        expect((await f.result("postJournalEntries", { entries: chunk })).posted).toBe(
          chunk.length,
        );

      const stageBatches = batches(statement(next));
      let line = 1;
      let added = 0;
      for (const chunk of stageBatches) {
        const staged = await f.result("stageBankRows", {
          importId: "benchmark-statement-0001",
          bankAccountId: "1000",
          currency: "USD",
          firstLine: line,
          rows: chunk,
        });
        added += staged.added;
        line = staged.nextLine;
      }
      let duplicates = 0;
      line = 1;
      for (const chunk of stageBatches) {
        const staged = await f.result("stageBankRows", {
          importId: "benchmark-statement-0002",
          bankAccountId: "1000",
          currency: "USD",
          firstLine: line,
          rows: chunk,
        });
        duplicates += staged.duplicates;
        line = staged.nextLine;
      }
      let postedRows = 0;
      for (;;) {
        const review = (await f.result("listBankRows", { status: "new", limit: 100 })).rows;
        const page = review.length
          ? review
          : (await f.result("listBankRows", { status: "matched", limit: 100 })).rows;
        if (!page.length) break;
        const posted = await f.result("postBankRows", {
          rows: page.map((row: any) => ({
            id: row.id,
            notMatched: row.candidates.map((candidate: any) => candidate.id),
            accountId: row.amountCents > 0 ? "4000" : "6900",
          })),
        });
        postedRows += posted.posted;
      }
      expect(added).toBe(BANK_ROWS);
      expect(duplicates).toBe(BANK_ROWS);
      expect(postedRows).toBe(BANK_ROWS);

      const period = { from: "2025-01-01", to: "2025-12-31", currency: "USD" };
      const asOf = { asOf: "2025-12-31", currency: "USD" };
      const tb = await f.result("trialBalance", asOf, "accountant");
      const pnl = await f.result("incomeStatement", period, "accountant");
      const bs = await f.result("balanceSheet", asOf, "accountant");
      expect(tb.balanced).toBe(true);
      expect(bs.balanced).toBe(true);
      expect(tb.totalDebitCents).toBe(tb.totalCreditCents);
      expect(pnl.months).toHaveLength(12);

      const big = Array.from({ length: 5_000 }, (_, index) => [
        "2025-06-01",
        `${"x".repeat(240)} ${index}`,
        "-1.00",
      ]);
      const nodes = Array.from({ length: 4_400 }, () => Array.from({ length: 30 }, () => 0));
      const nodesPayload = {
        importId: "ceiling-nodes",
        bankAccountId: "1000",
        currency: "USD",
        firstLine: 1,
        rows: nodes,
      };
      expect(Buffer.byteLength(JSON.stringify(nodesPayload))).toBeLessThan(1024 * 1024);
      expect(
        await failure(() =>
          f.call("stageBankRows", {
            importId: "ceiling-input",
            bankAccountId: "1000",
            currency: "USD",
            firstLine: 1,
            rows: big,
          }),
        ),
      ).toMatch(/1048576 bytes/);
      expect(await failure(() => f.call("stageBankRows", nodesPayload))).toMatch(
        /131072 JSON nodes/,
      );
    } finally {
      await f.close();
    }
  },
);
