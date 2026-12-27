import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetQuery } from "dohc/app";
import { artwork, Mark, price, Refresh, Stock, type Print } from "./prints";
import "./gallery.css";

function Gallery() {
  const { data, error, loading, reload } = useDatasetQuery<Print[]>("listItems");
  const [selection, select] = useState("ferry");
  const item = data?.find((print) => print.id === selection) ?? data?.[0];
  return (
    <main>
      <header>
        <Mark />
        <h1>Low Tide Prints</h1>
        <Refresh loading={loading} reload={reload} />
      </header>
      {error ? (
        <p role="alert">{error.message}</p>
      ) : item && data ? (
        <article>
          <div className="wall">
            <img className="proof" src={artwork[item.id].src} alt={artwork[item.id].alt} />
          </div>
          <section>
            <div aria-live="polite">
              <p className="eyebrow">Harbour series &nbsp; / &nbsp; 0{data.indexOf(item) + 1}</p>
              <h2>{item.name}</h2>
              <p className="story">{artwork[item.id].story}</p>
              <p className="paper">
                A4 · Signed and numbered
                <br />
                Archival inks on cotton paper
              </p>
              <p className="offer">
                <strong>{price(item.priceCents)}</strong>
                <Stock left={item.remaining} />
              </p>
            </div>
            <nav aria-label="Choose a print">
              {data.map((print) => (
                <button
                  key={print.id}
                  aria-label={print.name}
                  title={print.name}
                  aria-pressed={print === item}
                  onClick={() => select(print.id)}
                >
                  <img src={artwork[print.id].src} alt="" />
                </button>
              ))}
            </nav>
          </section>
        </article>
      ) : (
        <p role="status">{loading ? "Hanging prints…" : "No prints on the wall."}</p>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Gallery />
  </AppProvider>,
);
