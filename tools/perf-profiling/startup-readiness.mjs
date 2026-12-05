// Serialized by Playwright into the renderer. Keep this function self-contained.
export function observeStartupReadiness({ workspaceName, path, content, timeoutMs = 30000 }) {
  const installedMs = performance.now();
  return new Promise((resolve, reject) => {
    let poll,
      frame,
      finished = false,
      alreadyReady;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(poll);
      cancelAnimationFrame(frame);
      if (error) reject(error);
      else resolve(value);
    };
    const deadline = setTimeout(
      () =>
        finish(
          Error(
            `Expected visible editable document did not become ready: ${workspaceName}/${path}`,
          ),
        ),
      timeoutMs,
    );
    const visible = (element) => {
      if (
        !element ||
        !element.isConnected ||
        element.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0" ||
          style.contentVisibility === "hidden"
        )
          return false;
      }
      const rect = element.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < innerHeight &&
        rect.left < innerWidth
      );
    };
    const surface = () => {
      if (document.visibilityState !== "visible") return null;
      const shell = document.querySelector('[data-testid="workspace-shell"][data-ready="true"]');
      if (
        !shell ||
        shell.querySelector('[data-testid="workspace-switcher"]')?.textContent?.trim() !==
          workspaceName
      )
        return null;
      const group = shell.querySelector('[data-editor-group-id][data-active="true"]');
      const tab = group?.querySelector('[role="tab"][aria-selected="true"]');
      if (tab?.getAttribute("data-testid") !== `tab-${path}`) return null;
      return (
        [
          ...group.querySelectorAll(
            '[data-testid="view-markdown"] .tiptap[contenteditable="true"]',
          ),
        ].find((editor) => visible(editor) && editor.textContent.includes(content)) ?? null
      );
    };
    const check = () => {
      if (finished) return;
      try {
        if (document.body?.innerText?.includes("dohc could not open this document for editing.")) {
          throw Error(
            "Actual packaged app refused document editing: dohc could not open this document for editing.",
          );
        }
        const editor = surface();
        alreadyReady ??= Boolean(editor);
        if (!editor) {
          poll = setTimeout(check, 50);
          return;
        }
        const predicateMatchedMs = performance.now();
        const afterFrame = (remaining) => {
          frame = requestAnimationFrame(() => {
            try {
              if (surface() !== editor) {
                check();
                return;
              }
              if (remaining > 1) {
                afterFrame(remaining - 1);
                return;
              }
              finish(null, {
                timeOrigin: performance.timeOrigin,
                observerInstalledMs: installedMs,
                alreadyReady,
                predicateMatchedMs,
                secondAnimationFrameMs: performance.now(),
                workspaceName,
                path,
              });
            } catch (error) {
              finish(error);
            }
          });
        };
        afterFrame(2);
      } catch (error) {
        finish(error);
      }
    };
    check();
  });
}

// Milliseconds from spawn to the second animation frame after the expected editor became editable,
// on the renderer's clock. A launch whose editor was ready before the observer attached has none.
export function editableReadyMs(readiness, spawnedAtEpochMs) {
  return readiness?.alreadyReady === false
    ? readiness.timeOrigin + readiness.secondAnimationFrameMs - spawnedAtEpochMs
    : null;
}

export const FIRST_MOUNT_PHASES = [
  "switch-start",
  "session-admitted",
  "files-painted",
  "files-revalidated",
  "history-ready",
  "restored-active-surface-ready",
];

export const STARTUP_MARKS = {
  bundleEvaluated: "dohc:boot:bundle-evaluated",
  editorEditable: "dohc:launch:editor-editable",
};

