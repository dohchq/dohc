import { createRoot } from "react-dom/client";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { DesktopRoot } from "./DesktopRoot";
import { AppErrorBoundary, installGlobalErrorReporters } from "./ErrorBoundary";
import { RecoveryCloseGuard } from "./RecoveryCloseGuard";
import { bridge } from "./bridge";
import { editorHoldsDraft } from "./pendingEditorDrafts";
import { restoreOrphanedDrafts } from "./orphanedDrafts";
import { initTheme } from "./theme";
import { initFieldUndo } from "./editHistory";
import { initKeyboardNavigation } from "./keyboardNavigation";
import { initReducedMotion } from "./reducedMotion";
import { initWindowFullScreen } from "./windowFullScreen";
import { initWindowFocus } from "./windowFocus";
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/inter/opsz-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles.css";

// Imports evaluate first, so this marks the end of bundle evaluation. The packaged benchmark reads it.
performance.mark("dohc:boot:bundle-evaluated");

// styles.css scopes platform chrome (scrollbars, cursors) by this attribute.
if (window.dohcDesktop) document.documentElement.dataset.platform = window.dohcDesktop.platform;
// styles.css trims looping motion and costly paint effects under "lite".
if (window.dohcDesktop?.renderTier === "lite") document.documentElement.dataset.renderTier = "lite";
initTheme();
const stopReducedMotion = initReducedMotion();
window.addEventListener("pagehide", stopReducedMotion, { once: true });
initWindowFullScreen();
initWindowFocus();
initKeyboardNavigation();
initFieldUndo();
installGlobalErrorReporters();
// Before main moves a file, an editor here saves what it holds for it.
window.dohcDesktop?.onEditorDraftsAsked(({ askId, ...ask }) => {
  // Without an answer, main leaves the file where it is.
  void editorHoldsDraft(ask)
    .then((unsaved) =>
      bridge().answerEditorDrafts({ workspaceId: ask.workspaceId, askId, unsaved }),
    )
    .catch(() => undefined);
});
// Before the root renders: the set-aside recoveries the last app run
// left behind go back into the store, so the first paint already carries their
// notices and nothing has to re-render to find them.
const container = document.getElementById("root");
void restoreOrphanedDrafts()
  .catch(() => undefined)
  .then(() => {
    if (container) render(container);
  });

function render(container: HTMLElement): void {
  // AppErrorBoundary: an uncaught render error must show the branded
  // recovery screen (reload button), never unmount to a blank window.
  // RecoveryCloseGuard sits above it: the crash screen's
  // reload must not destroy the set-aside drafts storage could not keep
  //  unannounced, and a guard inside the crashed tree would unmount
  // with it.
  // CollectionFieldWriteHost sits beside the guard for the same reason: it
  // lands accepted collection cell edits from a queue in renderer memory, and
  // the guard's drain-before-unload depends on it outliving a crashed or
  // remounting workspace shell.
  createRoot(container).render(
    <RecoveryCloseGuard>
      <CollectionFieldWriteHost />
      <AppErrorBoundary>
        <DesktopRoot />
      </AppErrorBoundary>
    </RecoveryCloseGuard>,
  );
}
// firstPaint is signalled from DesktopRoot when real content (first-run or the
// workspace shell) actually mounts — not here, where the root is still null
// until the registry IPC resolves (that would mark a blank background frame).
