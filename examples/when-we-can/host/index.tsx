import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AppProvider,
  copyText,
  isAppBackendError,
  mutationKey,
  useApp,
  useDatasetQuery,
} from "dohc/app";
import "./desk.css";

type Terms = { title: string; details: string; jobs: string[] };
type Match = Terms & {
  hands: { id: number; nickname: string; choices: number[] }[];
  slots: (number | null)[];
  paths: (number[] | null)[];
};
type Plan = Match & {
  id: number;
  version: number;
  edition: number;
  stage: "draft" | "open" | "reopened" | "confirmed";
};
type Edit = { base: Plan; values: Terms };
type Write = { operation: string; input: object; key: string };
type Action = (operation: string, values?: Terms) => void;

function Lanterns({ total, covered }: { total: number; covered: number }) {
  return (
    <svg className="lamps" viewBox="0 0 208 82" aria-hidden="true">
      <path d="M0 3Q104 52 208 3" fill="none" stroke="#bcabcc" />
      <path
        fill="#f8cc93"
        d="M99 4l2 6 5 2-5 2-2 7-2-7-5-2 5-2zM166 59l2 5 4 2-4 2-2 5-2-5-4-2 4-2zM41 59l1 4 4 1-4 2-1 4-2-4-3-2 3-1z"
      />
      {Array.from({ length: total }, (_, i) => {
        const t = (i + 0.65) / (total + 0.3);
        return (
          <g
            key={i}
            transform={`translate(${t * 208} ${3 + 98 * t * (1 - t)}) scale(${Math.min(1, 6 / total)})`}
          >
            <path d="M0 0v11m-5-1h10M0 37v9" stroke="#e8be9a" strokeWidth="2" />
            <ellipse
              cx="0"
              cy="24"
              rx="12"
              ry="13"
              stroke={i < covered ? "#fff2c1" : "#ebae99"}
              fill={i < covered ? "#ffd17d" : "#794e71"}
            />
            <path
              d="M-11 20h22m-22 8h22M0 11q-10 13 0 26 10-13 0-26"
              fill="none"
              stroke={i < covered ? "#dc804c" : "#daa7a0"}
            />
          </g>
        );
      })}
    </svg>
  );
}

function Practice({ back }: { back: () => void }) {
  const { data, error } = useDatasetQuery<Match>("desk", { practice: true }, { live: false });
  const [offer, choose] = useState<number>();
  const path = data?.paths[offer ?? 0];
  return (
    <>
      <div className="row">
        <span className="eyebrow">Practice · Nothing is saved or sent</span>
        <button className="link back" onClick={back}>
          Back to draft
        </button>
      </div>
      {error ? (
        <p role="alert">Couldn’t open the example. Return to your draft and try again.</p>
      ) : !data || !path ? (
        <p role="status">Setting up the cinema…</p>
      ) : (
        <>
          <header>
            <div>
              <h1>{data.title}</h1>
              <p>{data.details}</p>
            </div>
            <Lanterns total={3} covered={offer === undefined ? 2 : 3} />
          </header>
          <div className="columns">
            <section>
              <h2>Try Jo’s offer</h2>
              <div className="ideas">
                {data.jobs.map((job, i) => (
                  <button key={job} aria-pressed={offer === i} onClick={() => choose(i)}>
                    {job}
                  </button>
                ))}
              </div>
              <p>Choose a job, even one that’s already taken.</p>
            </section>
            <aside aria-live="polite">
              <h2>{offer === undefined ? "One more hand" : "Everyone fits"}</h2>
              <div className="flow">
                <p>
                  {offer === undefined ? "If Jo brings the projector…" : "Jo · " + data.jobs[offer]}
                </p>
                {path.slice(1).map((to, i) => (
                  <p key={to}>
                    ↳ {data.hands.find((hand) => hand.id === data.slots[path[i]])?.nickname}{" "}
                    {offer === undefined ? "could switch to" : "switches to"} <b>{data.jobs[to]}</b>
                  </p>
                ))}
                {path.length === 1 && <p>Bo and Kai keep their original jobs.</p>}
                <strong>Every job would fit.</strong>
              </div>
            </aside>
          </div>
        </>
      )}
    </>
  );
}