// Serialized by Playwright into the renderer. The shell's first mount is workspace switch 1.
export function readStartupMarks({ bundleEvaluated, editorEditable }) {
  const navigation = performance.getEntriesByType("navigation")[0];
  return {
    timeOrigin: performance.timeOrigin,
    responseEnd: navigation ? navigation.responseEnd : null,
    marks: performance
      .getEntriesByType("mark")
      .filter(
        (mark) =>
          mark.name === bundleEvaluated ||
          mark.name === editorEditable ||
          mark.name.startsWith("dohc:workspace-switch:1:") ||
          /^dohc:workspace-switch:\d+:switch-start$/.test(mark.name),
      )
      .map((mark) => ({
        name: mark.name,
        startTime: mark.startTime,
        ...(mark.name === editorEditable ? { path: mark.detail?.path ?? null } : {}),
      })),
  };
}

// Converts renderer marks to milliseconds since the harness spawned the package, through the
// renderer's timeOrigin. A mark the package never wrote stays null, and the comparator counts a
// missing headline as a missing sample. The first-mount splits belong to switch 1 only while no
// other switch has started, and a launch marks its editable editor at most once, for `path`.
export function startupSplits({ timeOrigin, responseEnd, marks }, spawnedAtEpochMs, { path }) {
  const count = (test) => marks.filter((mark) => test(mark.name)).length;
  const switchStarts = count((name) => /^dohc:workspace-switch:\d+:switch-start$/.test(name));
  if (switchStarts !== 1)
    throw Error(`Expected one workspace switch before reading startup splits, saw ${switchStarts}`);
  const editableMarks = count((name) => name === STARTUP_MARKS.editorEditable);
  if (editableMarks > 1)
    throw Error(`Expected at most one ${STARTUP_MARKS.editorEditable} mark, saw ${editableMarks}`);
  const sinceSpawn = (startTime) => timeOrigin + startTime - spawnedAtEpochMs;
  const find = (name) =>
    marks.find((mark) => mark.name === name || mark.name.startsWith(`${name}:`));
  const bundle = find(STARTUP_MARKS.bundleEvaluated);
  const editable = find(STARTUP_MARKS.editorEditable);
  if (editable && editable.path !== path)
    throw Error(
      `${STARTUP_MARKS.editorEditable} marked ${editable.path} before the restored ${path}`,
    );
  const phases = Object.fromEntries(
    FIRST_MOUNT_PHASES.map((phase) => {
      const mark = find(`dohc:workspace-switch:1:${phase}`);
      return [phase, mark ? sinceSpawn(mark.startTime) : null];
    }),
  );
  return {
    // The J1 headline: the first editable rich editor mounting.
    editorEditableMs: editable ? sinceSpawn(editable.startTime) : null,
    responseEndMs: responseEnd === null ? null : sinceSpawn(responseEnd),
    bundleEvaluatedMs: bundle ? sinceSpawn(bundle.startTime) : null,
    // Elapsed boot time: loading, parsing and evaluating the module graph.
    elapsedBootMs: bundle && responseEnd !== null ? bundle.startTime - responseEnd : null,
    firstMountMs: phases,
    listingSource: find("dohc:workspace-switch:1:files-painted")?.name.split(":")[4] ?? null,
  };
}

export function startupTargetFromRegistry(registry, fixtureWorkspaces) {
  // A new process has no preferredWorkspaceId, so it opens the entry with the latest
  // lastOpenedAt, the first one on ties, else the first entry. This mirrors
  // lastOpenedWorkspaceId in apps/desktop/src/window/desktopWindows.ts.
  const workspaces = registry?.workspaces ?? [];
  let selected;
  for (const workspace of workspaces) {
    if (
      workspace.lastOpenedAt !== undefined &&
      workspace.lastOpenedAt > (selected?.lastOpenedAt ?? -1)
    )
      selected = workspace;
  }
  selected ??= workspaces[0];
  const index = fixtureWorkspaces.findIndex(
    (workspace) =>
      workspace.workspaceId === selected?.workspaceId && workspace.rootPath === selected?.rootPath,
  );
  if (registry?.version !== 1 || index < 0)
    throw Error("Startup registry does not select a known fixture workspace");
  return {
    workspaceName: `workspace-${index}`,
    path: "small.md",
    content: `Workspace ${index} small`,
  };
}
