import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { Evening } from "./Evening";
import "./ticket.css";

type Terms = { edition: number; title: string; details: string; jobs: string[] };
type Invitation = Terms & {
  id: number;
  version: number;
  stage: "open" | "confirmed" | "reopened";
  covered: number;
  helps: boolean[];
  local: boolean;
  mine: { nickname: string; choices: number[]; assignment: number | null } | null;
  previous: Terms | null;
};
type Offer = { nickname: string; choices: number[] };
type Write = { op: "offer" | "withdraw"; input: object; key: string };

function Spark() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M10 0Q11 9 19 10Q11 11 10 20Q9 11 1 10Q9 9 10 0" />
    </svg>
  );
}

function Changed({ now }: { now: Invitation }) {
  const old = now.previous;
  if (!old) return null;
  const removed = old.jobs.filter((job) => !now.jobs.includes(job));
  const added = now.jobs.filter((job) => !old.jobs.includes(job));
  const reordered =
    !removed.length && !added.length && now.jobs.some((job, i) => job !== old.jobs[i]);
  const unchanged =
    old.title === now.title &&
    old.details === now.details &&
    !removed.length &&
    !added.length &&
    !reordered;
  return (
    <section className="changed" role="status">
      <strong>Your earlier offer has expired.</strong> This is edition {now.edition}. Choose again
      only if it still works.
      {old.title !== now.title && <p className="diff">New title · {now.title}</p>}
      {old.details !== now.details && <p className="diff">New details · {now.details}</p>}
      {!!removed.length && <p className="diff">Removed · {removed.join(" · ")}</p>}
      {!!added.length && <p className="diff">Added · {added.join(" · ")}</p>}
      {reordered && <p className="diff">The jobs changed order.</p>}
      {unchanged && <p className="diff">The host has returned to the earlier wording.</p>}
      <details>
        <summary>Compare with edition {old.edition}</summary>
        <p>
          <b>Then</b> · {old.title} — {old.details}
        </p>
        <p>{old.jobs.join(" · ")}</p>
        <p>
          <b>Now</b> · {now.title} — {now.details}
        </p>
        <p>{now.jobs.join(" · ")}</p>
      </details>
    </section>
  );
}

