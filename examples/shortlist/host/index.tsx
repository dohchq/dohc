import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import { compare, type Plan, type Draft, type Option, type Rating } from "./results";
import "./plan.css";

type Act = (op: string, values?: object) => Promise<boolean>;
type Edits = { base: Plan } & (
  | { draft: Draft }
  | { ratings: Array<Rating | null> }
  | { choice: string; message: string }
);
type Props = { plan: Plan; act: Act; edits?: Edits; setEdits: (value?: Edits) => void };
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

function Editor({ plan, act, edits, setEdits }: Props) {
  const draft = edits && "draft" in edits ? edits.draft : undefined;
  const { title, intro, options, followUp } =
    draft ?? (plan.options.length || plan.title ? plan : { ...plan, options: [empty(), empty()] });
  const included = options.filter((o) => o.included).length;
  function edit(values: Partial<Draft>) {
    setEdits({ base: plan, draft: { title, intro, options, followUp, ...values } });
  }
  function option(i: number, patch: Partial<Option>) {
    edit({ options: options.map((o, index) => (index === i ? { ...o, ...patch } : o)) });
  }
  function save(op: string) {
    return act(op, { title, intro, options, followUp });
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
              <button className="link" onClick={() => setEdits()}>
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
          <div className="actions">
            <button disabled={!draft} onClick={() => save("saveDraft")}>
              Save draft
            </button>
            <button className="primary" disabled={included < 2} onClick={() => save("openBallot")}>
              Open ballot
            </button>
          </div>
        </aside>
      </div>
    </>
  );
}

function Vote({ plan, act, edits, setEdits }: Props) {
  const options = plan.options.filter((o) => o.included);
  const [voting, show] = useState(false);
  if (!voting)
    return (
      <button className="link" onClick={() => show(true)}>
        {plan.myVote ? "Change my vote" : "Add my vote"}
      </button>
    );
  const ratings =
    edits && "ratings" in edits ? edits.ratings : (plan.myVote ?? options.map(() => null));
  return (
    <div className="vote">
      {options.map((o, i) => (
        <label key={o.title}>
          {o.title}
          <select
            aria-label={"Vote on " + o.title}
            value={ratings[i] ?? ""}
            onChange={(e) =>
              setEdits({
                base: plan,
                ratings: ratings.map((r, n) => (i === n ? (e.target.value as Rating) : r)),
              })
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
        <button
          onClick={() => {
            setEdits();
            show(false);
          }}
        >
          Cancel
        </button>
        <button
          className="primary"
          disabled={!ratings.every(Boolean)}
          onClick={async () => {
            if (await act("myVote", { ratings })) show(false);
          }}
        >
          Save my vote
        </button>
      </div>
    </div>
  );
}

function Results(props: Props) {
  const { plan, act, edits, setEdits } = props;
  const { choice, message } = edits && "choice" in edits ? edits : { choice: "", message: "" };
  function decide(choice: string, message: string) {
    setEdits(choice || message ? { base: plan, choice, message } : undefined);
  }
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
              <Vote {...props} />
              <div className="dashed">
                <p>Close to stop changes and choose from the remaining ideas.</p>
                <button className="primary" disabled={!!edits} onClick={() => act("closeBallot")}>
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
                    <select value={choice} onChange={(e) => decide(e.target.value, message)}>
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
                      onChange={(e) => decide(choice, line(e.target.value))}
                    />
                  </label>
                  <button
                    className="primary"
                    disabled={!choice}
                    onClick={() => act("choose", { choice, message })}
                  >
                    Show decision to guests
                  </button>
                  {edits && (
                    <button className="link" onClick={() => setEdits()}>
                      Discard edits
                    </button>
                  )}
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
                  <button disabled={!!edits} onClick={() => act("newDraft", { copy: true })}>
                    Revise ideas
                  </button>
                  <button disabled={!!edits} onClick={() => act("newDraft", { copy: false })}>
                    Start blank
                  </button>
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

function conflict(edits: Edits, latest: Plan) {
  const { base } = edits;
  if (base.id !== latest.id) return "A new round has started.";
  if (base.stage !== latest.stage) {
    return {
      Draft: "A new draft has started.",
      Open: "Voting has opened.",
      Closed: "Voting has closed.",
      Decided: "A decision was shared.",
    }[latest.stage];
  }
  if ("draft" in edits && base.version !== latest.version) return "The draft changed elsewhere.";
  // Replies can arrive while the host rates the locked options.
  if ("ratings" in edits && JSON.stringify(base.myVote) !== JSON.stringify(latest.myVote))
    return "Your vote changed elsewhere.";
}

function summary(edits: Edits) {
  if ("draft" in edits) {
    const { title, intro, options, followUp } = edits.draft;
    return [
      title,
      intro,
      ...options.map(
        (o) => (o.included ? "✓ " : "Private · ") + o.title + (o.detail ? "\n" + o.detail : ""),
      ),
      followUp && "Private follow-up\n" + followUp,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if ("ratings" in edits) {
    const labels = { love: "Love it", yes: "Works", no: "Can’t" };
    return edits.base.options
      .filter((o) => o.included)
      .map((o, i) => {
        const rating = edits.ratings[i];
        return o.title + " · " + (rating ? labels[rating] : "Unrated");
      })
      .join("\n");
  }
  return [edits.choice, edits.message].filter(Boolean).join("\n\n");
}

function Recovery({
  edits,
  reason,
  discard,
}: {
  edits: Edits;
  reason: string;
  discard: () => void;
}) {
  const text = useRef<HTMLTextAreaElement>(null);
  return (
    <section className="recovery">
      <div className="heading">
        <div>
          <span className="tag">Unsaved edits</span>
          <h1>{edits.base.title || "Untitled plan"}</h1>
        </div>
        <Hills />
      </div>
      <div role="status">
        <h2>{reason}</h2>
        <p>Copy anything you want to keep. Discard these edits to see the latest plan.</p>
      </div>
      <textarea aria-label="Unsaved edits" ref={text} readOnly value={summary(edits)} />
      <div className="actions">
        <button onClick={() => text.current?.select()}>Select all</button>
        <button onClick={discard}>Discard edits</button>
      </div>
    </section>
  );
}

function Shortlist() {
  const app = useApp();
  const { data, loading, error, reload } = useDatasetQuery<Plan>("plan");
  const [busy, setBusy] = useState(false);
  const [notice, say] = useState("");
  const [edits, setEdits] = useState<Edits>();
  const stale = edits && data && conflict(edits, data);
  const act: Act = async (op, values = {}) => {
    if (!data || busy || loading || stale || error) return false;
    setBusy(true);
    say("");
    try {
      await app.invoke(op, { id: data.id, version: data.version, ...values }, mutationKey(op));
      setEdits(undefined);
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
  const View = data?.stage === "Draft" ? Editor : Results;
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
      {edits && stale && !busy ? (
        <Recovery
          edits={edits}
          reason={stale}
          discard={() => {
            setEdits(undefined);
            say("");
          }}
        />
      ) : (
        data && (
          <fieldset key={data.id + data.stage} disabled={busy || loading || !!error}>
            <View plan={data} act={act} edits={edits} setEdits={setEdits} />
          </fieldset>
        )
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
