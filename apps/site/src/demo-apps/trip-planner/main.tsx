import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import "./style.css";

// Guests' field ids, as `dohc dataset types` lists them.
const NAME = "0d0c0000-0000-4000-8000-000000000011";
const ARRIVES = "0d0c0000-0000-4000-8000-000000000012";
const ROOM = "0d0c0000-0000-4000-8000-000000000013";
const PAID = "0d0c0000-0000-4000-8000-000000000014";

type Guest = { id: string; version: number; values: Record<string, unknown> };
type Page = { rows: Guest[]; nextCursor: unknown };

const day = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });

function TripPlanner() {
  const guests = useDatasetQuery<Page>("list", {
    limit: 50,
    sort: { fieldId: ARRIVES, direction: "asc" },
  });
  const edit = useDatasetMutation<{ id: string; expectedVersion: number; values: object }>("edit");
  const rows = guests.data?.rows ?? [];
  const arrivals = new Map<string, Guest[]>();
  for (const guest of rows) {
    const date = typeof guest.values[ARRIVES] === "string" ? guest.values[ARRIVES] : "";
    arrivals.set(date, [...(arrivals.get(date) ?? []), guest]);
  }
  const owing = rows.filter((guest) => guest.values[PAID] !== true);

  return (
    <main>
      <h1>Lisbon, May 14 to 17</h1>
      <p className="lede">
        {rows.length} of us. This page reads Guests, so a change there shows here.
      </p>
      {guests.error ? (
        <p role="alert" className="problem">
          {guests.error.message} <button onClick={guests.reload}>Try again</button>
        </p>
      ) : null}

      <h2>Who lands when</h2>
      <ol className="days">
        {[...arrivals].map(([date, people]) => (
          <li key={date}>
            <strong>{date ? day(date) : "Not sure yet"}</strong>
            <ul>
              {people.map((guest) => (
                <li key={guest.id}>
                  <span>{String(guest.values[NAME])}</span>
                  <span className={guest.values[ROOM] === "Not booked" ? "room open" : "room"}>
                    {String(guest.values[ROOM])}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      <h2>Deposits</h2>
      {owing.length === 0 ? (
        <p className="lede">Everyone has paid.</p>
      ) : (
        <ul className="owing">
          {owing.map((guest) => (
            <li key={guest.id}>
              <span>{String(guest.values[NAME])} still owes a deposit</span>
              <button
                disabled={edit.pending}
                onClick={() =>
                  void edit
                    .mutate({
                      id: guest.id,
                      expectedVersion: guest.version,
                      values: { [PAID]: true },
                    })
                    .catch(() => guests.reload())
                }
              >
                Mark paid
              </button>
            </li>
          ))}
        </ul>
      )}
      {edit.error ? (
        <p role="alert" className="problem">
          {edit.error.message}
        </p>
      ) : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <TripPlanner />
  </AppProvider>,
);
