import type { z } from "zod";

// One row per main-to-window event: its channel, the payload the preload
// parses, and who hears it. The DohcDesktopBridge `on*` members, the preload's
// subscriptions and main's emit all derive from the row, so none can drift.
//
// - every-window: each open window.
// - workspace: each open window whose current workspace is the payload's, when
//   main emits. A window showing another workspace, or none, hears nothing.
type Row<Payload extends z.ZodType> = {
  readonly channel: `desktop:${string}`;
  readonly payload: Payload;
};

export type WindowEventDefinition =
  | (Row<z.ZodType> & { readonly audience: "every-window" })
  | (Row<z.ZodType<{ readonly workspaceId: string }, { readonly workspaceId: string }>> & {
      readonly audience: "workspace";
    });

export type WindowEventTable = Readonly<Record<string, WindowEventDefinition>>;

// A row whose payload is z.undefined() carries nothing: its listener takes no
// argument and main's emit takes none.
type Listener<Payload extends z.ZodType> = [z.output<Payload>] extends [undefined]
  ? () => void
  : (event: z.output<Payload>) => void;
type EmitArguments<Payload extends z.ZodType> = [z.input<Payload>] extends [undefined]
  ? []
  : [payload: z.input<Payload>];

export type WindowEventBridge<Table extends WindowEventTable> = {
  [Name in keyof Table & string as `on${Capitalize<Name>}`]: (
    listener: Listener<Table[Name]["payload"]>,
  ) => () => void;
};

export type WindowEventEmitter<Table extends WindowEventTable> = {
  readonly [Name in keyof Table]: (...payload: EmitArguments<Table[Name]["payload"]>) => void;
};

interface Receiver {
  isDestroyed(): boolean;
  send(channel: string, ...payload: unknown[]): void;
}

// The windows main may send to, and the workspace each one shows now.
export interface EventWindows<Contents extends Receiver> {
  all(): Iterable<{ isDestroyed(): boolean; readonly webContents: Contents }>;
  workspaceIdOf(contents: Contents): string | undefined;
}

// Hands each payload main sends on a channel to onRaw, until the returned
// function is called.
export type Subscribe = (channel: string, onRaw: (raw: unknown) => void) => () => void;

// The preload's side. Only a payload that parses reaches the listener, as its
// parsed (stripped) value; anything else is dropped.
export function windowEventBridge<Table extends WindowEventTable>(
  table: Table,
  subscribe: Subscribe,
): WindowEventBridge<Table> {
  const bridge: Record<string, unknown> = {};
  // The packaged preload builds a schema on first read. Wait for a delivery.
  for (const [name, row] of Object.entries<WindowEventDefinition>(table)) {
    bridge[`on${name.charAt(0).toUpperCase()}${name.slice(1)}`] = (
      listener: (event: unknown) => void,
    ) =>
      subscribe(row.channel, (raw) => {
        const parsed = row.payload.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      });
  }
  return bridge as WindowEventBridge<Table>;
}

// Main's side. A closing window's webContents is destroyed before the window
// is. Reading a destroyed window's webContents throws, and so does sending to
// destroyed webContents, so an emit skips a window once either is destroyed.
// Main sends the payload as typed, without parsing it: the preload parses.
export function windowEventEmitter<Table extends WindowEventTable, Contents extends Receiver>(
  table: Table,
  windows: EventWindows<Contents>,
): WindowEventEmitter<Table> {
  const emit: Record<string, (...payload: unknown[]) => void> = {};
  for (const [name, row] of Object.entries<WindowEventDefinition>(table)) {
    emit[name] = (...payload) => {
      const workspaceId =
        row.audience === "workspace"
          ? (payload[0] as { readonly workspaceId: string }).workspaceId
          : undefined;
      for (const window of windows.all()) {
        if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
        const { webContents } = window;
        if (workspaceId !== undefined && windows.workspaceIdOf(webContents) !== workspaceId)
          continue;
        webContents.send(row.channel, ...payload);
      }
    };
  }
  return emit as WindowEventEmitter<Table>;
}
