import {
  ArrowLeft,
  ArrowRight,
  Aperture,
  Bot,
  ChevronDown,
  SquareTerminal,
  Asterisk,
  GripVertical,
  LayoutGrid,
  Minimize2,
  Undo2,
  Plus,
  MessageCirclePlus,
  Square,
  X,
} from "lucide-react";
import { useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { Menu, MENU_SEPARATOR, type MenuEntry } from "../ui/Menu";
import type { Agent } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { fileName } from "./EditorTabs";
import type { EditorGroup } from "./workbenchState";

const control =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium hover:bg-hover disabled:opacity-30";

export interface AgentSwitcher {
  path: string;
  focusDraft: RefObject<string | null>;
  choices: () => {
    path: string;
    name: string;
    agent?: Agent;
    running?: boolean;
    unread: number;
    select: () => void;
  }[];
  refresh: () => void;
  connect: () => void;
  block: (path: string, reason: string | null) => void;
}

function AgentSymbol({ agent }: { agent?: Agent }) {
  const tool = agent?.launch && "tool" in agent.launch ? agent.launch.tool : agent?.thread?.tool;
  const Icon =
    tool === "codex"
      ? SquareTerminal
      : tool === "claude"
        ? Asterisk
        : tool === "t3-code"
          ? Aperture
          : Bot;
  return (
    <span data-agent-symbol={tool ?? "custom"}>
      <Icon size={15} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

export function AgentPicker({
  switcher,
  name,
  agent,
  blocked,
}: {
  switcher: AgentSwitcher;
  name: string;
  agent?: Agent;
  blocked: string | null;
}) {
  const [open, setOpen] = useState(false);
  const { path, block } = switcher;
  useLayoutEffect(() => {
    if (!blocked) return;
    block(path, blocked);
    return () => block(path, null);
  }, [path, block, blocked]);
  return (
    <Menu
      label="Switch agent"
      menuTestId="agent-switcher"
      open={open && !blocked}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) switcher.refresh();
      }}
      align="start"
      width={240}
      topLayer
      items={
        open
          ? [
              { section: "Switch agent" },
              ...switcher.choices().map((choice) => ({
                id: choice.path,
                checked: choice.path === path,
                ariaLabel: choice.name,
                label: (
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentSymbol agent={choice.agent} />
                    <span className="truncate">{choice.name}</span>
                    {choice.running || choice.unread || choice.agent?.enabled === false ? (
                      <span className="ml-auto text-xs text-muted">
                        {choice.running ? "Working" : choice.unread || "Off"}
                      </span>
                    ) : null}
                  </span>
                ),
                onSelect: choice.select,
              })),
              MENU_SEPARATOR,
              {
                id: "connect",
                label: "Connect an agent…",
                icon: <Plus size={14} aria-hidden />,
                onSelect: switcher.connect,
              },
            ]
          : []
      }
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          disabled={!!blocked}
          className="canvas-agent-picker"
          aria-label={`Switch agent, currently ${name}`}
          title={blocked ?? "Switch agent chats. Each agent keeps its own draft."}
        >
          <AgentSymbol agent={agent} />
          <span className="truncate">{name}</span>
          <ChevronDown size={13} aria-hidden className="shrink-0 text-muted" />
        </button>
      )}
    />
  );
}

export function CanvasChat(props: {
  workspaceId: string;
  items: () => MenuEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  active: { agentRunId?: string; agentName?: string | null } | null;
  onError: (message: string, cause: unknown, retry: () => void) => void;
}) {
  const [stopping, setStopping] = useState<string | null>(null);
  const id = props.active?.agentRunId;
  const stop = async () => {
    if (!id || stopping === id) return;
    setStopping(id);
    try {
      await bridge().stopAgentRun({ workspaceId: props.workspaceId, runId: id });
    } catch (error) {
      props.onError("Could not stop the agent.", error, () => void stop());
      setStopping((current) => (current === id ? null : current));
    }
  };
  return (
    <>
      {props.active && (
        <div className="flex min-w-0 items-center gap-1 rounded-lg bg-accent/10 pl-2 text-xs text-accent">
          <span role="status" className="truncate">
            {props.active.agentName ?? "Agent"} working
          </span>
          {id && (
            <button
              type="button"
              className={control}
              disabled={stopping === id}
              onClick={() => void stop()}
            >
              <Square size={10} fill="currentColor" aria-hidden />
              {stopping === id ? "Stopping…" : "Stop"}
            </button>
          )}
        </div>
      )}
      <Menu
        label="Add chat to canvas"
        width={242}
        open={props.open}
        onOpenChange={props.onOpenChange}
        items={props.open ? props.items() : []}
        trigger={(trigger) => (
          <button
            type="button"
            {...trigger}
            className={`${control} border border-line bg-bg text-ink`}
          >
            <MessageCirclePlus size={15} aria-hidden />
            Add chat
          </button>
        )}
      />
    </>
  );
}

