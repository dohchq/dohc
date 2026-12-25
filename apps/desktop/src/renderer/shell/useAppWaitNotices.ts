import { useEffect, useEffectEvent, useRef } from "react";
import { APP_WAITS_KIND } from "../../ipc/bridgeConstants";
import type { MarkNoticesPayload, NoticeRow } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type { useShellError } from "./useShellError";

export const waitsIn = (workspaceId: string) => (notice: NoticeRow) =>
  notice.kind === APP_WAITS_KIND && notice.workspaceId === workspaceId;

/** One notice for each app here that waits for a person, until main says that it waits no more. */
export function useAppWaitNotices(input: {
  workspaceId: string;
  /** The window's list, from useSentNotices. */
  notices: readonly NoticeRow[] | undefined;
  /** Where a person allows what the app asks for, and what opens it there. A shared app has its own place. */
  place: "App access" | "Your apps";
  open: (appRoot: string, sharedApp: NoticeRow["sharedApp"]) => void;
  report: ReturnType<typeof useShellError>["reportShellFailure"];
  clear: ReturnType<typeof useShellError>["clearIdentity"];
}) {
  const { workspaceId, notices, place, report, clear } = input;
  const open = useEffectEvent(input.open);
  const shown = useRef(new Map<string, string>());
  useEffect(() => {
    const here = notices?.filter(waitsIn(workspaceId));
    const waits = new Map(
      here?.map((row) => [`${APP_WAITS_KIND}:${row.target?.path}:${row.target?.share}`, row]),
    );
    for (const identity of shown.current.keys()) {
      if (waits.has(identity)) continue;
      shown.current.delete(identity);
      clear(identity);
    }
    for (const [identity, { noticeId, title, body, target, sharedApp, readAtMs }] of waits) {
      if (shown.current.get(identity) === noticeId) continue;
      shown.current.set(identity, noticeId);
      const label = !sharedApp ? place : sharedApp.canvas ? "Manage apps" : "Publish app";
      const mark = (mark: MarkNoticesPayload["mark"]) =>
        bridge().markNotices({ account: null, mark, notices: [{ store: "local", noticeId }] });
      const tell = (quiet: boolean) =>
        report({
          tone: "warning",
          change: true,
          title,
          message: body,
          identity,
          quiet,
          action: { label, reads: true, run: () => open(target?.path ?? "", sharedApp) },
          // A later answer may be about a row that was settled, replaced or left behind.
          onDismiss: () =>
            void mark("dismissed").catch(() => {
              if (shown.current.get(identity) === noticeId) tell(true);
            }),
        });
      // Its toast shows once, also across a restart.
      tell(readAtMs !== null);
      if (readAtMs === null) void mark("read").catch(() => undefined);
    }
  }, [workspaceId, notices, place, report, clear]);
  const forget = useEffectEvent(() => {
    shown.current.forEach((_id, identity) => clear(identity));
    shown.current.clear();
  });
  useEffect(() => forget, []);
}