function Editor({
  plan,
  edit,
  change,
  act,
}: {
  plan: Plan;
  edit?: Edit;
  change: (next?: Edit) => void;
  act: Action;
}) {
  const base = edit?.base ?? plan;
  const { title, details, jobs } = edit?.values ?? plan;
  const open = base.stage !== "draft";
  const [practice, trySwap] = useState(false);
  if (practice && !open && plan.stage === "draft") return <Practice back={() => trySwap(false)} />;
  const stale = base.version !== plan.version;
  const sameTerms =
    open && plan.stage !== "draft" && base.id === plan.id && base.edition === plan.edition;
  function update(patch: Partial<Terms>) {
    change({ base, values: { title, details, jobs, ...patch } });
  }
  const complete = !!title.trim() && !!details.trim() && jobs.every((j) => j.trim());
  return (
    <>
      <header>
        <div>
          <span className="eyebrow">{open ? "Private edits" : "Private draft"}</span>
          <h1>{open ? "Change the invitation" : title.trim() || "What if we…"}</h1>
          <p>One job each. We’re only in if we can do it together.</p>
          {!open && (
            <button className="practice" onClick={() => trySwap(true)}>
              Try a swap
            </button>
          )}
        </div>
        <Lanterns total={jobs.length} covered={0} />
      </header>
      <div className="columns">
        <section>
          <div className="row">
            <h2>The invitation</h2>
            {!open && (
              <button
                className="link"
                onClick={() => update({ title: "", details: "", jobs: ["", ""] })}
              >
                Start blank
              </button>
            )}
          </div>
          <label>
            What’s the plan?
            <input
              value={title}
              maxLength={80}
              onChange={(e) => update({ title: e.target.value })}
            />
          </label>
          <label>
            When, where and what to expect
            <textarea
              rows={3}
              value={details}
              maxLength={240}
              onChange={(e) => update({ details: e.target.value.replace(/[\r\n]+/g, " ") })}
            />
          </label>
          <h3>What has to happen?</h3>
          <p>One person per job. Each can offer alternatives.</p>
          {jobs.map((job, i) => (
            <div className="job" key={i}>
              <span className="number">{String(i + 1).padStart(2, "0")}</span>
              <input
                aria-label={"Job " + (i + 1)}
                value={job}
                maxLength={80}
                onChange={(e) =>
                  update({ jobs: jobs.map((s, j) => (i === j ? e.target.value : s)) })
                }
              />
              {jobs.length > 2 && (
                <button
                  className="remove"
                  aria-label={"Remove job " + (i + 1)}
                  onClick={() => update({ jobs: jobs.filter((_, j) => i !== j) })}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {jobs.length < 12 ? (
            <button className="link" onClick={() => update({ jobs: [...jobs, ""] })}>
              ＋ Add a job
            </button>
          ) : (
            <p>12 of 12 jobs</p>
          )}
        </section>
        <aside>
          <h2>{open ? "A fresh yes" : "How it works"}</h2>
          {open ? (
            <p>
              The current plan stays live while you edit. Replacing it cancels any confirmation and
              releases all {plan.hands.length} offers. Everyone must opt in again.
            </p>
          ) : (
            <p>
              Open this invitation, then add <strong>Count me in</strong> from the Library. Pass it
              around or publish that app separately. You’ll see when every job has a hand.
            </p>
          )}
          <p className="notice">
            Anyone with Count me in access, including old links, can see the title, details and jobs
            once opened. No link is created here.
          </p>
          {stale && (
            <div role="alert">
              Something changed while you were editing. Your text is still here.
              {sameTerms && edit ? (
                <button className="link" onClick={() => change({ ...edit, base: plan })}>
                  Continue with {plan.hands.length} latest offers
                </button>
              ) : (
                <p>Copy your edits before switching to the latest plan.</p>
              )}
            </div>
          )}
          <div className="actions">
            <button
              className="primary"
              disabled={stale || !complete}
              onClick={() => act("openPlan", { title, details, jobs })}
            >
              {open ? "Replace terms & release offers" : "Open invitation"}
            </button>
            {!open && (
              <button
                disabled={stale || !complete || !edit}
                onClick={() => act("saveDraft", { title, details, jobs })}
              >
                Save privately
              </button>
            )}
            {edit && (
              <button className="link" onClick={() => change()}>
                {stale ? "Discard edits & see latest" : "Discard edits"}
              </button>
            )}
          </div>
        </aside>
      </div>
    </>
  );
}

function Handoff({ text }: { text: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [notice, say] = useState("");
  return (
    <div className="handoff">
      <textarea aria-label="Guest message" ref={field} readOnly rows={5} value={text} />
      <button
        onClick={async () => {
          try {
            await copyText(text);
            say("Copied. Nothing sent.");
          } catch {
            field.current?.select();
            say("Select the text and copy it manually.");
          }
        }}
      >
        Copy message
      </button>
      <small role="status">{notice}</small>
    </div>
  );
}

// Keep the first complete match on screen for comparison. A live update can
// swap every job without changing the count. Never retarget a focused button.
function ConfirmJobs({ plan, act }: { plan: Plan; act: Action }) {
  const names = plan.slots.map((id) => {
    const hand = plan.hands.find((h) => h.id === id)!;
    return `${hand.nickname} · #${hand.id}`;
  });
  const [reviewed, review] = useState(names);
  const changes = names.flatMap((name, i) =>
    name === reviewed[i] ? [] : [`${plan.jobs[i]} — ${reviewed[i]} → ${name}`],
  );
  if (changes.length)
    return (
      <>
        <h2 role="status">The match changed</h2>
        {changes.map((change) => (
          <p key={change}>{change}</p>
        ))}
        <button className="primary review" onClick={() => review(names)}>
          Review new match
        </button>
      </>
    );
  return (
    <>
      <h2>Make it a plan?</h2>
      <p>
        Each person will see just their job or that they’re off duty. If an assigned guest
        withdraws, the plan reopens for everyone.
      </p>
      <button key="confirm" className="primary confirm" onClick={() => act("confirmPlan")}>
        Confirm these jobs
      </button>
      <p>Nothing gets sent. Ask friends to check back in Count me in.</p>
    </>
  );
}

function Board({ plan, act, revise }: { plan: Plan; act: Action; revise: () => void }) {
  const { title, details, jobs, slots, hands, paths, stage, edition } = plan;
  const on = stage === "confirmed";
  const needed = slots.filter((slot) => slot === null).length;
  const [tryJob, choose] = useState<number>();
  const job =
    tryJob !== undefined && paths[tryJob] ? tryJob : paths.findIndex((p) => p && p.length > 1);
  const path = paths[job] ?? paths.find((p) => p);
  const assigned = slots.map((id) => hands.find((h) => h.id === id));
  const extras = hands.filter((h) => !slots.includes(h.id));
  const label = on
    ? "It’s on!"
    : needed === 0
      ? "Everyone fits"
      : needed === 1
        ? "One more hand"
        : needed + " more hands";
  const message = [
    title + " · Edition " + edition,
    details,
    on
      ? "We’re on! Check Count me in for your job before you go."
      : path
        ? "Could you help with one thing? “" +
          jobs[path[0]] +
          "” would get us " +
          (needed === 1 ? "there" : "closer") +
          ". Offer in Count me in. Only if we cover every job and the host confirms."
        : "",
  ].join("\n");
  return (
    <>
      <header>
        <div>
          <span className="eyebrow">Host only / Edition {edition}</span>
          <h1>{title}</h1>
          <p>{details}</p>
        </div>
        <Lanterns total={jobs.length} covered={jobs.length - needed} />
      </header>
      {stage === "reopened" && (
        <p className="notice" role="status">
          Someone stepped back. All assignments are on hold. Confirm the new match when it’s ready.
        </p>
      )}
      <div className="columns">
        <section>
          <div className="row" role="status">
            <h2>{label}</h2>
            <b>
              {jobs.length - needed} / {jobs.length} jobs
            </b>
          </div>
          <p>
            {on
              ? "Each guest can check their own assignment."
              : "A possible match. No one is assigned until you confirm."}
          </p>
          {jobs.map((name, i) => (
            <div className="assignment" key={i}>
              <span className={assigned[i] ? "number filled" : "number"}>
                {String(i + 1).padStart(2, "0")}
              </span>
              <div>
                <strong>{name}</strong>
                {assigned[i] ? (
                  <p>
                    {assigned[i].nickname} · #{assigned[i].id}
                  </p>
                ) : (
                  <p className="gap">Still open</p>
                )}
              </div>
            </div>
          ))}
          {!!extras.length && (
            <p className="extras">
              <b>On standby</b> · {extras.map((h) => h.nickname + " #" + h.id).join(", ")}
            </p>
          )}
          {!!hands.length && (
            <details>
              <summary>All offers · {hands.length}</summary>
              {hands.map((h) => (
                <p key={h.id}>
                  <b>
                    {h.nickname} · #{h.id}
                  </b>
                  <br />
                  {h.choices.map((i) => jobs[i]).join(" · ")}
                </p>
              ))}
            </details>
          )}
          <div className="actions">
            <button onClick={revise}>Change invitation</button>
            <details>
              <summary>End invitation</summary>
              <p>
                Release everyone and hide this plan. A private draft keeps the wording. Old links
                will see the next invitation you open.
              </p>
              <button className="link" onClick={() => act("retirePlan")}>
                End & start a draft
              </button>
            </details>
          </div>
        </section>
        <aside>
          {path ? (
            <>
              <h2>Who could help?</h2>
              <p>Try one more hand. See who could switch without changing their offer.</p>
              <div role="group" aria-label="Try another hand" className="ideas">
                {paths.map(
                  (p, i) =>
                    p && (
                      <button key={i} aria-pressed={path[0] === i} onClick={() => choose(i)}>
                        {jobs[i]}
                      </button>
                    ),
                )}
              </div>
              <div className="flow" aria-live="polite">
                <p>
                  If someone takes <b>{jobs[path[0]]}</b>…
                </p>
                {path.slice(1).map((to, i) => (
                  <p key={to}>
                    <span aria-hidden="true">↳ </span>
                    {assigned[path[i]]?.nickname} could switch to <b>{jobs[to]}</b>
                  </p>
                ))}
                <strong>{needed === 1 ? "Every job would fit." : "That’s one fewer gap."}</strong>
              </div>
            </>
          ) : !on ? (
            <ConfirmJobs plan={plan} act={act} />
          ) : (
            <>
              <h2>The handoff</h2>
              <p>
                Ask everyone to check their own ticket. An assigned guest stepping back reopens the
                plan.
              </p>
            </>
          )}
          {(path || on) && (
            <>
              <h3>Guest message</h3>
              <Handoff key={message} text={message} />
              <p>Use your own chat. Include the guest link separately if you’ve published one.</p>
            </>
          )}
        </aside>
      </div>
    </>
  );
}

function Host() {
  const app = useApp();
  const { data: plan, error, loading, reload, revision } = useDatasetQuery<Plan>("desk");
  const [edit, change] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [pending, retry] = useState<Write>();
  const [saved, setSaved] = useState(0);
  const [message, say] = useState("");
  const main = useRef<HTMLElement>(null);
  const waiting = saved > (revision ?? 0);
  const locked = busy || !!pending || waiting;

  async function write(request: Write) {
    setBusy(true);
    say("");
    try {
      const reply = await app.invoke(request.operation, request.input, request.key);
      setSaved(reply.revision);
      change(undefined);
      retry(undefined);
      say(
        request.operation === "saveDraft"
          ? "Saved privately."
          : request.operation === "retirePlan"
            ? "Invitation ended."
            : "",
      );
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
        say("No confirmation yet. Retry here to check the same request.");
      }
    } finally {
      setBusy(false);
      main.current?.focus();
    }
  }
  function act(operation: string, values?: Terms) {
    if (locked || !plan) return;
    void write({
      operation,
      input: { version: plan.version, ...values },
      key: mutationKey(operation),
    });
  }
  return (
    <main ref={main} tabIndex={-1}>
      <div className="bar">
        <strong>
          <span aria-hidden="true">✦</span> When we can
        </strong>
        <button className="link" disabled={busy || loading} onClick={reload}>
          Refresh
        </button>
      </div>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {pending && (
        <button disabled={busy} onClick={() => void write(pending)}>
          Retry
        </button>
      )}
      {error ? (
        <p role="alert">Can’t check the guest list. Refresh to see the latest.</p>
      ) : (
        (!plan || waiting) && (
          <p role="status">{waiting ? "Saved. Refreshing…" : "Opening the desk…"}</p>
        )
      )}
      {plan && (
        <fieldset disabled={locked || !!error}>
          {edit || plan.stage === "draft" ? (
            <Editor
              plan={plan}
              edit={edit}
              change={(next) => {
                change(next);
                say("");
              }}
              act={act}
            />
          ) : (
            <Board
              key={[plan.id, plan.edition].join("-")}
              plan={plan}
              act={act}
              revise={() => {
                const { title, details, jobs } = plan;
                change({ base: plan, values: { title, details, jobs } });
                main.current?.focus();
              }}
            />
          )}
        </fieldset>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Host />
  </AppProvider>,
);
