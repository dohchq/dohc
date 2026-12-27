import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { Lemons, Table } from "../guest/Table";
import "./host.css";

type Place = { id: number; version: number; values: { Guest: string | null } };

function Plan() {
  const app = useApp();
  const { data, reload, error, loading } = useDatasetQuery<{ rows: Place[] }>("guestList");
  const [place, select] = useState<Place>();
  const [name, edit] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, say] = useState("");
  const rows = data?.rows ?? [];
  const names = new Map(rows.map((row) => [row.id, row.values.Guest]));
  const open = rows.filter((row) => row.values.Guest === null).map((row) => row.id);

  function choose(seat: number) {
    const next = rows.find((row) => row.id === seat);
    select(next);
    edit(next?.values.Guest ?? "");
    say("");
  }

  async function save(row: Place, value: string | null) {
    setSaving(true);
    try {
      await app.invoke(
        "setGuest",
        { id: row.id, expectedVersion: row.version, values: { Guest: value } },
        mutationKey("place"),
      );
      say(value ? `Seat ${row.id} saved.` : `Seat ${row.id} is open.`);
      select(undefined);
    } catch (cause) {
      if (isAppBackendError(cause) && cause.refusal?.code === "stale_record") {
        say("That place card changed. Check the table and choose again.");
        select(undefined);
      } else say("Couldn’t confirm that change. Check the guest list.");
    } finally {
      setSaving(false);
      reload();
    }
  }

  return (
    <main className="plan">
      <header>
        <Lemons />
        <div>
          <h1>
            Sunday <i>supper</i>
          </h1>
          {data && (
            <b>
              {rows.length - open.length} seated · {open.length} open
            </b>
          )}
        </div>
        <button className="link" disabled={saving || loading} onClick={reload}>
          Refresh
        </button>
      </header>
      {error && <p role="alert">Couldn’t read the guest list. Try refreshing.</p>}
      {!data && loading && <p role="status">Getting the place cards…</p>}
      {data && (
        <div className="layout">
          <Table
            open={open}
            names={names}
            selected={place?.id}
            choose={saving ? undefined : choose}
          />
          <aside>
            {!place && (
              <section>
                <h2>Place cards</h2>
                <p>Pick a plate to add a guest or change a name.</p>
                <div className="cards">
                  {rows.map((row) => (
                    <button type="button" key={row.id} onClick={() => choose(row.id)}>
                      <b>{row.id}</b> {row.values.Guest || <i>Open</i>}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {place && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (name.trim() && !saving) void save(place, name.trim());
                }}
              >
                <label htmlFor="card">Seat {place.id} · Place card</label>
                <input
                  key={place.id}
                  autoFocus
                  id="card"
                  maxLength={32}
                  value={name}
                  onChange={(e) => edit(e.target.value)}
                  autoComplete="off"
                  placeholder="Guest’s name"
                  disabled={saving}
                />
                <button
                  className="primary"
                  disabled={saving || !name.trim() || name.trim() === place.values.Guest}
                >
                  Save place card
                </button>
                <div className="line">
                  {place.values.Guest && (
                    <button
                      type="button"
                      className="link"
                      disabled={saving}
                      onClick={() => void save(place, null)}
                    >
                      Clear seat
                    </button>
                  )}
                  <button
                    type="button"
                    className="link"
                    disabled={saving}
                    onClick={() => select(undefined)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
            <p role="status">{status}</p>
          </aside>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Plan />
  </AppProvider>,
);
