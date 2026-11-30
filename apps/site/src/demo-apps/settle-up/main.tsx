import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import "./style.css";

// Expenses' field ids, as `dohc dataset types` lists them.
const WHAT = "0d0c0000-0000-4000-8000-000000002011";
const AMOUNT = "0d0c0000-0000-4000-8000-000000002012";
const PAID_BY = "0d0c0000-0000-4000-8000-000000002013";
const SPLIT = "0d0c0000-0000-4000-8000-000000002014";
const PEOPLE = ["You", "Sam", "Priya", "Jonas", "Mei"];

type Expense = { id: string; values: Record<string, unknown> };
type Page = { rows: Expense[]; nextCursor: unknown };

const euros = (amount: number) =>
  amount.toLocaleString("en-GB", { style: "currency", currency: "EUR" });

// Each person's balance: what they paid less their share of everything.
function balances(expenses: readonly Expense[]): Map<string, number> {
  const balance = new Map(PEOPLE.map((person) => [person, 0]));
  for (const expense of expenses) {
    const amount = Number(expense.values[AMOUNT]) || 0;
    const payer = String(expense.values[PAID_BY]);
    const split = Array.isArray(expense.values[SPLIT]) ? (expense.values[SPLIT] as string[]) : [];
    const sharers = split.length > 0 ? split : PEOPLE;
    balance.set(payer, (balance.get(payer) ?? 0) + amount);
    for (const person of sharers)
      balance.set(person, (balance.get(person) ?? 0) - amount / sharers.length);
  }
  return balance;
}

// The fewest payments that bring every balance to zero, largest first.
function payments(balance: Map<string, number>) {
  const owe = [...balance]
    .filter(([, value]) => value < -0.005)
    .map(([who, v]) => ({ who, v: -v }));
  const owed = [...balance].filter(([, value]) => value > 0.005).map(([who, v]) => ({ who, v }));
  const result: Array<{ from: string; to: string; amount: number }> = [];
  for (const debtor of owe.sort((a, b) => b.v - a.v)) {
    for (const creditor of owed.sort((a, b) => b.v - a.v)) {
      const amount = Math.min(debtor.v, creditor.v);
      if (amount < 0.005) continue;
      result.push({ from: debtor.who, to: creditor.who, amount });
      debtor.v -= amount;
      creditor.v -= amount;
    }
  }
  return result;
}

function SettleUp() {
  const expenses = useDatasetQuery<Page>("list", { limit: 50 });
  const create = useDatasetMutation<{ values: object }>("create");
  const [split, setSplit] = useState<string[]>(PEOPLE);
  const rows = expenses.data?.rows ?? [];
  const total = rows.reduce((sum, row) => sum + (Number(row.values[AMOUNT]) || 0), 0);
  const owed = payments(balances(rows));

  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void create
      .mutate({
        values: {
          [WHAT]: String(data.get("what") ?? "").trim(),
          [AMOUNT]: Number(data.get("amount")),
          [PAID_BY]: String(data.get("paidBy")),
          [SPLIT]: split,
        },
      })
      .then(
        () => form.reset(),
        () => undefined,
      );
  };

  return (
    <main>
      <h1>Settle up</h1>
      <p className="lede">
        {euros(total)} spent across {rows.length} expenses. This page reads Expenses.
      </p>
      {expenses.error ? (
        <p role="alert" className="problem">
          {expenses.error.message} <button onClick={expenses.reload}>Try again</button>
        </p>
      ) : null}

      <h2>Who owes whom</h2>
      {owed.length === 0 ? (
        <p className="lede">Everyone is square.</p>
      ) : (
        <ul className="owing">
          {owed.map((payment) => (
            <li key={`${payment.from}-${payment.to}`}>
              <span>
                {payment.from} pays {payment.to}
              </span>
              <strong>{euros(payment.amount)}</strong>
            </li>
          ))}
        </ul>
      )}

      <h2>Add an expense</h2>
      <form onSubmit={add}>
        <div className="row">
          <input name="what" placeholder="What" aria-label="What" required />
          <input
            name="amount"
            type="number"
            min="0.01"
            step="0.01"
            placeholder="Amount"
            aria-label="Amount in euros"
            required
          />
          <select name="paidBy" aria-label="Paid by" defaultValue="You">
            {PEOPLE.map((person) => (
              <option key={person}>{person}</option>
            ))}
          </select>
        </div>
        <fieldset>
          <legend>Split between</legend>
          {PEOPLE.map((person) => (
            <label key={person}>
              <input
                type="checkbox"
                checked={split.includes(person)}
                onChange={(event) =>
                  setSplit((current) =>
                    event.target.checked
                      ? PEOPLE.filter((each) => each === person || current.includes(each))
                      : current.filter((each) => each !== person),
                  )
                }
              />
              {person}
            </label>
          ))}
        </fieldset>
        <div className="row">
          <button type="submit" disabled={create.pending || split.length === 0}>
            Add expense
          </button>
        </div>
        {create.error ? (
          <p role="alert" className="problem">
            {create.error.message}
          </p>
        ) : null}
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <SettleUp />
  </AppProvider>,
);
