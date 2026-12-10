import { isSharedWithMePath } from "@dohc/workspace-core/paths";

// What this window may do with a path, as one answer for every control that
// asks. It decides which controls show. Main and the relay still refuse each
// write a received share does not allow, so no action relies on it alone.

export type ShareWindow = {
  // This window shows a received share.
  shareView: boolean;
  // Its level allows editing now. Left out, as About does, a share view's
  // paths read as not editable.
  shareViewWritable?: boolean;
};

export type PathAllows = Readonly<{
  // A received share's file: this window is a share view, or the path is
  // under shared-with-me/.
  received: boolean;
  // Under shared-with-me/: this workspace keeps no records, links, History or
  // automations of its own for it.
  mounted: boolean;
  // Editors and Collection writes may change it.
  editable: boolean;
  // Share… may share it further: this workspace's own files only.
  shareable: boolean;
  // Its changes are this workspace's History, so Undo of an agent run or a
  // restore batch may offer it.
  undoable: boolean;
}>;

const OWN: PathAllows = Object.freeze({
  received: false,
  mounted: false,
  editable: true,
  shareable: true,
  undoable: true,
});
const SHARE_EDIT: PathAllows = Object.freeze({
  received: true,
  mounted: false,
  editable: true,
  shareable: false,
  undoable: false,
});
const SHARE_READ: PathAllows = Object.freeze({ ...SHARE_EDIT, editable: false });
const MOUNTED: PathAllows = Object.freeze({ ...SHARE_READ, mounted: true });

// Equal answers are the same object, so a memoized view can take one as a prop.
export function pathAllows(window: ShareWindow, path: string): PathAllows {
  if (isSharedWithMePath(path)) return MOUNTED;
  if (!window.shareView) return OWN;
  return window.shareViewWritable === true ? SHARE_EDIT : SHARE_READ;
}
