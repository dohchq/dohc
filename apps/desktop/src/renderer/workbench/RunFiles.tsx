import { useMemo, useState } from "react";
import type { ChatMessageRecord, ChatRunRecord } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { Ref } from "../ui/Ref";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { soleAgentRunId } from "./EngineHistory";

// One recent page for the Room, only when it has ended runs. History may be
// catching up or incomplete. Missing rows say nothing about what a run did.
export function useRunFiles(
  workspaceId: string,
  channelId: string,
  messages: readonly ChatMessageRecord[],
  runs: Readonly<Record<string, ChatRunRecord>>,
  files: readonly { path: string }[] | undefined,
) {
  const replies = useMemo(() => {
    const last = new Map<string, string>();
    if (!files?.length) return last;
    for (const message of messages) {
      const run = runs[message.id];
      if (
        run?.endedAtMs !== undefined &&
        run.threadId === message.threadId &&
        message.authorKind === "agent" &&
        message.deletedAtMs === undefined
      ) {
        last.set(run.runId, message.id);
      }
    }
    return last;
  }, [files, messages, runs]);

  const { value } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, channelId, ...replies]),
    manual: replies.size === 0,
    load: async () => {
      const page = await bridge().listEngineMoments({ workspaceId, limit: 50 });
      if ("status" in page) return null;
      const paths = new Map<string, Set<string>>();
      for (const moment of page.moments) {
        if (moment.protected || moment.operation === "delete") continue;
        const runId = soleAgentRunId(moment);
        const reply = runId && replies.get(runId);
        if (!reply) continue;
        const saved = paths.get(reply) ?? new Set<string>();
        saved.add(moment.path);
        paths.set(reply, saved);
      }
      return paths;
    },
  });
  return useMemo(() => {
    if (!files || !value?.size) return;
    // A file may arrive in the listing after the reply, or leave it later.
    const available = new Set(files.map((file) => file.path));
    const byMessage = new Map<string, string[]>();
    for (const [reply, paths] of value) {
      const present = [...paths].filter((path) => available.has(path));
      if (present.length) byMessage.set(reply, present);
    }
    return byMessage;
  }, [files, value]);
}

const PREVIEW = 3;

export function RunFiles({ paths, open }: { paths: string[]; open: (path: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted [&>button]:min-h-7">
      <span className="mr-1">Saved changes</span>
      {(expanded ? paths : paths.slice(0, PREVIEW)).map((path) => (
        <Ref key={path} path={path} folder onOpen={() => open(path)} />
      ))}
      {paths.length > PREVIEW && (
        <button
          type="button"
          aria-expanded={expanded}
          className="rounded px-1 hover:bg-hover hover:text-ink"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `+${paths.length - PREVIEW} more`}
        </button>
      )}
    </div>
  );
}
