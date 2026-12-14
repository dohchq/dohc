import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import "./style.css";

// Guests' field ids, as `dohc dataset types` lists them.
const NAME = "0d0c0000-0000-4000-8000-000000000011";
const ARRIVES = "0d0c0000-0000-4000-8000-000000000012";
const ROOM = "0d0c0000-0000-4000-8000-000000000013";
const PAID = "0d0c0000-0000-4000-8000-000000000014";
const WHAT = "0d0c0000-0000-4000-8000-000000001011";
const DAY = "0d0c0000-0000-4000-8000-000000001012";
const STATUS = "0d0c0000-0000-4000-8000-000000001015";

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
  const guests = useDatasetQuery<Page>(
    "list",
    { limit: 50, sort: { fieldId: ARRIVES, direction: "asc" } },
    { dataset: "guests" },
  );
  const bookings = useDatasetQuery<Page>(
    "list",
    { limit: 50, sort: { fieldId: DAY, direction: "asc" } },
    { dataset: "bookings" },
  );
  const edit = useDatasetMutation<{ id: string; expectedVersion: number; values: object }>("edit", {
    dataset: "guests",
  });
  const rows = guests.data?.rows ?? [];
  const paid = rows.filter((guest) => guest.values[PAID] === true).length;
  const plans = new Map<string, Guest[]>();
  for (const booking of bookings.data?.rows ?? []) {
    const date = typeof booking.values[DAY] === "string" ? booking.values[DAY] : "";
    plans.set(date, [...(plans.get(date) ?? []), booking]);
  }
  const arrivals = new Map<string, Guest[]>();
  for (const guest of rows) {
    const date = typeof guest.values[ARRIVES] === "string" ? guest.values[ARRIVES] : "";
    arrivals.set(date, [...(arrivals.get(date) ?? []), guest]);
  }

  return (
    <main>
      <h1>Lisbon, May 14 to 17</h1>
      {guests.data && guests.data.nextCursor === null && rows.length > 0 && (
        <div className="deposits">
          <p aria-live="polite">
            <strong>
              {paid} of {rows.length} deposits paid
            </strong>
            <span>Updates the Guests list</span>
          </p>
          <progress value={paid} max={rows.length} aria-label="Deposits paid" />
        </div>
      )}
      {[guests, bookings].map((query, index) =>
        query.error ? (
          <p key={index} role="alert" className="problem">
            {query.error.message} <button onClick={query.reload}>Try again</button>
          </p>
        ) : null,
      )}

      <h2>Who lands when</h2>
      <ol className="days">
        {[...arrivals].map(([date, people]) => (
          <li key={date}>
            <strong>{date ? day(date) : "Not sure yet"}</strong>
            <ul>
              {people.map((guest) => (
                <li key={guest.id}>
                  <div>
                    {String(guest.values[NAME])}
                    <span className={guest.values[ROOM] === "Not booked" ? "room open" : "room"}>
                      {String(guest.values[ROOM])}
                    </span>
                  </div>
                  <label>
                    <input
                      type="checkbox"
                      aria-label={`${guest.values[NAME]} deposit paid`}
                      checked={guest.values[PAID] === true}
                      disabled={edit.pending}
                      onChange={(event) =>
                        void edit
                          .mutate({
                            id: guest.id,
                            expectedVersion: guest.version,
                            values: { [PAID]: event.currentTarget.checked },
                          })
                          .catch(() => guests.reload())
                      }
                    />
                    Paid
                  </label>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      {edit.error ? (
        <p role="alert" className="problem">
          {edit.error.message}
        </p>
      ) : null}
      <h2>Day by day</h2>
      <ol className="days">
        {[...plans].map(([date, items]) => (
          <li key={date}>
            <strong>{date ? day(date) : "Any day"}</strong>
            <ul>
              {items.map((booking) => (
                <li key={booking.id}>
                  <span>{String(booking.values[WHAT])}</span>
                  <span className={booking.values[STATUS] === "Idea" ? "room open" : "room"}>
                    {String(booking.values[STATUS])}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <TripPlanner />
  </AppProvider>,
);
