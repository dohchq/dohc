import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { Lemons, Table } from "./Table";

type Request = { key: string; seat: number; name: string };

function Invitation() {
  const app = useApp();
  const {
    data: open,
    error,
    reload,
    loading,
  } = useDatasetQuery<number[]>("openSeats", {}, { live: false });
  const [seat, choose] = useState<number>();
  const [name, setName] = useState("");
  const [saved, setSaved] = useState<number>();
  const [pending, setPending] = useState<Request>();
  const [saving, setSaving] = useState(false);
  const [message, say] = useState("");

  async function reserve(request: Request) {
    setSaving(true);
    say("");
    try {
      const { result } = await app.invoke<{ seat: number }>(
        "reserve",
        { seat: request.seat, name: request.name },
        request.key,
      );
      setSaved(result.seat);
      setPending(undefined);
    } catch (cause) {
      if (isAppBackendError(cause) && cause.refusal) {
        setPending(undefined);
        if (cause.refusal.code === "seat_taken") {
          choose(undefined);
          say("Someone just took that seat.");
          reload();
        } else say(cause.refusal.message);
      } else if (!pending && isAppBackendError(cause) && !cause.uncertain) {
        say("I couldn’t save this place card. Refresh the table or check with me.");
      } else {
        setPending(request);
        say("I couldn’t confirm your seat. Retry here with the same details, or check with me.");
      }
    } finally {
      setSaving(false);
    }
  }

  const locked = saving || !!pending;
  return (
    <main className="invite">
      <header>
        <Lemons />
        <h1>
          Sunday <i>supper</i>
        </h1>
        <p className="when">May 16 · 6:30 pm · On the porch</p>
        <p className="letter">I’m making lemon pasta. Come hungry!</p>
      </header>
      {saved ? (
        <section className="receipt" role="status">
          <strong>{saved}</strong>
          <h2>Seat {saved} is yours!</h2>
          <p>
            See you on the porch. If plans change, send me a note and I’ll move your place card.
          </p>
        </section>
      ) : (
        <>
          {open && (
            <>
              <Table
                open={open}
                selected={seat}
                choose={
                  locked
                    ? undefined
                    : (n) => {
                        choose(n);
                        say("");
                      }
                }
              />
              <div className="line">
                <b>
                  {open.length
                    ? `${open.length} ${open.length === 1 ? "seat" : "seats"} open`
                    : "Full table"}
                </b>
                <span>✓ Taken</span>
                <button
                  className="link"
                  type="button"
                  disabled={locked || loading}
                  onClick={() => {
                    choose(undefined);
                    say("");
                    reload();
                  }}
                >
                  Refresh
                </button>
              </div>
            </>
          )}
          {message && <p role="alert">{message}</p>}
          {error && (
            <p role="alert">
              I couldn’t check the table.{" "}
              <button className="link" onClick={reload}>
                Try again
              </button>
            </p>
          )}
          {!open && loading && <p role="status">Checking the table…</p>}
          {open &&
            (open.length || pending ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!saving && seat && name.trim())
                    void reserve(
                      pending ?? { key: mutationKey("reserve"), seat, name: name.trim() },
                    );
                }}
              >
                <label htmlFor="name">Your place card</label>
                <input
                  id="name"
                  placeholder="First name or nickname"
                  autoComplete="off"
                  required
                  maxLength={32}
                  disabled={locked}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <button
                  className="primary"
                  disabled={saving || !seat || !name.trim() || (!pending && !!error)}
                >
                  {saving
                    ? "Saving…"
                    : pending
                      ? `Retry seat ${seat}`
                      : seat
                        ? `Save me seat ${seat}`
                        : "Pick a numbered plate"}
                </button>
                <small>Only the hosts see your name.</small>
              </form>
            ) : (
              <p role="status">Every seat’s spoken for. Message me and I’ll see what I can do.</p>
            ))}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Invitation />
  </AppProvider>,
);
