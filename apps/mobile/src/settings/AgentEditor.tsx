import { accountWords } from "@dohc/interface-words/account";
import { documentWords } from "@dohc/interface-words/documents";
import { PERSONAL_AGENT_JOINED_NOTE } from "@dohc/security-contract/workspace-members";
import { AGENT_HUES, type AgentHue } from "@dohc/workspace-contracts/agent-hues";
import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { choose } from "../confirm";
import { haptics } from "../haptics";
import { SheetModal } from "../home/FileNameSheet";
import { Check } from "../icons";
import { ActionPill } from "../notices/ActionPill";
import type { AgentChange, PersonalAgent, PersonalRoster, RosterWorkspace } from "../server/api";
import { ServerError, shownProblem } from "../server/client";
import { useTheme, type Theme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useProblemText } from "../workspace/useView";
import {
  agentForm,
  JOINED_LEVELS,
  OWNED_LEVELS,
  startDraft,
  withLevel,
  type Reach,
} from "./agentChanges";
import { SettingsGroup, SettingsLinkRow, SettingsRow } from "./SettingsChrome";
import { SpringPressable } from "../SpringPressable";

// Rename, recolor, and change what one personal agent reaches, in a sheet over the agents list, as the desktop's
// agent page does. One Save sends each change in turn and applies each answer, so a failure leaves the rest unsent.

const hueLabel = (hue: AgentHue) => hue[0]!.toUpperCase() + hue.slice(1);
const hueInk = (theme: Theme, hue: AgentHue) => (hue === "olive" ? theme.agent : theme.hues[hue]);

