import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import { runningLow, salesByPrint, type Print } from "./sales";
import "./styles.css";

// Each value in a row is stored under its field's ID. Run `dohc dataset describe`
// on print-shop/lists/dataset.json to see them all.
const STOCK = {
  print: "aa809be5-ed67-5026-93bf-6131f7b63d50",
  price: "25919baf-1c07-5344-9d7e-bc37f34a1e3d",
  left: "e202ad3b-496a-567a-9c80-31ed29fa0e8f",
  reorderAt: "bb29de83-f1b1-59bf-b959-f5c518a19cda",
} as const;
const ORDER = {
  print: "c9478d6d-1d6d-5287-9c24-b2379a1c2da4",
  copies: "b3cdb5f8-0070-54d5-9a59-a27872aba5bb",
} as const;

interface Page<Field extends string> {
  rows: { id: string; version: number; values: Record<Field, string | number | null> }[];
}
type StockField = (typeof STOCK)[keyof typeof STOCK];
type OrderField = (typeof ORDER)[keyof typeof ORDER];

const RESTOCK = 5;
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function SalesDashboard() {
  const stock = useDatasetQuery<Page<StockField>>("listStock", { limit: 100 });
  const orders = useDatasetQuery<Page<OrderField>>("listOrders", { limit: 100 });
  const edit = useDatasetMutation<
    { id: string; expectedVersion: number; values: Partial<Record<StockField, number>> },
    unknown
  >("editPrint");
  const [problem, setProblem] = useState("");

  const error = stock.error ?? orders.error;
  if (error && !(stock.data && orders.data))
    return (
      <main>
        <p role="alert">{error.message}</p>
        <button
          type="button"
          onClick={() => {
            stock.reload();
            orders.reload();
          }}
        >
          Try again
        </button>
      </main>
    );
  if (!stock.data || !orders.data) return <main aria-busy="true" />;

  const prints: Print[] = stock.data.rows.map(({ id, version, values }) => ({
    id,
    version,
    name: String(values[STOCK.print]),
    price: Number(values[STOCK.price] ?? 0),
    left: Number(values[STOCK.left] ?? 0),
    reorderAt: Number(values[STOCK.reorderAt] ?? 0),
  }));
  const sales = salesByPrint(
    prints,
    orders.data.rows.map(({ values }) => ({
      print: String(values[ORDER.print] ?? ""),
      copies: Number(values[ORDER.copies] ?? 0),
    })),
  );
  const most = sales.prints[0]?.copies || 1;
  const low = runningLow(prints);

  async function restock(print: Print) {
    setProblem("");
    try {
      await edit.mutate({
        id: print.id,
        expectedVersion: print.version,
        values: { [STOCK.left]: print.left + RESTOCK },
      });
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "That change didn’t save.");
    }
    stock.reload();
  }

  return (
    <main>
      <section>
        <p>
          <strong>{dollars.format(sales.total)}</strong> from {sales.copies} prints
        </p>
        <h2>Best sellers</h2>
        <ul>
          {sales.prints.map(({ name, copies }) => (
            <li key={name}>
              <span>{name}</span>
              <progress aria-hidden="true" value={copies} max={most} />
              <b>{copies}</b>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Running low</h2>
        {low.length ? (
          <ul>
            {low.map((print) => (
              <li key={print.id}>
                <span>{print.name}</span>
                <em>{print.left} left</em>
                <button
                  type="button"
                  aria-label={`Add ${RESTOCK} ${print.name}`}
                  disabled={edit.pending}
                  onClick={() => void restock(print)}
                >
                  Add {RESTOCK}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>Nothing to reprint.</p>
        )}
        {problem ? <p role="alert">{problem}</p> : null}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <SalesDashboard />
  </AppProvider>,
);
