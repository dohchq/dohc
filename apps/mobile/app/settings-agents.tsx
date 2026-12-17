import { accountWords } from "@dohc/interface-words/account";
import { useState } from "react";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { AgentMark } from "../src/AgentMark";
import { confirm } from "../src/confirm";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import {
  changeAgent,
  listAgents,
  type AgentChange,
  type PersonalAgent,
  type PersonalRoster,
} from "../src/server/api";
import { AgentEditor } from "../src/settings/AgentEditor";
import { mergeRosterPreservingRemoved } from "../src/settings/agentChanges";
import { serverName } from "../src/server/origin";
import {
  SettingsGroup,
  SettingsLoaded,
  SettingsRow,
  settingsStyles,
} from "../src/settings/SettingsChrome";
import { useRowPending, useServerList } from "../src/settings/useServerList";
import { useTheme } from "../src/theme";
import { EmptyLine } from "../src/workspace/ListStates";

const AGENT_ACTIONS = {
  active: { label: accountWords.signOut, change: "sign-out", destructive: true },
  signed_out: { label: accountWords.removeAgent, change: "remove", destructive: true },
  removed: { label: accountWords.restoreAgent, change: "restore", destructive: false },
} as const;

const reachOf = (agent: PersonalAgent, roster: PersonalRoster) =>
  accountWords.agentReach(
    agent.reach.map(
      ({ workspaceId }) =>
        roster.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ??
        accountWords.unnamedWorkspace,
    ),
  );

function AgentsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const server = serverName(signIn.origin);
  const agents = useServerList(signIn, listAgents, mergeRosterPreservingRemoved);
  const { pending, act } = useRowPending(signIn);
  const [editing, setEditing] = useState<string | null>(null);

  // Applies the server's answer: the agent as it stored it, and the roster's revision after.
  const applyChanged = (agentId: string, changed: Awaited<ReturnType<typeof changeAgent>>) => {
    agents.update((roster) => ({
      ...roster,
      revision: changed.revision,
      agents: roster.agents.map((entry) => (entry.agentId === agentId ? changed.agent : entry)),
    }));
  };
  const apply = async (agentId: string, change: AgentChange) => {
    const changed = await changeAgent(signIn.client, agentId, change, (intermediate) =>
      applyChanged(agentId, intermediate),
    );
    applyChanged(agentId, changed);
  };

  const changeStatus = (
    agent: PersonalAgent,
    change: "sign-out" | "remove" | "restore",
    onConfirmed?: () => void,
  ) =>
    act(agent.agentId, async () => {
      if (
        change === "sign-out" &&
        (!(await confirm({
          title: accountWords.signOutAgentTitle(agent.name),
          message: accountWords.signOutAgentBody,
          confirm: accountWords.signOut,
          destructive: true,
        })) ||
          !signIn.isCurrent())
      )
        return;
      if (
        change === "remove" &&
        agent.status === "active" &&
        (!(await confirm({
          title: accountWords.removeActiveAgentTitle(agent.name),
          message: accountWords.removeActiveAgentBody,
          confirm: accountWords.removeAgent,
          destructive: true,
        })) ||
          !signIn.isCurrent())
      )
        return;
      onConfirmed?.();
      await apply(agent.agentId, { kind: change }).catch(agents.fail);
    });

  // The editor sits beside the list, not in it, so it outlives a list that reads again behind it.
  const roster = agents.load.status === "ready" ? agents.load.value : null;
  const edited = roster?.agents.find(
    (agent) => agent.agentId === editing && agent.status !== "removed",
  );

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[settingsStyles.page, { paddingBottom: 48 + insets.bottom }]}
    >
      <SettingsLoaded load={agents.load} server={server} onRetry={agents.reload}>
        {(roster) => (
          <SettingsGroup inset={64}>
            {roster.agents.length === 0 ? (
              <EmptyLine text={accountWords.noAgents} />
            ) : (
              roster.agents.map((agent) => {
                const status =
                  accountWords.agentStatus[
                    agent.status === "signed_out" ? "signedOut" : agent.status
                  ];
                const action = AGENT_ACTIONS[agent.status];
                return (
                  <SettingsRow
                    key={agent.agentId}
                    lead={
                      <AgentMark hue={agent.hue === "olive" ? undefined : agent.hue} size={36} />
                    }
                    title={agent.name}
                    detail={status}
                    secondDetail={reachOf(agent, roster)}
                    // A removed agent takes no change but Restore.
                    onPress={
                      agent.status === "removed" ? undefined : () => setEditing(agent.agentId)
                    }
                    trailing={
                      <ActionPill
                        label={action.label}
                        destructive={action.destructive}
                        busy={pending.has(agent.agentId)}
                        accessibilityLabel={`${action.label}: ${agent.name}`}
                        onPress={() => void changeStatus(agent, action.change)}
                      />
                    }
                  />
                );
              })
            )}
          </SettingsGroup>
        )}
      </SettingsLoaded>
      {roster && edited ? (
        <AgentEditor
          key={edited.agentId}
          agent={edited}
          roster={roster}
          server={server}
          apply={apply}
          reload={agents.reload}
          onRemove={() => {
            const targetId = edited.agentId;
            void changeStatus(edited, "remove", () =>
              setEditing((current) => (current === targetId ? null : current)),
            );
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </ScrollView>
  );
}

export default signedInOnly(AgentsScreen);
