import { useCallback, useState } from "react";
import { bridge } from "../bridge";
import { AgentsMcpSettings } from "../settings/AgentsMcpSettings";
import { useWorkspaceTrust } from "../useWorkspaceTrust";
import { TRUST_READ_FAILED_MESSAGE } from "../RestrictedMode";
import type { CanvasContext } from "./types";

export function CanvasAgents({
  ctx,
  name,
  onCancelAdd,
}: {
  ctx: CanvasContext;
  name: string;
  onCancelAdd: (() => void) | undefined;
}) {
  const [request] = useState(
    () => onCancelAdd && { add: true as const, onCancelFromRoom: onCancelAdd },
  );
  const { workspaceId, settings, report, notice } = ctx;
  const trust = useWorkspaceTrust(workspaceId, true, (cause, retry) =>
    report(TRUST_READ_FAILED_MESSAGE, cause, retry),
  );
  const onError = useCallback(
    (message: string, cause?: unknown, retry?: () => Promise<void>) => {
      report(message, cause, retry);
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
      trust={{
        trusted: trust.trusted,
        asking: trust.asking,
        onTrust: () =>
          void trust
            .requestTrust()
            .catch((error) => report("Could not open workspace trust settings.", error)),
      }}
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
      onNotice={notice}
      onOpenSettingsFile={openFile}
    />
  );
}
