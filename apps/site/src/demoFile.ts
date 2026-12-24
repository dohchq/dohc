import type { WorkspaceFileEntry } from "../../desktop/src/ipc/bridgeContract";

// The demo draws a page's emoji beside its name. dohc's own listings hold names alone.
export type DemoFile = WorkspaceFileEntry & { icon?: string };
