import { ArrowUpRight, Check, History } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { JOB_GUEST, jobGuestPaid, nextJobSeen, type JobSeen } from "./demoJobProgress";
import type { DemoState } from "./demoStore";

type Step = {
  label: string;
  hint: string;
  done: boolean;
  icon: ReactNode;
  target: string;
  open(): void;
  point?(): void;
};

const pixel = (name: string) => (
  <img
    className="job-pixel"
    src={`/${name}.png`}
    width="18"
    height="18"
    alt=""
    loading="lazy"
    decoding="async"
  />
);

/**
 * The visitor's first job in the Lisbon demo, above the window: mark Priya
 * paid in Trip planner, find the same tick in Guests, then see in History
 * that the change is theirs. Each step reads the saved workspace, so only the
 * visitor's own tick moves it on. Nothing here is reported anywhere.
 */
export function DemoJob(props: {
  state: DemoState;
  activeTab: string | null;
  historyOpen: boolean;
  planner: { tab: string; name: string };
  guests: { tab: string; name: string };
  savedOnlyInTab: boolean;
  disabled: boolean;
  onOpenTab(path: string): void;
  onOpenHistory(): void;
  onOpenChannel(name: string): void;
  onPointTab?(path: string): void;
  onPointHistory?(): void;
}) {
  const { planner, guests, activeTab, historyOpen } = props;
  const paid = jobGuestPaid(props.state);
  const [seen, setSeen] = useState<JobSeen | null>(null);
  useEffect(() => {
    setSeen((current) =>
      nextJobSeen(current, {
        paid: paid === true,
        activeTab,
        historyOpen,
        views: [planner.tab, guests.tab],
      }),
    );
  }, [paid, activeTab, historyOpen, planner.tab, guests.tab]);

  const other = seen?.tickedIn === guests.tab ? planner : guests;
  const steps: Step[] = [
    {
      label: paid === null ? "Open Guests" : "Open planner",
      hint:
        paid === null
          ? `This task needs the original ${JOB_GUEST} and no one else with that name. You can still explore ${guests.name}.`
          : `Open ${planner.name} and tick Paid next to ${JOB_GUEST}.`,
      done: paid === true,
      icon: pixel("folder"),
      target: paid === null ? guests.tab : planner.tab,
      open: () => props.onOpenTab(paid === null ? guests.tab : planner.tab),
      point: () => props.onPointTab?.(paid === null ? guests.tab : planner.tab),
    },
    {
      label: `Check ${other.name}`,
      hint: `Now open ${other.name}. It shows the same list, so her tick is there too.`,
      done: seen?.sawOtherView === true,
      icon: pixel(other === guests ? "data" : "folder"),
      target: other.tab,
      open: () => props.onOpenTab(other.tab),
      point: () => props.onPointTab?.(other.tab),
    },
    {
      label: "Find it in History",
      hint: "History says who changed what. Your tick is the one marked You.",
      done: seen?.sawHistory === true,
      icon: <History size={16} aria-hidden="true" />,
      target: "history",
      open: props.onOpenHistory,
      point: props.onPointHistory,
    },
  ];
  const current = steps.findIndex((step) => !step.done);
  const finished = current < 0;

  // Says each step as it completes, never on load.
  const [said, setSaid] = useState("");
  const doneBefore = useRef<boolean[] | null>(null);
  const doneNow = steps.map((step) => step.done);
  useEffect(() => {
    const before = doneBefore.current;
    doneBefore.current = doneNow;
    const index = before ? doneNow.findIndex((done, at) => done && !before[at]) : -1;
    if (index >= 0) setSaid(doneNow.every(Boolean) ? "Job done." : `${steps[index]!.label}: done.`);
  });

  return (
    <section className="job" aria-labelledby="job-title" data-finished={finished || undefined}>
      <div className="job-head">
        <span className="job-stamp" data-paid={paid === true || undefined} aria-hidden="true">
          <span>{JOB_GUEST}</span>
          <strong>{paid === true ? "Paid" : "Not paid"}</strong>
        </span>
        <div>
          <p className="job-eyebrow">{finished ? "Job done" : "Your first job"}</p>
          <h2 id="job-title">
            {finished
              ? "One tick changed both views"
              : paid === null
                ? "Your guest list has changed"
                : `${JOB_GUEST} just paid her share`}
          </h2>
          <p className="job-hint">
            {finished
              ? `${planner.name} runs on the ${guests.name} list. A friend or agent with access can keep working from your change.`
              : steps[current]!.hint}
          </p>
          <p className="job-note">
            The other travelers and their agents are pretend.{" "}
            {props.savedOnlyInTab
              ? "Your changes last until you close this tab."
              : "Your changes stay in this browser."}
          </p>
        </div>
      </div>

      {finished ? (
        <ul className="job-next" aria-label="Keep going">
          <li>
            <button
              type="button"
              disabled={props.disabled}
              onClick={() => props.onOpenChannel("bookings")}
            >
              {pixel("mailbox")}
              <strong>See the automation's post</strong>
            </button>
          </li>
          <li>
            <a href="/docs/app-backend#create-the-collection-first">
              {pixel("data")}
              <strong>Make your first form</strong>
            </a>
          </li>
          <li>
            <a href="/examples/fundraiser">
              <img className="job-pixel" src="/fundraiser.png" width="18" height="18" alt="" />
              <strong>Try Fundraiser</strong>
            </a>
          </li>
          <li>
            <a href="/docs/build-with-agents">
              <ArrowUpRight size={18} aria-hidden="true" />
              <strong>Work with your agent</strong>
            </a>
          </li>
        </ul>
      ) : (
        <ol className="job-steps">
          {steps.map((step, index) => (
            <li key={step.label}>
              <button
                type="button"
                disabled={props.disabled}
                aria-current={index === current ? "step" : undefined}
                data-done={step.done || undefined}
                data-demo-job-target={step.target}
                onPointerEnter={step.point}
                onFocus={step.point}
                onClick={step.open}
              >
                <span className="job-punch">
                  {step.done ? <Check size={14} strokeWidth={3} aria-hidden="true" /> : step.icon}
                </span>
                <span>
                  {step.done ? <span className="visually-hidden">Done: </span> : null}
                  {step.label}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}

      <span className="visually-hidden" role="status">
        {said}
      </span>
    </section>
  );
}
