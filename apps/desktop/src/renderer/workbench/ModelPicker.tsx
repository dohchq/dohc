import { Check, ChevronDown } from "lucide-react";
import { useCallback, useRef, useState, useId } from "react";
import { AGENT_MODEL_PRESETS, AgentModelId, ownModel } from "../../agents/agentModels";
import { launchProfile, profileTool, type ProfileTool } from "../../agents/agentToolCatalog";
import type { Agent } from "../../settings/userSettings";
import { Menu, MENU_DETAIL, MENU_SEPARATOR, MENU_TITLE, type MenuEntry } from "../ui/Menu";

const RECENT_KEPT = 4;

// Picks stay in this browser profile: a convenience for the person here, never
// the chat's. Storage that throws or comes back empty means the agent's own model.
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}
const validModel = (value: string | null) =>
  value !== null && AgentModelId.safeParse(value).success ? value : null;
const pickKey = (workspaceId: string, agentId: string, tool: ProfileTool) =>
  `dohc:agent-model:${workspaceId}:${agentId}:${tool}`;
const recentKey = (tool: ProfileTool) => `dohc:agent-model-recent:${tool}`;
function readRecent(tool: ProfileTool): string[] {
  try {
    const value: unknown = JSON.parse(readStored(recentKey(tool)) ?? "[]");
    return Array.isArray(value)
      ? value.filter((each): each is string => validModel(each) !== null).slice(0, RECENT_KEPT)
      : [];
  } catch {
    return [];
  }
}

/** The tool an agent dohc starts runs with, or null for a person's own command and a thread agent. */
export function agentModelTool(agent: Agent | undefined): ProfileTool | null {
  const profile = agent?.launch ? launchProfile(agent.launch) : undefined;
  return profile?.tool ?? null;
}

/**
 * The model picked for the person's next messages to this agent in this
 * workspace, or null for the agent's own. Kept per tool, so an agent moved
 * to another tool starts at its own model.
 */
export function usePickedModel(
  workspaceId: string,
  agentId: string | undefined,
  tool: ProfileTool | null,
  roomId?: string,
): [string | null, (model: string | null) => void] {
  const key =
    agentId && tool
      ? pickKey(roomId ? JSON.stringify([workspaceId, roomId]) : workspaceId, agentId, tool)
      : null;
  const [picked, setPicked] = useState(() => ({
    key,
    model: key ? validModel(readStored(key)) : null,
  }));
  if (picked.key !== key) setPicked({ key, model: key ? validModel(readStored(key)) : null });
  const model = picked.key === key ? picked.model : null;
  const pick = useCallback(
    (next: string | null) => {
      if (!key) return;
      writeStored(key, next);
      setPicked({ key, model: next });
    },
    [key],
  );
  return [model, pick];
}

const presetLabel = (tool: ProfileTool, id: string) =>
  AGENT_MODEL_PRESETS[tool].find((preset) => preset.id === id)?.label ?? id;

/** The model control beside the agent picker. A pick applies to messages sent after it, from this computer. */
export function ModelPicker({
  agent,
  tool,
  model,
  onPick,
}: {
  agent: Agent;
  tool: ProfileTool;
  model: string | null;
  onPick: (model: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const button = useRef<HTMLButtonElement | null>(null);
  const problemId = useId();
  const profile = agent.launch ? launchProfile(agent.launch) : undefined;
  const own = ownModel(tool, profile?.arguments);
  const toolName = profileTool(tool).name;
  const label = model ? presetLabel(tool, model) : own ? presetLabel(tool, own) : "Default";
  const presets = AGENT_MODEL_PRESETS[tool];
  const custom = [
    ...(model && !presets.some((preset) => preset.id === model) ? [model] : []),
    ...recent.filter((id) => id !== model && !presets.some((preset) => preset.id === id)),
  ].slice(0, RECENT_KEPT);
  const row = (id: string, title: string): MenuEntry => ({
    id: `model:${id}`,
    checked: model === id,
    ariaLabel: title,
    label: title,
    onSelect: () => onPick(id),
  });
  const items: MenuEntry[] = open
    ? [
        { section: "Model" },
        {
          id: "default",
          checked: model === null,
          ariaLabel: `Default, ${own ?? `${toolName}'s own`}`,
          label: (
            <span className="flex min-w-0 items-center gap-2">
              <span className={MENU_TITLE}>Default</span>
              <span className={MENU_DETAIL}>{own ?? `${toolName}'s own`}</span>
            </span>
          ),
          onSelect: () => onPick(null),
        },
        ...presets.map((preset) => row(preset.id, preset.label)),
        ...(custom.length > 0
          ? [MENU_SEPARATOR as MenuEntry, ...custom.map((id) => row(id, id))]
          : []),
      ]
    : [];
  const submit = () => {
    const parsed = AgentModelId.safeParse(draft.trim());
    if (!parsed.success) {
      setProblem(parsed.error.issues[0]?.message ?? "Enter a model ID.");
      return;
    }
    const next = [parsed.data, ...readRecent(tool).filter((id) => id !== parsed.data)];
    writeStored(recentKey(tool), JSON.stringify(next.slice(0, RECENT_KEPT)));
    onPick(parsed.data);
    setOpen(false);
    button.current?.focus();
  };
  return (
    <Menu
      label={`Model for ${agent.name}`}
      menuTestId="model-picker"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setRecent(readRecent(tool));
        setDraft("");
        setProblem(null);
      }}
      align="start"
      width={248}
      topLayer
      items={items}
      trigger={(trigger) => (
        <button
          {...trigger}
          ref={(element) => {
            trigger.ref.current = element;
            button.current = element;
          }}
          type="button"
          className="canvas-model-picker inline-flex h-[30px] min-w-0 max-w-[40%] shrink items-center gap-1 rounded-[9px] px-2 text-[13px] font-medium text-muted hover:bg-hover hover:text-ink aria-expanded:bg-hover aria-expanded:text-ink"
          aria-label={`Model for ${agent.name}, currently ${model ?? own ?? "the default"}`}
          title={`${model ?? own ?? "Default"} · Model for ${agent.name} in this chat`}
        >
          <span className="truncate">{label}</span>
          <ChevronDown size={13} aria-hidden className="shrink-0" />
        </button>
      )}
    >
      <div className="mt-1 border-t border-line px-1 pb-1 pt-2">
        <div className="flex items-center gap-1">
          <input
            aria-label="Custom model ID"
            aria-invalid={problem !== null || undefined}
            aria-describedby={problem ? problemId : undefined}
            data-testid="model-picker-custom"
            value={draft}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            placeholder={tool === "opencode" ? "provider/model" : "Custom model ID"}
            onChange={(event) => {
              setDraft(event.target.value);
              setProblem(null);
            }}
            // The menu moves between rows on a letter or an arrow; here the keys type.
            onKeyDown={(event) => {
              if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
              // This field is inside the chat composer. Enter picks a model and must never send the draft.
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            className="h-7 w-full rounded-md border border-line bg-bg px-2 text-[13px] text-ink outline-none placeholder:text-subtle focus:border-accent"
          />
          <button
            type="button"
            onClick={submit}
            aria-label="Use custom model"
            title="Use custom model"
            className="grid size-7 shrink-0 place-items-center rounded-md hover:bg-hover disabled:opacity-40"
            disabled={!draft.trim()}
          >
            <Check size={15} aria-hidden />
          </button>
        </div>
        {problem ? (
          <p id={problemId} role="alert" className="px-0.5 pt-1 text-[12px] text-danger">
            {problem}
          </p>
        ) : null}
      </div>
    </Menu>
  );
}