export function AgentEditor(props: {
  /** Mount one editor per agent (`key`): it starts from the agent as the server last answered. */
  readonly agent: PersonalAgent;
  readonly roster: PersonalRoster;
  readonly server: string;
  /** Saves one change and applies the server's answer to the roster. */
  readonly apply: (agentId: string, change: AgentChange) => Promise<void>;
  /** Reads the roster again, after the server said it moved on. */
  readonly reload: () => void;
  readonly onRemove?: () => void;
  readonly onClose: () => void;
}) {
  const { agent, roster } = props;
  const theme = useTheme();
  const problemText = useProblemText();
  const [draft, setDraft] = useState(() => startDraft(agent, roster));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const form = agentForm(agent, roster, draft);
  const shownName = (workspace: RosterWorkspace) => workspace.name ?? accountWords.unnamedWorkspace;
  // A signed-out agent reaches nothing until it signs in again, so its sheet has no reach, as on the desktop.
  const reaches = agent.status === "active";

  const setLevel = (workspace: RosterWorkspace, level: Reach) => {
    setDraft((current) => withLevel(current, roster, workspace.workspaceId, level));
    setFailure(null);
  };

  const pickLevel = (workspace: RosterWorkspace) => {
    const options = workspace.role === "owner" ? OWNED_LEVELS : JOINED_LEVELS;
    void choose({
      title: accountWords.agentLevelIn(agent.name, shownName(workspace)),
      options: options.map((level) => ({ label: accountWords.agentReachLevels[level] })),
    }).then((index) => {
      if (index !== null && mounted.current) setLevel(workspace, options[index]!);
    });
  };

  const refuse = (text: string) => {
    setFailure(text);
    haptics.refused();
  };

  const save = async () => {
    if (saving) return;
    const plan = form.save();
    if ("problem" in plan) {
      // Reach chosen from an older roster drops; the name and color stay.
      if (draft.revision !== roster.revision)
        setDraft({ ...draft, revision: roster.revision, choices: new Map() });
      return refuse(plan.problem);
    }
    const changes = plan.changes;
    if (changes.length === 0) return props.onClose();
    setSaving(true);
    setFailure(null);
    for (const change of changes) {
      try {
        await props.apply(agent.agentId, change);
      } catch (error) {
        if (!mounted.current) return;
        setSaving(false);
        const problem = shownProblem(error);
        if (problem === null) return;
        if (
          error instanceof ServerError &&
          (error.code === "conflict" || error.problem === "not-found")
        ) {
          props.reload();
          if (error.code === "conflict") {
            setDraft((current) => ({ ...current, choices: new Map() }));
            return refuse(accountWords.agentReachChanged(agent.name));
          }
        }
        return refuse(problemText(problem));
      }
    }
    if (!mounted.current) return;
    setSaving(false);
    props.onClose();
  };

  const reachRow = (workspace: RosterWorkspace) => {
    const level = form.chosen(workspace);
    return (
      <SettingsLinkRow
        key={workspace.workspaceId}
        title={shownName(workspace)}
        value={accountWords.agentReachLevels[level]}
        disabled={saving}
        onPress={() => pickLevel(workspace)}
      />
    );
  };

  return (
    <SheetModal
      open
      title={agent.name}
      dirty={form.dirty}
      saving={saving}
      savingLabel={documentWords.saving}
      actionLabel={documentWords.save}
      avoidKeyboard
      onClose={props.onClose}
      onAction={() => void save()}
    >
      {/* Above the scroll, so a failure shows wherever the person scrolled to. */}
      {failure ? (
        <Text
          style={[styles.note, styles.failure, { color: theme.danger, backgroundColor: theme.bg }]}
          accessibilityRole="alert"
        >
          {failure}
        </Text>
      ) : null}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.body}
        style={{ backgroundColor: theme.bg }}
      >
        <SettingsGroup title={accountWords.agentName}>
          <TextInput
            value={draft.name}
            onChangeText={(name) => {
              setDraft({ ...draft, name });
              setFailure(null);
            }}
            editable={!saving}
            autoCorrect={false}
            returnKeyType="done"
            accessibilityLabel={accountWords.agentName}
            style={[styles.input, { color: theme.ink }]}
          />
        </SettingsGroup>
        <SettingsGroup title={accountWords.agentColor}>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={accountWords.agentColorLabel(agent.name)}
            style={styles.swatches}
          >
            {AGENT_HUES.map((hue) => {
              const picked = draft.hue === hue;
              return (
                <SpringPressable
                  key={hue}
                  accessibilityRole="radio"
                  accessibilityLabel={hueLabel(hue)}
                  accessibilityState={{ checked: picked, disabled: saving }}
                  disabled={saving}
                  onPress={() => {
                    haptics.tick();
                    setDraft({ ...draft, hue });
                    setFailure(null);
                  }}
                  android_ripple={ripple(theme, true)}
                  style={({ pressed }) => [styles.swatchTarget, pressOpacity(pressed)]}
                >
                  <View style={[styles.swatch, { backgroundColor: hueInk(theme, hue) }]}>
                    {picked ? <Check size={16} color={theme.bg} strokeWidth={3} /> : null}
                  </View>
                </SpringPressable>
              );
            })}
          </View>
        </SettingsGroup>
        {reaches ? (
          <>
            {form.listedCount === 0 ? (
              <Text style={[styles.note, { color: theme.muted }]}>
                {accountWords.agentNoReachable(props.server, agent.name)}
              </Text>
            ) : null}
            {form.owned.length > 0 ? (
              <SettingsGroup
                title={accountWords.yourWorkspaces}
                footer={accountWords.agentReachMeanings}
              >
                {form.owned.map(reachRow)}
              </SettingsGroup>
            ) : null}
            {form.joined.length > 0 ? (
              <SettingsGroup
                title={accountWords.agentJoinedReach}
                footer={
                  form.owned.length > 0
                    ? PERSONAL_AGENT_JOINED_NOTE
                    : `${accountWords.agentReachMeanings} ${PERSONAL_AGENT_JOINED_NOTE}`
                }
              >
                {form.joined.map(reachRow)}
              </SettingsGroup>
            ) : null}
            {form.ended.length > 0 ? (
              <SettingsGroup title={accountWords.agentMembershipEnded}>
                {form.ended.map((workspace) => (
                  <SettingsRow
                    key={workspace.workspaceId}
                    title={shownName(workspace)}
                    detail={accountWords.agentEndedReach}
                    trailing={
                      <ActionPill
                        label={accountWords.removeAgent}
                        disabled={saving}
                        accessibilityLabel={accountWords.removeFromReach(
                          shownName(workspace),
                          agent.name,
                        )}
                        onPress={() => setLevel(workspace, "none")}
                      />
                    }
                  />
                ))}
              </SettingsGroup>
            ) : null}
            <Text style={[styles.note, { color: theme.muted }]}>
              {accountWords.agentOutsideDohc(agent.name)}
            </Text>
          </>
        ) : null}
        {props.onRemove ? (
          <SettingsGroup>
            <SettingsRow
              title={accountWords.removeAgent}
              trailing={
                <ActionPill
                  label={accountWords.removeAgent}
                  destructive
                  disabled={saving}
                  accessibilityLabel={`${accountWords.removeAgent}: ${agent.name}`}
                  onPress={props.onRemove}
                />
              }
            />
          </SettingsGroup>
        ) : null}
      </ScrollView>
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  body: { padding: 16, gap: 24 },
  input: { fontSize: 17, minHeight: TOUCH, paddingHorizontal: 16, paddingVertical: 11 },
  swatches: { flexDirection: "row", flexWrap: "wrap", gap: 4, padding: 8 },
  swatchTarget: {
    width: TOUCH,
    height: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: TOUCH / 2,
    overflow: "hidden",
  },
  swatch: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  note: { fontSize: 14, lineHeight: 20, paddingHorizontal: 16 },
  failure: { paddingHorizontal: 32, paddingTop: 12 },
});