function Reply({ plan, send }: { plan: Invitation; send: (offer?: Offer) => void }) {
  const { mine, jobs, covered, helps } = plan;
  const [editing, edit] = useState(false);
  const [nickname, rename] = useState(mine?.nickname ?? "");
  const [choices, select] = useState(mine?.choices ?? []);
  const ready = covered === jobs.length;
  const on = plan.stage === "confirmed";
  const remaining = jobs.length - covered;
  const adds = !mine && choices.some((i) => helps[i]);

  if (on || (mine && !editing)) {
    const job = mine?.assignment;
    return (
      <section className="receipt" role="status">
        <span className="overline">{on ? "Confirmed by the host" : "Offer saved"}</span>
        <h2>
          {mine
            ? on && job !== null && job !== undefined && job >= 0
              ? jobs[job]
              : job === -1
                ? "You’re on standby"
                : "You’re in if it works"
            : "The plan is set"}
        </h2>
        {mine ? (
          <>
            <p>
              {mine.nickname},{" "}
              {on
                ? job === -1
                  ? "no job for now. Check back in case someone steps back and the host confirms a new match."
                  : "that’s your one job. Check back before you go."
                : "you’ve offered to do any one of these. Wait for the host to confirm here before you act."}
            </p>
            {!on && (
              <ul>
                {mine.choices.map((i) => (
                  <li key={i}>{jobs[i]}</li>
                ))}
              </ul>
            )}
            {!on && (
              <button className="primary" onClick={() => edit(true)}>
                Change my offer
              </button>
            )}
            {on && job !== -1 && (
              <p className="fine">If you withdraw, everyone’s assignments reopen.</p>
            )}
            <button className="quiet" onClick={() => send()}>
              Withdraw my offer
            </button>
          </>
        ) : (
          <p>Every job has a volunteer. No new offers are needed.</p>
        )}
      </section>
    );
  }

  // Some app frames allow scripts but block form submission, including submit events.
  function submit() {
    if (nickname.trim() && choices.length) send({ nickname: nickname.trim(), choices });
  }
  return (
    <div>
      <fieldset>
        <legend>What could you do?</legend>
        <p>
          Pick any. You’ll take <b>one at most</b>, only if every job is covered and the host
          confirms.
        </p>
        <div className="jobs">
          {jobs.map((job, i) => {
            const checked = choices.includes(i);
            return (
              <label key={i} className={checked ? "choice picked" : "choice"}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    select(checked ? choices.filter((j) => i !== j) : [...choices, i])
                  }
                />
                <span>{job}</span>
                {helps[i] && !mine && (
                  <span className="spark">
                    <Spark />
                    <span className="sr">Moves us closer</span>
                  </span>
                )}
              </label>
            );
          })}
        </div>
        <p className="hint" aria-live="polite">
          {mine ? (
            "Saving replaces your earlier choices."
          ) : ready ? (
            "Every job can be covered. You can still be a backup."
          ) : adds ? (
            remaining === 1 ? (
              "Your offer could light the last lantern."
            ) : (
              "Your offer could light one more lantern."
            )
          ) : choices.length ? (
            "Those jobs are covered. A starred job could light another lantern."
          ) : (
            <>
              <Spark />
              Starred jobs move us closer, even with a swap.
            </>
          )}
        </p>
      </fieldset>
      <label className="name">
        Nickname for the host
        <input
          autoComplete="off"
          required
          value={nickname}
          maxLength={40}
          onChange={(e) => rename(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) submit();
          }}
        />
      </label>
      <button className="primary" disabled={!nickname.trim() || !choices.length} onClick={submit}>
        {mine ? "Update my offer" : "Count me in if we can"}
      </button>
      {mine && (
        <button
          className="quiet"
          type="button"
          onClick={() => {
            rename(mine.nickname);
            select(mine.choices);
            edit(false);
          }}
        >
          Keep my earlier offer
        </button>
      )}
      <p className="fine">
        The host sees your name and choices. Other guests see progress and hints.
        {plan.local
          ? " Save your ticket to return on this device."
          : " Come back in this browser to change or withdraw."}
      </p>
    </div>
  );
}

function Local({
  ticket,
  switchTo,
}: {
  ticket: string | null;
  switchTo: (value: string | null) => void;
}) {
  const [code, type] = useState("");
  const clean = code.toLowerCase().replace(/\s/g, "");
  const valid = /^[a-f0-9]{16}$/.test(clean);
  return (
    <div className="local">
      {ticket ? (
        <>
          <details>
            <summary>Show my private ticket</summary>
            <p>Anyone here with this ticket can change your offer. Keep it private.</p>
            <code>{ticket.match(/.{4}/g)?.join(" ")}</code>
          </details>
          <p>Keep your ticket before reloading or passing the device.</p>
          <button className="quiet" onClick={() => switchTo(null)}>
            Pass the device
          </button>
        </>
      ) : (
        <details>
          <summary>Already offered here? Find my ticket</summary>
          <label>
            Private ticket · 16 letters and digits
            <input
              name="ticket"
              value={code}
              onChange={(e) => type(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={24}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && valid) switchTo(clean);
              }}
            />
          </label>
          <button disabled={!valid} className="quiet" onClick={() => switchTo(clean)}>
            Open my ticket
          </button>
        </details>
      )}
    </div>
  );
}

