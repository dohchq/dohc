import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import {
  CloudOff,
  Eye,
  EyeOff,
  FileX,
  LogIn,
  MessageSquare,
  Pencil,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SYNC_UNCONFIRMED_ACCOUNT } from "../cloudSyncWords";
import { formatChatTime, formatShortTime } from "../time";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { StateMark } from "../ui/StateMark";
import { serverName, type AccessReason } from "./accessReason";

// The shell's error hook. A section read that fails is one Notices row per
// section and file, with Try again. A read that succeeds clears it, and so
// does the surface leaving screen. An unchanged failure keeps an existing
// row's toast state; a changed message, or a missing row, toasts again.
export type AboutNotices = {
  report(failure: { identity: string; message: string; cause?: unknown; retry: () => void }): void;
  clear(identity: string): void;
};

export type AccessSetup = {
  reason: AccessReason;
  server?: string | null;
  openSyncSettings: () => void;
  connect: () => void;
};

// A row in an access or sharing section, inset from the panel's edges.
export const ABOUT_ROW =
  "flex w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-muted transition-colors";

// One line inside a section that is not a row: what an answer means, with
// the one action that can change it.
function AccessNote(props: {
  testId: string;
  icon?: LucideIcon;
  children: ReactNode;
  action?: { label: string; run: () => void };
  reason?: string;
  introduction?: ReactNode;
}) {
  const Icon = props.icon;
  if (props.introduction && props.action) {
    return (
      <div
        data-testid={props.testId}
        data-reason={props.reason}
        className="mx-auto flex max-w-60 flex-col items-center gap-3 px-2 pt-[clamp(1rem,7vh,4rem)] text-center"
      >
        {props.introduction}
        <p className="m-0 text-pretty text-[13px] leading-5 text-muted wrap-anywhere">
          {props.children}
        </p>
        <PrimaryButton className="mt-2 w-full max-w-48" onClick={props.action.run}>
          {props.action.label}
        </PrimaryButton>
      </div>
    );
  }
  return (
    <div
      data-testid={props.testId}
      data-reason={props.reason}
      className="flex flex-col items-start gap-2 px-2 py-1"
    >
      <p className="m-0 flex items-start gap-1.5 text-[12px] leading-4 text-muted">
        {Icon ? <Icon size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" /> : null}
        <span>{props.children}</span>
      </p>
      {props.action ? (
        <SecondaryButton size="compact" onClick={props.action.run}>
          {props.action.label}
        </SecondaryButton>
      ) : null}
    </div>
  );
}

// Main checked less than a minute ago and checks again when the minute ends.
// Until then a fresh answer is the earlier check's: May be out of date.
export const awaitingCheck = (answer: AccessAnswer): AccessAnswer =>
  answer.freshness === "fresh" ? { ...answer, freshness: "stale" } : answer;

// A later page keeps an earlier page's stale mark, since its rows are older.
export const appendAccessPage = (after: AccessAnswer, answer: AccessAnswer): AccessAnswer => ({
  ...(after.freshness === "stale" ? awaitingCheck(answer) : answer),
  rows: [...after.rows, ...answer.rows],
});

// The answer for one workspace and object. A key that is not the current one
// is still loading, so the first render after a switch shows nothing stale.
type Keyed<View> = { key: string; view: View };
const LOADING = { status: "loading" } as const;

// A read for the current workspace and object. Its answer lands only while it
// is the newest read still on screen. A failure files one Notices row, and
// the row clears when the key changes or unmounts.
export function useSectionRead<View>(
  key: string,
  identity: string,
  notices: AboutNotices,
  initialView?: View,
) {
  const [state, setState] = useState<Keyed<View | typeof LOADING>>(() =>
    initialView !== undefined ? { key, view: initialView } : { key: "", view: LOADING },
  );
  const token = useRef(0);
  const currentKey = useRef(key);
  currentKey.current = key;
  const begin = useCallback(() => {
    if (currentKey.current !== key) {
      return {
        current: () => false,
        settle() {},
        fail() {},
        fill() {},
      };
    }
    const request = ++token.current;
    const current = () => request === token.current && currentKey.current === key;
    return {
      current,
      settle(view: View) {
        if (!current()) return;
        notices.clear(identity);
        setState({ key, view });
      },
      fail(view: View, message: string, cause: unknown, retry: () => void) {
        if (!current()) return;
        setState({ key, view });
        notices.report({ identity, message, cause, retry });
      },
      // A read a newer one replaced still fills a section that shows
      // nothing yet, so files that keep changing never keep it loading.
      fill(view: View) {
        if (currentKey.current !== key) return;
        setState((shown) => (shown.key === key && shown.view !== LOADING ? shown : { key, view }));
      },
    };
  }, [identity, key, notices]);
  const cancel = useCallback(() => {
    token.current += 1;
  }, []);
  // A new read key, even for the same path, ends the last one's row.
  useEffect(
    () => () => {
      token.current += 1;
      notices.clear(identity);
    },
    [identity, key, notices],
  );
  return { view: state.key === key ? state.view : LOADING, begin, cancel };
}

export type AccessView =
  | typeof LOADING
  | { status: "ready"; answer: AccessAnswer }
  | { status: "failed" };

type AccessRow = AccessAnswer["rows"][number];
type ShareLevel = NonNullable<Extract<AccessRow, { kind: "share" }>["access"]>;

// The level a share grants, in the words the share lists use.
export const LEVELS: Record<ShareLevel, { icon: LucideIcon; label: string }> = {
  view: { icon: Eye, label: "View" },
  "read-only": { icon: Eye, label: "View" },
  comment: { icon: MessageSquare, label: "Comment" },
  edit: { icon: Pencil, label: "Edit" },
  "read-write": { icon: Pencil, label: "Edit" },
};

type AccessNoun = "file" | "chat";

// The freshness of an answer, when main checked it, and for a list, what it covers.
export function AccessChecked(props: { testId: string; answer: AccessAnswer; scope?: string }) {
  const { answer } = props;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2 pb-1">
      <StateMark
        testId={props.testId}
        state={answer.freshness}
        shown={`access-${answer.freshness}`}
        className="shrink-0"
      />
      {answer.checkedAtMs !== null ? (
        <time
          dateTime={formatChatTime(answer.checkedAtMs).iso}
          title={formatChatTime(answer.checkedAtMs).label}
          className="shrink-0 text-[12px] tabular-nums text-subtle"
        >
          {/* Beside "Checked" the time reads on its own. Beside any other state it says what it is. */}
          {answer.freshness === "fresh" ? "" : "Last checked "}
          {formatShortTime(answer.checkedAtMs)}
        </time>
      ) : null}
      {props.scope ? (
        <span
          data-testid={`${props.testId}-scope`}
          className="whitespace-nowrap text-[12px] text-subtle"
        >
          {props.scope}
        </span>
      ) : null}
    </div>
  );
}

