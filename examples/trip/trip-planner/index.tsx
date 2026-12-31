import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetPages } from "dohc/app";
import { euros, settleUp } from "./settle";
import "./styles.css";

// Each value in a row is stored under its field's ID. Run `dohc dataset describe`
// on trip/lists/dataset.json to see them all.
const GUEST = {
  name: "460523b5-d1cf-56de-bbbe-41f115b3143f",
  status: "62466be8-4834-5fed-b0ff-68fd48b0f779",
  paid: "6329127e-00d0-54dc-b4f6-457409793c20",
} as const;
const EXPENSE = {
  paidBy: "ece27349-598a-515d-88a7-270bdcbf9bf0",
  amount: "e4603f1d-5c87-5000-ad6e-326966fa54c8",
} as const;

interface Page<Field extends string> {
  rows: { id: string; version: number; values: Record<Field, string | number | boolean | null> }[];
}
type GuestField = (typeof GUEST)[keyof typeof GUEST];
type ExpenseField = (typeof EXPENSE)[keyof typeof EXPENSE];

function TripPlanner() {
  const guests = useDatasetPages<Page<GuestField>>("listGuests");
  const expenses = useDatasetPages<Page<ExpenseField>>("listExpenses");
  const edit = useDatasetMutation<
    { id: string; expectedVersion: number; values: Partial<Record<GuestField, boolean>> },
    unknown
  >("editGuest");
  const [problem, setProblem] = useState("");

  const error = guests.error ?? expenses.error;
  if (error && !(guests.data && expenses.data))
    return (
      <main>
        <p role="alert">{error.message}</p>
        <button
          type="button"
          onClick={() => {
            guests.reload();
            expenses.reload();
          }}
        >
          Try again
        </button>
      </main>
    );
  if (!guests.data || !expenses.data) return <main aria-busy="true" />;

  const going = guests.data
    .flatMap((page) => page.rows)
    .filter((row) => row.values[GUEST.status] === "Going")
    .map((row) => ({
      id: row.id,
      version: row.version,
      name: String(row.values[GUEST.name]).trim(),
      paid: row.values[GUEST.paid] === true,
    }));
  const paid = going.filter((guest) => guest.paid).length;
  const spent = expenses.data
    .flatMap((page) => page.rows)
    .map((row) => ({
      by: String(row.values[EXPENSE.paidBy] ?? "").trim(),
      amount: Number(row.values[EXPENSE.amount] ?? 0),
    }));
  const shared = spent.filter(({ by }) => by);
  const leftOut = spent.length - shared.length;
  const { total, each, payments } = settleUp(
    going.map((guest) => guest.name),
    shared,
  );

  async function mark(guest: (typeof going)[number], value: boolean) {
    setProblem("");
    try {
      await edit.mutate({
        id: guest.id,
        expectedVersion: guest.version,
        values: { [GUEST.paid]: value },
      });
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "That change didn’t save.");
    }
    guests.reload();
  }

  return (
    <main>
      <section>
        <p>
          <strong>
            {paid} of {going.length}
          </strong>{" "}
          deposits paid
        </p>
        <progress aria-label="Deposits paid" value={paid} max={going.length || 1} />
        {going.map((guest) => (
          <label key={guest.id}>
            <input
              type="checkbox"
              checked={guest.paid}
              disabled={edit.pending}
              onChange={(event) => void mark(guest, event.target.checked)}
            />
            {guest.name}
            {guest.paid ? <span>Paid</span> : null}
          </label>
        ))}
        {problem ? <p role="alert">{problem}</p> : null}
      </section>
      <section>
        <p>
          {going.length ? (
            <>
              <strong>{euros.format(each)}</strong> each,{" "}
            </>
          ) : null}
          {euros.format(total)} in all
        </p>
        <ul>
          {payments.map(({ from, to, amount }) => (
            <li key={from + to}>
              {from} owes {to} <b>{euros.format(amount)}</b>
            </li>
          ))}
        </ul>
        {leftOut ? (
          <p>
            {leftOut === 1 ? "1 expense is" : `${leftOut} expenses are`} left out of the split. Fill
            in <b>Paid by</b> in <b>Expenses</b> to include {leftOut === 1 ? "it" : "them"}.
          </p>
        ) : null}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <TripPlanner />
  </AppProvider>,
);
