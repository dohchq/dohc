import { useEffect, useEffectEvent, useRef } from "react";
import { APP_WAITS_KIND } from "../../ipc/bridgeConstants";
import type { MarkNoticesPayload } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { useShellError } from "./useShellError";

/** One notice for each app here that waits for a person, until main says that it waits no more. */
export function useAppWaitNotices(input: {
  workspaceId: string;
  /** Where a person allows what the app asks for, and what opens it there. */
  place: "App access" | "Your apps";
  open: (appRoot: string) => void;
  report: ReturnType<typeof useShellError>["reportShellFailure"];
  clear: ReturnType<typeof useShellError>["clearIdentity"];
}) {
  const { workspaceId, place, report, clear } = input;
  const open = useRef(input.open);
  open.current = input.open;
  const { value: rows, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: APP_WAITS_KIND,
    load: async () =>
      (await bridge().listNotices({})).notices.filter(
        (row) => row.kind === APP_WAITS_KIND && row.workspaceId === workspaceId,
      ),
  });
  useEffect(() => bridge().onNoticesChanged(() => void retry()), [retry]);
  const shown = useRef(new Map<string, string>());
  useEffect(() => {
    const waits = new Map(rows?.map((row) => [`${APP_WAITS_KIND}:${row.target?.path}`, row]));
    for (const identity of shown.current.keys()) {
      if (waits.has(identity)) continue;
      shown.current.delete(identity);
      clear(identity);
    }
    for (const [identity, { noticeId, title, body, target, readAtMs }] of waits) {
      if (shown.current.get(identity) === noticeId) continue;
      shown.current.set(identity, noticeId);
      const retryRow = () => void (shown.current.delete(identity) && retry());
      const mark = (mark: MarkNoticesPayload["mark"]) =>
        bridge().markNotices({ account: null, mark, notices: [{ store: "local", noticeId }] });
      report({
        tone: "warning",
        title,
        message: body,
        identity,
        // Its toast shows once, also across a restart.
        quiet: readAtMs !== null,
        action: { label: place, reads: true, run: () => open.current(target?.path ?? "") },
        onDismiss: () => void mark("dismissed").catch(retryRow),
      });
      if (readAtMs === null) void mark("read").catch(() => undefined);
    }
  }, [rows, retry, place, report, clear]);
  const forget = useEffectEvent(() => {
    shown.current.forEach((_id, identity) => clear(identity));
    shown.current.clear();
  });
  useEffect(() => forget, []);
}
