import { describe, expect, it } from "vitest";
import {
  RULE_OUT,
  applyChoice,
  decide,
  enterLabel,
  type BankRow,
  type Candidate,
  type Choice,
} from "../../../examples/accounting/matching.ts";

const candidate = (id: string, sure: boolean): Candidate => ({
  id,
  number: 7,
  date: "2026-05-10",
  memo: "Northwind",
  accounts: "Service revenue",
  sure,
});
const invoice = {
  id: "inv-1",
  number: "INV-0002",
  version: 2,
  dueDate: "2026-06-30",
  clientName: "Northwind",
  balanceCents: 90_000,
};
const row = (patch: Partial<BankRow>): BankRow => ({
  id: "row-1",
  importId: "import-1",
  lineNo: 1,
  bankAccountId: "1000",
  date: "2026-06-20",
  description: "NORTHWIND RETAINER",
  amountCents: 90_000,
  currency: "USD",
  status: "new",
  journalEntryId: null,
  journalNumber: null,
  reversedByNumber: null,
  original: null,
  rowHash: "hash",
  suggestedAccountId: null,
  match: null,
  payables: [],
  candidates: [],
  linked: false,
  confirmed: false,
  closed: false,
  ...patch,
});
const after = (bankRow: BankRow, ...patches: Choice[]) =>
  decide(
    bankRow,
    patches.reduce<Choice | undefined>(
      (stored, patch) => applyChoice(bankRow, stored, patch),
      undefined,
    ),
  );

describe("bank row decisions", () => {
  it("matches a single sure entry on Enter until it is ruled out", () => {
    const sure = row({ candidates: [candidate("entry-1", true)], suggestedAccountId: "4000" });
    const first = decide(sure);
    expect(first).toMatchObject({
      entry: { id: "entry-1" },
      undecided: false,
      matchesOnEnter: true,
    });
    expect(enterLabel(sure, first)).toBe("match");
    const ruledOut = after(sure, RULE_OUT);
    expect(ruledOut).toMatchObject({ entry: undefined, undecided: false, matchesOnEnter: false });
    expect(ruledOut.pick).toEqual({ id: "row-1", notMatched: ["entry-1"], accountId: "4000" });
    expect(enterLabel(sure, ruledOut)).toBe("post");
  });

  it("waits for a choice while a possible entry is unreviewed", () => {
    const maybe = row({
      candidates: [candidate("entry-1", false)],
      match: invoice,
      suggestedAccountId: "4000",
    });
    const waiting = decide(maybe);
    expect(waiting).toMatchObject({ entry: undefined, undecided: true, matchesOnEnter: false });
    expect(enterLabel(maybe, waiting)).toBe("choose");
    const none = after(maybe, { none: true });
    expect(none).toMatchObject({
      undecided: false,
      invoice: { id: invoice.id },
      matchesOnEnter: true,
    });
    expect(after(maybe, { none: true }, { entryId: "entry-1", none: false }).entry?.id).toBe(
      "entry-1",
    );
  });

  it("never swaps the entry the operator chose for another one", () => {
    const left = row({ candidates: [candidate("entry-b", true)] });
    expect(decide(left, { entryId: "entry-a" })).toMatchObject({
      entry: undefined,
      undecided: true,
    });
    const gone = row({ candidates: [], suggestedAccountId: "4000" });
    const fallback = decide(gone, { entryId: "entry-a" });
    expect(fallback).toMatchObject({ entry: undefined, undecided: false });
    expect(enterLabel(gone, fallback)).toBe("post");
  });

  it("pays the invoice the operator chose over the suggested one", () => {
    const other = { ...invoice, id: "inv-2", number: "INV-0003", balanceCents: 180_000 };
    const suggested = row({
      match: invoice,
      payables: [invoice, other],
      suggestedAccountId: "4000",
    });
    expect(decide(suggested).invoice?.id).toBe("inv-1");
    const chosen = after(suggested, {
      invoiceId: "inv-2",
      entryId: undefined,
      accountId: undefined,
      splits: undefined,
      override: false,
      none: true,
    });
    expect(chosen.invoice?.id).toBe("inv-2");
    const paidElsewhere = { ...suggested, payables: [invoice] };
    const stored = applyChoice(suggested, undefined, {
      invoiceId: "inv-2",
      entryId: undefined,
      accountId: undefined,
      splits: undefined,
      override: false,
      none: true,
    });
    const gone = decide(paidElsewhere, stored);
    expect(gone).toMatchObject({ invoice: undefined, matchesOnEnter: false });
    expect(typeof gone.pick).toBe("string");
    expect(enterLabel(paidElsewhere, gone)).toBe("choose");
  });
});
