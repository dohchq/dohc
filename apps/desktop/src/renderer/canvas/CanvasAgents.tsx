import { useCallback, useContext, useState } from "react";
import { bridge } from "../bridge";
import type { ErrorDetailField } from "../shell/copyDetails";
import { ShellNoticeClear } from "../shell/useShellError";
import { AgentsMcpSettings } from "../settings/AgentsMcpSettings";
import type { CanvasContext } from "./types";

export function CanvasAgents({
  ctx,
  name,
  onBackToRoom,
  openAgent,
}: {
  ctx: CanvasContext;
  name: string;
  // Set when the Room asked to add an agent; called with whether one was added.
  onBackToRoom: ((added: boolean) => void) | undefined;
  openAgent?: { agentId: string } | undefined;
}) {
  const [addRequest] = useState(() => onBackToRoom && { add: true as const, onBackToRoom });
  const request = addRequest ?? openAgent;
  const { workspaceId, settings, report, notice } = ctx;
  // A passing check takes back the notice of its earlier failure.
  const clearNotice = useContext(ShellNoticeClear);
  // A failed check names its cause and log in the details; they say why.
  const onError = useCallback(
    (
      message: string,
      cause?: unknown,
      retry?: () => Promise<void>,
      details?: ReadonlyArray<ErrorDetailField>,
      identity?: string,
    ) => {
      report(message, cause, retry, identity, details);
    },
    [report],
  );
  const openFile = () => {
    void bridge()
      .openUserSettingsFile()
      .catch((error) => report("Could not open the settings file.", error, openFile));
  };
  if (!settings) return <p role="status">Loading agent settings…</p>;
  return (
    <AgentsMcpSettings
      key={workspaceId}
      workspaceId={workspaceId}
      workspaceName={name}
      {...(request && { openAgent: request })}
      settings={settings.settings}
      agentProblems={settings.agentProblems}
      sessionRecorderOn={undefined}
      onSave={async (next) => {
        try {
          return await bridge().setUserSettings({ settings: next, base: settings.settings });
        } catch (error) {
          report("Could not save agent settings.", error);
          return null;
        }
      }}
      onOrder={async (order, failure) => {
        try {
          await bridge().orderAgents({ order: [...order] });
          return true;
        } catch (error) {
          report(failure ?? "Could not reorder agents.", error);
          return false;
        }
      }}
      onError={onError}
      {...(clearNotice && { onClearError: clearNotice })}
      onNotice={notice}
      onOpenSettingsFile={openFile}
    />
  );
}
