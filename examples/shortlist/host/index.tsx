import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { compare, type Plan, type Draft, type Option, type Rating } from "./results";
import "./plan.css";

type Act = (op: string, values?: object) => Promise<boolean>;
type Props = { plan: Plan; act: Act };
const empty = () => ({ title: "", detail: "", included: true });
const line = (text: string) => text.replace(/[\r\n]+/g, " ");

function Hills() {
  return (
    <svg aria-hidden="true" viewBox="0 0 200 70" fill="none">
      <circle cx="124" cy="34" r="28" fill="#f65d3b" />
      <path fill="#82abcf" d="M10 66Q35 48 77 22Q91 17 102 28Q125 48 160 66Z" />
      <path fill="#fdfcf3" d="M50 40L77 22Q91 17 102 28L117 41L92 33L86 42L76 35Z" />
      <path fill="#284b74" d="M0 66Q46 35 97 54Q112 58 144 42Q164 36 200 66Z" />
      <path stroke="#fdfcf3" strokeWidth="2" d="M19 61H80M76 57H95M113 62H174M142 57H161" />
      <path stroke="#254466" strokeWidth="2" d="M28 21q6-2 9 3 1-6 8-7m7-6q5-2 8 2 2-4 6-4" />
    </svg>
  );
}

function Editor({ plan, act }: Props) {
  const [draft, set] = useState<Draft>();
  const [base, start] = useState(plan.version);
  const { title, intro, options, followUp } =
    draft ?? (plan.options.length || plan.title ? plan : { ...plan, options: [empty(), empty()] });
  const stale = !!draft && base !== plan.version;
  const included = options.filter((o) => o.included).length;
  function edit(values: Partial<Draft>) {
    if (!draft) start(plan.version);
    set({ title, intro, options, followUp, ...values });
  }
  function option(i: number, patch: Partial<Option>) {
    edit({ options: options.map((o, index) => (index === i ? { ...o, ...patch } : o)) });
  }
  async function save(op: string) {
    if (await act(op, { title, intro, options, followUp, version: draft ? base : plan.version }))
      set(undefined);
  }
  return (
    <>
      <div className="heading">
        <div>
          <span className="tag">Private draft</span>
          <textarea
            rows={1}
            aria-label="Plan title"
            className="title"
            value={title}
            placeholder="What are we deciding?"
            maxLength={72}
            onChange={(e) => edit({ title: line(e.target.value) })}
          />
        </div>
        <Hills />
      </div>
      <div className="columns">
        <section>
          <div className="row">
            <h2>Your ideas</h2>
            {draft ? (
              <button className="link" onClick={() => set(undefined)}>
                Discard edits
              </button>
            ) : (
              <button
                className="link"
                onClick={() =>
                  edit({ title: "", intro: "", options: [empty(), empty()], followUp: null })
                }
              >
                Start blank
              </button>
            )}
          </div>
          <p>Edit any line. Tick the ideas friends can see.</p>
          <div className="options">
            {options.map((o, i) => (
              <div className={"idea" + (o.included ? "" : " off")} key={i}>
                <input
                  type="checkbox"
                  aria-label={"Include option " + (i + 1)}
                  checked={o.included}
                  onChange={(e) => option(i, { included: e.target.checked })}
                />
                <div>
                  <textarea
                    rows={1}
                    className="name"
                    aria-label={"Option " + (i + 1)}
                    value={o.title}
                    maxLength={72}
                    placeholder="Idea"
                    onChange={(e) => option(i, { title: line(e.target.value) })}
                  />
                  <textarea
                    rows={1}
                    aria-label={"Details " + (i + 1)}
                    value={o.detail}
                    maxLength={120}
                    placeholder="Cost, timing, location…"
                    onChange={(e) => option(i, { detail: line(e.target.value) })}
                  />
                </div>
                <button
                  className="remove"
                  aria-label={"Remove option " + (i + 1)}
                  onClick={() => edit({ options: options.filter((_, index) => i !== index) })}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          {options.length < 10 ? (
            <button className="link add" onClick={() => edit({ options: [...options, empty()] })}>
              ＋ Add idea
            </button>
          ) : (
            <p>10 of 10 ideas</p>
          )}
        </section>
        <aside>
          <label>
            Invitation
            <textarea
              rows={3}
              maxLength={150}
              value={intro}
              placeholder="When, where, budget…"
              onChange={(e) => edit({ intro: line(e.target.value) })}
            />
          </label>
          <label>
            Private follow-up
            <textarea
              rows={1}
              value={followUp ?? ""}
              maxLength={240}
              placeholder="For your eyes only"
              onChange={(e) => edit({ followUp: line(e.target.value) })}
            />
          </label>
          <div className="dashed">
            <h3>
              {included} {included === 1 ? "idea" : "ideas"} for friends
            </h3>
            <p>
              Anyone with Pick together access, including old links, will see the title, invitation
              and checked ideas. Opening locks them. No link is created.
            </p>
          </div>
          {stale && (
            <p role="alert">
              The draft changed elsewhere. Copy any edits you need before discarding.
            </p>
          )}
          <div className="actions">
            <button disabled={!draft || stale} onClick={() => save("saveDraft")}>
              Save draft
            </button>
            <button
              className="primary"
              disabled={stale || included < 2}
              onClick={() => save("openBallot")}
            >
              Open ballot
            </button>
          </div>
        </aside>
      </div>
    </>
  );
}

function Vote({ plan, act }: Props) {
  const options = plan.options.filter((o) => o.included);
  const [ratings, edit] = useState<Array<Rating | null>>();
  if (!ratings)
    return (
      <button className="link" onClick={() => edit(plan.myVote ?? options.map(() => null))}>
        {plan.myVote ? "Change my vote" : "Add my vote"}
      </button>
    );
  return (
    <div className="vote">
      {options.map((o, i) => (
        <label key={o.title}>
          {o.title}
          <select
            aria-label={"Vote on " + o.title}
            value={ratings[i] ?? ""}
            onChange={(e) =>
              edit(ratings.map((r, n) => (i === n ? (e.target.value as Rating) : r)))
            }
          >
            <option value="" disabled>
              Rate it
            </option>
            <option value="love">Love it</option>
            <option value="yes">Works</option>
            <option value="no">Can’t</option>
          </select>
        </label>
      ))}
      <div className="actions">
        <button onClick={() => edit(undefined)}>Cancel</button>
        <button
          className="primary"
          disabled={!ratings.every(Boolean)}
          onClick={async () => {
            if (await act("myVote", { ratings })) edit(undefined);
          }}
        >
          Save my vote
        </button>
      </div>
    </div>
  );
}

function Results({ plan, act }: Props) {
  const [choice, pick] = useState("");
  const [message, write] = useState("");
  const { stage, myVote, replies } = plan;
  const people = myVote ? [{ name: "You", ratings: myVote, note: "" }, ...replies] : replies;
  const { ranked, possible, favorites } = compare(plan.options, people);
  const notes = replies.filter((r) => r.note);
  const open = stage === "Open";
  const selected = stage === "Decided";
  const label = !people.length
    ? open
      ? "Waiting for votes"
      : "No votes received"
    : !possible.length
      ? "Nothing works for everyone"
      : people.length === 1
        ? open
          ? "One vote so far"
          : "One vote received"
        : favorites.length === 1
          ? "Best fit for everyone"
          : favorites.length + " tied for best fit";
  return (
    <>
      <div className="heading">
        <div>
          <span className="tag">
            {open ? "Voting open" : selected ? "Decided" : "Voting closed"}
          </span>
          <h1>{plan.title}</h1>
        </div>
        <Hills />
      </div>
      <div className="columns">
        <section>
          {selected && (
            <div className="decision">
              <b>It’s a plan</b>
              <h2>{plan.choice}</h2>
              <p>{plan.message}</p>
            </div>
          )}
          <div className="row">
            <h2>{label}</h2>
            <strong>
              {people.length} {people.length === 1 ? "vote" : "votes"}
            </strong>
          </div>
          <p>
            {!possible.length
              ? "Try a new shortlist. Each idea has at least one “Can’t”."
              : "A “Can’t” rules it out. Most “Love it” votes break ties."}
          </p>
          <div className="options">
            {ranked.map((o) => (
              <article
                className={
                  o.no.length ? "blocked" : people.length && favorites.includes(o) ? "best" : ""
                }
                key={o.title}
              >
                <div className="row">
                  <h3>{o.title}</h3>
                  {people.length > 0 && (
                    <b>{o.no.length ? o.no.length + " can’t" : o.love.length + " ♥"}</b>
                  )}
                </div>
                <p>{o.detail}</p>
                {o.no.length > 0 && (
                  <p className="veto">
                    <b>Can’t</b> · {o.no.join(", ")}
                  </p>
                )}
                {o.love.length > 0 && (
                  <p>
                    <b>Love it</b> · {o.love.join(", ")}
                  </p>
                )}
                {o.yes.length > 0 && (
                  <p>
                    <b>Works</b> · {o.yes.join(", ")}
                  </p>
                )}
              </article>
            ))}
          </div>
          {notes.length > 0 && (
            <div className="dashed">
              <h3>Notes to you</h3>
              {notes.map((r, i) => (
                <p key={i}>
                  <strong>{r.name}</strong> · {r.note}
                </p>
              ))}
            </div>
          )}
        </section>
        <aside>
          {open ? (
            <>
              <h2>Invite a friend</h2>
              <p>
                Open <strong>Pick together</strong> to try the ballot. For a live link, publish only{" "}
                <strong>shortlist/guest</strong>. Keep this canvas private.
              </p>
              <Vote plan={plan} act={act} />
              <div className="dashed">
                <p>Close to stop changes and choose from the remaining ideas.</p>
                <button className="primary" onClick={() => act("closeBallot")}>
                  Close ballot
                </button>
              </div>
            </>
          ) : (
            <>
              {!selected && possible.length > 0 && (
                <>
                  <label>
                    Final choice
                    <select value={choice} onChange={(e) => pick(e.target.value)}>
                      <option value="">Choose an idea</option>
                      {possible.map((o) => (
                        <option key={o.title}>{o.title}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Message for friends
                    <textarea
                      maxLength={180}
                      rows={3}
                      value={message}
                      placeholder="Where to meet, what to bring…"
                      onChange={(e) => write(line(e.target.value))}
                    />
                  </label>
                  <button
                    className="primary"
                    disabled={!choice}
                    onClick={() => act("choose", { choice, message })}
                  >
                    Show decision to guests
                  </button>
                </>
              )}
              {selected && (
                <>
                  <h2>Ready to go</h2>
                  <p>Friends can see your choice and message in Pick together.</p>
                </>
              )}
              <div className="dashed">
                <h3>Another round</h3>
                <p>
                  Starting a draft removes this {selected ? "decision" : "ballot"} from the guest
                  app. Your record stays in Decisions.
                </p>
                <div className="actions">
                  <button onClick={() => act("newDraft", { copy: true })}>Revise ideas</button>
                  <button onClick={() => act("newDraft", { copy: false })}>Start blank</button>
                </div>
              </div>
            </>
          )}
          <div className="dashed">
            <h3>Private follow-up</h3>
            <p>{plan.followUp}</p>
            <p>
              In the Decisions table, right-click this plan and choose Add to canvas to edit it
              there.
            </p>
          </div>
        </aside>
      </div>
    </>
  );
}

function Shortlist() {
  const app = useApp();
  const { data, loading, error, reload } = useDatasetQuery<Plan>("plan");
  const [busy, setBusy] = useState(false);
  const [notice, say] = useState("");
  const act: Act = async (op, values = {}) => {
    if (!data || busy) return false;
    setBusy(true);
    say("");
    try {
      await app.invoke(op, { id: data.id, version: data.version, ...values }, mutationKey(op));
      if (op === "saveDraft") say("Saved privately.");
      return true;
    } catch (e) {
      say(
        isAppBackendError(e) && e.refusal
          ? e.refusal.message
          : "Couldn’t confirm. Check the refreshed plan before trying again.",
      );
      return false;
    } finally {
      setBusy(false);
      reload();
    }
  };
  return (
    <main>
      <header>
        <strong>
          <span aria-hidden="true">✳</span> Shortlist
        </strong>
        <button disabled={loading || busy} className="link" onClick={reload}>
          Refresh
        </button>
      </header>
      {error && <p role="alert">Couldn’t load this plan. Try Refresh.</p>}
      {!data && loading && <p role="status">Opening your shortlist…</p>}
      {data && (
        <fieldset key={data.id + data.stage} disabled={busy || !!error}>
          {data.stage === "Draft" ? (
            <Editor plan={data} act={act} />
          ) : (
            <Results plan={data} act={act} />
          )}
        </fieldset>
      )}
      {notice && (
        <div className="notice" role="status">
          {notice} <button onClick={() => say("")}>Dismiss</button>
        </div>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Shortlist />
  </AppProvider>,
);