function Guest() {
  const app = useApp();
  const [ticket, setTicket] = useState<string | null>(null);
  const [pending, retry] = useState<Write>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(0);
  const [message, say] = useState("");
  const top = useRef<HTMLHeadingElement>(null);
  const { data, error, loading, reload, revision } = useDatasetQuery<
    Invitation | { stage: "waiting" }
  >("invitation", { ticket });
  const plan = data && data.stage !== "waiting" && !error ? data : null;
  const on = plan?.stage === "confirmed";
  const needed = plan && plan.jobs.length - plan.covered;
  const waiting = saved > (revision ?? 0);
  const locked = busy || !!pending || waiting;

  function switchTo(next: string | null) {
    setTicket(next);
    say("");
    top.current?.focus();
  }
  async function write(request: Write) {
    setBusy(true);
    say("");
    try {
      const reply = await app.invoke<{ ticket: string | null }>(
        request.op,
        request.input,
        request.key,
      );
      setSaved(reply.revision);
      retry(undefined);
      setTicket(reply.result.ticket);
      if (request.op === "withdraw") say("You’ve withdrawn. Nothing is expected of you.");
      reload();
    } catch (e) {
      if (isAppBackendError(e) && e.refusal) {
        retry(undefined);
        say(e.refusal.message);
        reload();
      } else if (!pending && isAppBackendError(e) && !e.uncertain) {
        say("Couldn’t save. Check access and refresh.");
      } else {
        retry(request);
        say("No confirmation yet. Retry on this page to avoid sending twice.");
      }
    } finally {
      setBusy(false);
      top.current?.focus();
    }
  }
  function send(offer?: Offer) {
    if (!plan || locked) return;
    const op = offer ? "offer" : "withdraw";
    const { id, edition, version } = plan;
    void write({ op, input: { ticket, id, edition, version, ...offer }, key: mutationKey(op) });
  }
  return (
    <main>
      <div className="bar">
        <span className="brand">
          <Spark /> Count me in
        </span>
        <button className="refresh" onClick={reload} disabled={loading || busy}>
          Refresh
        </button>
      </div>
      <div className="layout">
        <header>
          <div className="headline">
            <div className="issue">
              {plan ? "Invitation  /  Edition " + plan.edition : "When we can"}
            </div>
            <h1 ref={top} tabIndex={-1}>
              {plan?.title ?? "A little light"}
            </h1>
            {plan && <p>{plan.details}</p>}
          </div>
          <Evening count={plan?.jobs.length ?? 3} lit={plan?.covered ?? 0} on={on} />
          {plan && (
            <div className="status" role="status">
              <strong>
                {on
                  ? "It’s on!"
                  : !needed
                    ? "All lit. Waiting for the host."
                    : needed === 1
                      ? "One more hand"
                      : needed + " more hands"}
              </strong>
              <span>
                {plan.covered} of {plan.jobs.length} jobs covered
              </span>
            </div>
          )}
        </header>
        <div className="ticket">
          {message && (
            <p className="note" role="status">
              {message}
            </p>
          )}
          {pending && (
            <button className="primary" disabled={busy} onClick={() => void write(pending)}>
              Retry {pending.op === "offer" ? "offer" : "withdrawal"}
            </button>
          )}
          {error ? (
            <p role="alert">
              {error.refusal?.message ?? "Can’t check this invitation. Try Refresh."}
            </p>
          ) : !plan ? (
            <section role="status">
              <h2>{data ? "No open invitation" : "Checking the invitation…"}</h2>
              {data && <p>There’s nothing to commit to. Refresh when the host opens a plan.</p>}
            </section>
          ) : (
            <>
              {plan.stage === "reopened" && (
                <p className="note" role="status">
                  Someone stepped back. All assignments are on hold until the host confirms again.
                </p>
              )}
              {plan.edition > 1 && !plan.previous && !plan.mine && (
                <p className="note">Revised invitation. Earlier offers no longer count.</p>
              )}
              <Changed now={plan} />
              {waiting && <p role="status">Saved. Checking the plan…</p>}
              <fieldset className="response" disabled={locked}>
                <Reply
                  key={[plan.id, plan.edition, plan.version, on].join("-")}
                  plan={plan}
                  send={send}
                />
                {plan.local && <Local ticket={ticket} switchTo={switchTo} />}
              </fieldset>
            </>
          )}
          {(error || data?.stage === "waiting") && ticket && !busy && !pending && (
            <button className="quiet" onClick={() => switchTo(null)}>
              Back to invitation
            </button>
          )}
        </div>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Guest />
  </AppProvider>,
);