export const SIGNED_OUT_ACCESS = "Connect your server to check who has access.";
const MISSING: Record<AccessNoun, string> = {
  file: "This file is no longer available at this path.",
  chat: "This chat is no longer in this workspace.",
};

// Why an answer covers nothing, in the words and the one action that can
// change it. Only a cause dohc cannot name offers Try again. `testId` names
// the surface; `unexplained` is what an answer dohc cannot explain means
// there, and `signedOut` what connecting would show there.
export function AccessUnknown(props: {
  testId: string;
  unexplained: string;
  signedOut: string;
  answer: AccessAnswer;
  setup: AccessSetup;
  onRetry: () => void;
  noun?: AccessNoun;
  introduction?: ReactNode;
}) {
  const { answer, setup, testId } = props;
  if (answer.visibility === "hidden") {
    return (
      <AccessNote testId={`${testId}-unknown`} reason="hidden" icon={EyeOff}>
        Shares do not include this {props.noun ?? "file"}.
      </AccessNote>
    );
  }
  if (answer.visibility === "missing") {
    return (
      <AccessNote testId={`${testId}-unknown`} reason="missing" icon={FileX}>
        {MISSING[props.noun ?? "file"]}
      </AccessNote>
    );
  }
  switch (setup.reason) {
    case "checking":
      return <PendingState className="px-2 py-1" />;
    case "not-synced":
      return (
        <AccessNote
          testId={`${testId}-unknown`}
          reason="not-synced"
          introduction={props.introduction}
          icon={CloudOff}
          action={{ label: "Sync and sharing", run: setup.openSyncSettings }}
        >
          Sharing needs sync, and this workspace is not synced.
        </AccessNote>
      );
    case "signed-out":
      return (
        <AccessNote
          testId={`${testId}-unknown`}
          reason="signed-out"
          introduction={props.introduction}
          icon={LogIn}
          action={{ label: "Connect server", run: setup.connect }}
        >
          {setup.server ? (
            <>
              Connect to <span className="font-medium">{serverName(setup.server)}</span> to check
              who has access.
            </>
          ) : (
            props.signedOut
          )}
        </AccessNote>
      );
    // Settings' Sync and sharing says the same, and holds what resumes it.
    case "other-account":
      return (
        <AccessNote
          testId={`${testId}-unknown`}
          reason="other-account"
          icon={CloudOff}
          action={{ label: "Sync and sharing", run: setup.openSyncSettings }}
        >
          {SYNC_UNCONFIRMED_ACCOUNT} Resume sync to check who has access.
        </AccessNote>
      );
    case "unexplained":
      return (
        <>
          <div className="px-2 pb-1">
            <StateMark
              testId={`${testId}-freshness`}
              state={answer.freshness}
              shown="access-unknown"
              title={props.unexplained}
            />
          </div>
          <AccessNote
            testId={`${testId}-unknown`}
            reason="unexplained"
            action={{ label: "Try again", run: props.onRetry }}
          >
            {props.unexplained}
          </AccessNote>
        </>
      );
  }
}
