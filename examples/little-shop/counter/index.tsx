import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import { artwork, Mark, price, Refresh, Stock, type Print } from "../catalogue/prints";
import "./shelf.css";

type Sale = { id: string; name: string; priceCents: number };

function Shelf() {
  const prints = useDatasetQuery<Print[]>("listItems");
  const sell = useDatasetMutation<{ itemId: string }, Sale>("sellOne");
  const cancel = useDatasetMutation<{ id: string }, { id: string }>("cancelSale");
  const [receipt, setReceipt] = useState<Sale>();
  const [message, setMessage] = useState("");
  const busy = sell.pending || cancel.pending;
  const uncertain = sell.uncertain || cancel.uncertain;
  const left = prints.data?.reduce((sum, item) => sum + item.remaining, 0);

  async function record(action: "sell" | "cancel", itemId?: string) {
    setMessage("");
    try {
      if (action === "sell") {
        const reply = itemId ? await sell.mutate({ itemId }) : await sell.retry();
        if (reply) setReceipt(reply.result);
      } else if (receipt) {
        if (cancel.uncertain) await cancel.retry();
        else await cancel.mutate({ id: receipt.id });
        setMessage(receipt.name + " returned to stock.");
        setReceipt(undefined);
      }
    } catch (error) {
      setMessage((error as Error).message);
      prints.reload();
    }
  }

  return (
    <main>
      <header>
        <Mark />
        <div>
          <p className="eyebrow">Low Tide</p>
          <h1>Print shelf</h1>
        </div>
        {left !== undefined && (
          <span className="count">
            {left} {left === 1 ? "print" : "prints"} left
          </span>
        )}
        <Refresh reload={prints.reload} loading={prints.loading} />
      </header>
      {prints.error && <p role="alert">{prints.error.message}</p>}
      <div className="shelf">
        {prints.data?.map((item) => (
          <article key={item.id}>
            <img className="proof" src={artwork[item.id].src} alt={artwork[item.id].alt} />
            <div>
              <h2>{item.name}</h2>
              <p className="details">
                <b>{price(item.priceCents)}</b>{" "}
                {item.remaining > 0 && <Stock left={item.remaining} />}
              </p>
            </div>
            {item.remaining === 0 ? (
              <div className="empty">
                <Stock left={0} />
              </div>
            ) : (
              <button
                className="sell"
                aria-label={`Sell one · ${item.name}`}
                disabled={busy || uncertain || Boolean(prints.error)}
                onClick={() => void record("sell", item.id)}
              >
                Sell one
              </button>
            )}
          </article>
        ))}
      </div>
      <footer role="status">
        {uncertain ? (
          <>
            Sale status unknown.
            <button disabled={busy} onClick={() => void record(sell.uncertain ? "sell" : "cancel")}>
              Retry safely
            </button>
          </>
        ) : busy ? (
          "Saving…"
        ) : (
          <>
            {message && <span>{message}</span>}
            {receipt ? (
              <span className="receipt">
                Sold {receipt.name} · {price(receipt.priceCents)}
                <button onClick={() => void record("cancel")}>Undo sale</button>
              </span>
            ) : (
              !message && (prints.loading ? "Checking stock…" : "A4  /  Signed and numbered")
            )}
          </>
        )}
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Shelf />
  </AppProvider>,
);
