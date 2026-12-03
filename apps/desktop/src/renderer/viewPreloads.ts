import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { LazyExcalidrawCanvas } from "./DrawingView";
import { LazySourceCodeEditor } from "./LazySourceCodeEditor";
import { preloadMarkdownEditor } from "./editor/LazyMarkdownEditor";
import { preloadMarkdownReadView } from "./markdown/LazyMarkdownReadView";
import { preloadDesktopSettings } from "./settings/LazyDesktopSettings";
import {
  LazyAboutConversationPanel,
  LazyAboutFileChatsOff,
  LazyChatsView,
  LazyCollectionPage,
  LazyDatabaseStudioView,
  LazyGraphView,
  LazyLinkedChatsPanel,
  LazyPropertiesPanel,
  LazyRelayShareDialog,
  LazySharingView,
  LazySitePreviewPage,
  LazyTransactionalCollection,
  LazyTransactionalCollectionViews,
} from "./shell/lazyViews";
import {
  parseAppViewId,
  parseTab,
  SHARING_VIEW_ID,
  type ActivityViewId,
} from "./workbench/workbenchState";

export function preloadViewForPath(path: string): void {
  switch (fileKindForPath(path).displayKind) {
    case "markdown":
      preloadMarkdownEditor();
      void preloadMarkdownReadView();
      void LazyPropertiesPanel.preload();
      return;
    case "drawing":
      void LazyExcalidrawCanvas.preload();
      return;
    case "json":
    case "text":
    case "code":
      void LazySourceCodeEditor.preload();
      return;
    case "database":
      void LazyDatabaseStudioView.preload();
      return;
    case "csv":
    case "image":
    case "audio":
    case "pdf":
    case "binary":
      return;
  }
}

export function preloadViewForTab(tabPath: string): void {
  const parsed = parseTab(tabPath);
  switch (parsed.kind) {
    case "file":
      preloadViewForPath(parsed.path);
      return;
    case "collection":
      void LazyCollectionPage.preload();
      return;
    case "transactionalCollection":
      void LazyTransactionalCollection.preload();
      return;
    case "site":
      void LazySitePreviewPage.preload();
      return;
    case "chat":
      void LazyChatsView.preload();
      return;
    case "graph":
      void LazyGraphView.preload();
      return;
    default:
      return;
  }
}

export function preloadRowView(path: string, collection: boolean): void {
  if (collection) void LazyCollectionPage.preload();
  else preloadViewForTab(path);
}

export function preloadSidebarView(view: ActivityViewId): void {
  if (view === "chats") void LazyChatsView.preload();
  else if (view === "graph") void LazyGraphView.preload();
  else if (view === SHARING_VIEW_ID) void LazySharingView.preload();
  else if (parseAppViewId(view) !== null) void LazySitePreviewPage.preload();
}

export function preloadAboutPanels(): void {
  void LazyLinkedChatsPanel.preload();
  void LazyAboutConversationPanel.preload();
  void LazyAboutFileChatsOff.preload();
}

export function preloadShareDialog(): void {
  void LazyRelayShareDialog.preload();
}

export function preloadSourceEditor(): void {
  void LazySourceCodeEditor.preload();
}

export function preloadTransactionalCollectionViews(): void {
  void LazyTransactionalCollectionViews.preload();
}

const IDLE_PRELOADS: readonly (() => Promise<void>)[] = [
  preloadDesktopSettings,
  preloadMarkdownReadView,
];
let idlePreloadsStarted = false;

export function scheduleIdleViewPreloads(): void {
  if (idlePreloadsStarted || typeof globalThis.requestIdleCallback !== "function") return;
  idlePreloadsStarted = true;
  const step = (index: number) => {
    const preload = IDLE_PRELOADS[index];
    if (!preload) return;
    void preload().then(() => globalThis.requestIdleCallback(() => step(index + 1)));
  };
  globalThis.requestIdleCallback(() => step(0));
}
