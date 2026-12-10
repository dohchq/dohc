---
name: dohc-interface
description: >-
  Use when writing or changing anything a person sees in the dohc desktop app or phone app: a label, button, menu item, error, empty state, toast, dialog, or panel.
---

# dohc's interface

Write plain, literal copy for someone mid-task. Show state visually before adding words: use icons (`ui/KindGlyph.tsx`, `AgentGlyph`), position, shape, and color paired with a non-color cue. Reuse shared primitives in `ui/controls.tsx`, `ui/recipes.tsx`, `ui/ConfirmDialog.tsx`, and `ui/PendingState.tsx`.

## Copy and naming

- Use canonical terms from `CONTEXT.md` and never expose internal IDs, raw YAML, or error codes alone.
- Format file names with `fileDisplayName` (drops `.md` on pages, keeps full name on other files) and disambiguate collisions with `sharedNameFolders`.
- Format keyboard shortcuts only through `shortcutText` (`shortcutRegistry.ts`).
- Sentence case for headings, labels, and buttons; no trailing periods on labels or buttons; numerals for counts (`24+` when truncated); name who acted (`dohc could not reach...`).
- **Errors:** state what happened, why if known, and the next action. Never blame or apologize.
- **Empty states:** use `EmptyState` with one specific line; only mention an action that is present there.
- **Agents:** past tense for finished work (`Updated 3 files`), current action while running, reason while waiting; never invent counts or say the agent "thought".
- **Destructive actions:** name the object and exact count (`Delete 3 pages?`). State the actual recovery path from code (workspace files go to system trash or `.dohc/local/trash`; write `This cannot be undone` only when true). Confirm with a `DangerButton` carrying the specific verb.

## Error placement

- Whole workspace unusable: full-height state / top bar over the workbench.
- Action or background failure while workspace still works: toast at bottom right + Notices row via the shell error reporter, with **Try again** for retryable causes and Copy beside reportable text. Clear on later success.
- Standing condition of the workspace, such as a drive or folder warning: add its words to `apps/desktop/src/notices/conditions.ts` and declare it from the shell with `NoticeOwner.declare`, which owns the toast, the row, and its dismissal.
- Warning read from the workspace's sync status: add it to `useStatusNotices` (`apps/desktop/src/renderer/shell/useStatusNotices.ts`), which owns its row, its toast, and its dismissal. NoticeCenter only draws the rows it is given.
- List load failure: one-line `RetryRow` with **Try again**.
- Dialog action failure: show inside the dialog above the retry button (only file a toast/Notice if the dialog already closed).
- Control input error: `FieldError` under the field with `aria-invalid`; validate on blur or submit, not every keystroke, and do not disable the submit button to signal validation failure.

## Interaction and visual craft

- **Nouns are doors.** Any named file, page, record, Collection, app, chat, share, or agent outside a picker opens what it names (or shows `Unavailable` when inaccessible). Load peeks on demand; support keyboard access and Escape with focus return.
- **Dialogs:** use `ConfirmDialog` (title names action + object; short body only if needed; Cancel then primary verb button on the right; disable primary with `-ing…` label while running; Escape closes and returns focus).
- **Loading:** delay initial loading indicator by 150 ms via `PendingState` (desktop) or `HoldScreen` (mobile) so fast loads do not flash.
- **Motion:** use the motion tokens in `styles.css` (`MOTION` and `EASE` in `reducedMotion.ts`) and animate only transform and opacity. Add `PRESS` or `ROW_PRESS` from `ui/controls.tsx` without scaling or moving controls on desktop (transforms blur text under software rendering), and skip press on disabled or `aria-disabled` controls. Use `dohc-landed` only on the user's own landed action (change `key` to replay), `dohc-pop-in` on floating surfaces, `dohc-arrive` on arriving content, and `ToastFrame` for timed exits. Reserve impact frames (flashes, shakes, banners) for workspace-down or at-risk-edits states. In scripts, call `animate(el, keyframes, token)` from `reducedMotion.ts` (handle its `null` reduced-motion return directly) and use `HOVER_INTENT_MS` and `ACK_MS`. `pnpm check:ui-rules` refuses raw `duration-`, `delay-` and `ease-` classes, `motion-safe:` and `motion-reduce:` (the global rule already reduces motion, including Linux's own setting), `transition-shadow` and `transition-[…]` lists beyond transform, opacity and color, pulse, ping and a bare `.animate()`; a file pinned in `scripts/ui-rules-allowlist.json` may only shrink its count.
- **Optimistic paint:** paint a write before confirmation only when the guess is safe and a rollback would show. Wait for confirmation on link create and reset, invites, Protect and passphrases, app approval, anything granting access (including rejoining a share), and agent-run starts. Removals and End show at once and reverse through the relay receipt.
- **Visual restraint:** group with space and typography, not boxes inside boxes. Keep hover distinct from selected; reserve blue for find matches; align numeric columns tabularly and right-aligned (`DataGrid` `numeric` columns); give every icon-only button an accessible name and tooltip; preserve existing `data-testid`, `role`, and `aria-*` hooks.
