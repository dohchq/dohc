import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { Rain } from "./Rain";
import "./ballot.css";

type Open = {
  stage: "Open";
  key: string;
  title: string;
  intro: string;
  options: { title: string; detail: string }[];
};
type Ballot =
  | Open
  | { stage: "Waiting" | "Closed" }
  | { stage: "Decided"; title: string; choice: string; message: string };
const ratings = [
  ["love", "Love it", "M12 21C8 17 2 14 2 8a5 5 0 0 1 10-1 5 5 0 0 1 10 1c0 6-6 9-10 13Z"],
  ["yes", "Works", "m3 12 6 6L21 5"],
  ["no", "Can’t", "m5 5 14 14M19 5 5 19"],
];

function Reply({ ballot, reload }: { ballot: Open; reload: () => void }) {
  const app = useApp();
  const [name, rename] = useState("");
  const [note, write] = useState("");
  const [values, rate] = useState<string[]>(ballot.options.map(() => ""));
  const [receipt, remember] = useState<string | null>(null);
  const [sent, show] = useState(false);
  const [pending, retry] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, say] = useState("");
  const count = values.filter(Boolean).length;
  const locked = !!pending || busy;

  async function submit() {
    const key = pending || mutationKey("reply");
    setBusy(true);
    say("");
    try {
      const { result } = await app.invoke<{ receipt: string }>(
        "respond",
        { key: ballot.key, name: name.trim(), ratings: values, note: note.trim(), receipt },
        key,
      );
      remember(result.receipt);
      retry("");
      show(true);
    } catch (e) {
      if (isAppBackendError(e) && e.refusal) {
        retry("");
        say(e.refusal.message);
        if (e.refusal.code === "not_open") reload();
      } else if (!pending && isAppBackendError(e) && !e.uncertain) {
        say("Couldn’t send. Check that the invitation is still open.");
      } else {
        retry(key);
        say("No confirmation yet. Retry here to avoid sending twice.");
      }
    } finally {
      setBusy(false);
    }
  }
  if (sent)
    return (
      <section className="ticket saved" role="status">
        <span className="stamp">Received</span>
        <h2>Thanks, {name.trim()}!</h2>
        <p>Check back here for the plan.</p>
        {ballot.options.map((o, i) => (
          <div className="summary" key={o.title}>
            <strong>{o.title}</strong>
            <b className={values[i]}>{ratings.find(([value]) => value === values[i])?.[1]}</b>
          </div>
        ))}
        {note.trim() && <p>“{note.trim()}”</p>}
        <button className="send" onClick={() => show(false)}>
          Change my reply
        </button>
        <small>Keep this page open to edit. Reloading loses your edit key.</small>
      </section>
    );
  return (
    <form
      className="ticket"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && name.trim() && values.every(Boolean)) void submit();
      }}
    >
      <div className="before">
        <div>
          <strong>Rate each idea</strong> <small>“Can’t” rules it out.</small>
        </div>
        <span aria-live="polite">
          {count} of {values.length}
        </span>
      </div>
      <div className="progress">
        {values.map((v, i) => (
          <i key={i} className={v ? "filled" : ""} />
        ))}
      </div>
      {ballot.options.map((o, i) => (
        <section className="option" key={o.title} role="group" aria-label={o.title}>
          <div className="item">
            <b aria-hidden="true">{String.fromCharCode(65 + i)}</b>
            <div>
              <h2>{o.title}</h2>
              {o.detail && <p>{o.detail}</p>}
            </div>
          </div>
          <div className="ratings">
            {ratings.map(([value, label, path]) => (
              <button
                type="button"
                key={value}
                disabled={locked}
                className={value}
                aria-pressed={value === values[i]}
                onClick={() => rate(values.map((v, index) => (index === i ? value : v)))}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d={path} />
                </svg>
                {label}
              </button>
            ))}
          </div>
        </section>
      ))}
      <div className="identity">
        <label>
          Your name
          <input
            required
            autoComplete="off"
            maxLength={32}
            disabled={locked}
            value={name}
            onChange={(e) => rename(e.target.value)}
            placeholder="Nickname is fine"
          />
        </label>
        <label>
          Note <span>(optional)</span>
          <input
            maxLength={180}
            disabled={locked}
            value={note}
            onChange={(e) => write(e.target.value)}
            placeholder="Timing, needs…"
          />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy || !name.trim() || count !== values.length} className="send">
        {busy
          ? "Sending…"
          : pending
            ? "Retry reply"
            : receipt
              ? "Update my reply"
              : "Send my picks"}{" "}
        <span aria-hidden="true">↗</span>
      </button>
      <small>Only the host sees your reply.</small>
    </form>
  );
}

function Invitation() {
  const { data, loading, error, reload } = useDatasetQuery<Ballot>("ballot");
  const title = data?.stage === "Decided" || data?.stage === "Open" ? data.title : "Pick together";
  return (
    <main>
      <header>
        <div className="top">
          <strong>
            <span aria-hidden="true">✳</span> Pick together
          </strong>
          <button disabled={loading} onClick={reload}>
            Refresh
          </button>
        </div>
        <div className="hero">
          <h1>{title}</h1>
          <Rain />
        </div>
        {data?.stage === "Open" && data.intro && <p className="intro">{data.intro}</p>}
        {error && <p role="alert">Can’t check the ballot. Try Refresh.</p>}
      </header>
      {data?.stage === "Open" ? (
        <Reply key={data.key} ballot={data} reload={reload} />
      ) : (
        <section className="ticket saved" role="status">
          {data?.stage === "Decided" ? (
            <>
              <span className="stamp">It’s a plan</span>
              <h2>{data.choice}</h2>
              <p>{data.message}</p>
            </>
          ) : data?.stage === "Closed" ? (
            <>
              <h2>Voting’s closed</h2>
              <p>Check back here for the final choice.</p>
            </>
          ) : data ? (
            <>
              <h2>No open ballot yet</h2>
              <p>Refresh when the host opens voting.</p>
            </>
          ) : (
            <p>{loading ? "Checking the invitation…" : "Invitation unavailable"}</p>
          )}
        </section>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Invitation />
  </AppProvider>,
);