export function CanvasBar(props: {
  groups: readonly EditorGroup[];
  labels: ReadonlyMap<string, string>;
  active: string;
  expanded: boolean;
  onReturn: () => void;
  onFocus: (id: string) => void;
  onMove: (id: string, index: number) => void;
  onRestore?: () => void;
  onDismiss?: () => void;
  onAdd?: () => void;
  children?: ReactNode;
}) {
  const current = props.groups.findIndex((g) => g.id === props.active);
  const [arrange, setArrange] = useState(false);
  return (
    <div
      role="group"
      aria-label="Canvas"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setArrange(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setArrange(false);
      }}
      className="canvas-dock sticky left-0 z-30 flex min-h-12 shrink-0 flex-wrap items-center gap-1.5 px-3 py-1"
    >
      {props.expanded ? (
        <button
          type="button"
          className={control}
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onReturn}
        >
          <Minimize2 size={14} aria-hidden /> Back to canvas
        </button>
      ) : (
        <>
          {props.groups.length > 1 ? (
            <button
              type="button"
              className={control}
              aria-expanded={arrange}
              onClick={() => setArrange(!arrange)}
            >
              <LayoutGrid size={15} aria-hidden /> Canvas
            </button>
          ) : (
            props.onAdd && (
              <button type="button" className={control} onClick={props.onAdd}>
                <Plus size={14} aria-hidden /> Add widget
              </button>
            )
          )}
          {arrange && props.groups.length > 1 && (
            <div className="canvas-arrange">
              <div className="flex min-w-0 shrink basis-1/3 grow gap-1 overflow-x-auto px-1">
                {props.groups.map((group, index) => {
                  const title = group.activeTab
                    ? fileName(group.activeTab, props.labels.get(group.activeTab))
                    : "Home";
                  return (
                    <button
                      key={group.id}
                      type="button"
                      aria-label={`Focus ${title}`}
                      title={`Focus ${title} · Drag to move`}
                      aria-pressed={group.id === props.active}
                      className={`${control} max-w-40 cursor-grab text-muted aria-pressed:bg-bg aria-pressed:text-ink aria-pressed:shadow-sm`}
                      onClick={() => props.onFocus(group.id)}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("application/x-dohc-widget", group.id);
                      }}
                      onDragOver={(event) => {
                        if (event.dataTransfer.types.includes("application/x-dohc-widget"))
                          event.preventDefault();
                      }}
                      onDrop={(event) => {
                        const id = event.dataTransfer.getData("application/x-dohc-widget");
                        if (!id) return;
                        event.preventDefault();
                        event.stopPropagation();
                        props.onMove(id, index);
                      }}
                    >
                      <GripVertical className="shrink-0" size={13} aria-hidden />
                      <span className="truncate">{title}</span>
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center">
                {([-1, 1] as const).map((step) => {
                  const title = step === -1 ? "Move widget left" : "Move widget right";
                  const Icon = step === -1 ? ArrowLeft : ArrowRight;
                  return (
                    <button
                      key={step}
                      type="button"
                      title={title}
                      aria-label={title}
                      disabled={!props.groups[current + step]}
                      className={control}
                      onClick={() => {
                        props.onMove(props.active, current + step);
                        setArrange(false);
                      }}
                    >
                      <Icon size={14} aria-hidden />
                    </button>
                  );
                })}
              </div>
              {props.onAdd && (
                <button
                  type="button"
                  className={control}
                  onClick={() => {
                    setArrange(false);
                    props.onAdd?.();
                  }}
                >
                  <Plus size={14} aria-hidden /> Add widget
                </button>
              )}
            </div>
          )}
        </>
      )}
      <div className="flex-auto" />
      {props.onRestore && !props.expanded && (
        <div className="flex items-center rounded-lg bg-bg px-1 text-xs">
          {props.onDismiss && <span className="pl-1 text-muted">App still open</span>}
          <button type="button" className={control} onClick={props.onRestore}>
            <Undo2 size={14} aria-hidden /> Restore widget
          </button>
          {props.onDismiss && (
            <button
              type="button"
              className={control}
              onClick={props.onDismiss}
              title="Close app and discard its unsaved input"
              aria-label="Close app and discard its unsaved input"
            >
              <X size={14} aria-hidden />
            </button>
          )}
        </div>
      )}
      {props.children}
    </div>
  );
}
