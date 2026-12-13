---
name: dohc-interface
description: Design or change dohc desktop and phone UI, copy, errors, or motion.
---

# dohc interface

Show state through placement, shape, and icons. Pair color with another cue. Use spacing and type to group related controls.
Use the [phone guide](../../../apps/mobile/AGENTS.md) for native controls.

## Words and actions

- Use [product terms](../../../CONTEXT.md) and sentence case. Omit periods on buttons and labels. Write counts as numerals (`24+` if truncated).
- Use `fileDisplayName` for files. On desktop, distinguish collisions with `sharedNameFolders` and format shortcuts with `shortcutText`.
- Outside pickers, let people open named items or show `Unavailable`. Load previews on demand. Support keyboard access and return focus on Escape.
- Name who acted. For agent work, show the current action, the reason for waiting, or the result ("Updated 3 files"). Never invent counts or describe thoughts.
- Give empty states one specific line. Mention only actions available there. Use `EmptyState` on desktop.
- For destructive actions, name the object and exact count ("Delete 3 pages?"). Check where the code sends files, such as system trash or `.dohc/local/trash`. Say "This cannot be undone" only when true.
- Show a write early only if safe to predict and visibly reversible. Wait for confirmation before granting access, rejoining, creating or resetting links, inviting, protecting, setting passphrases, approving apps, or starting agent runs. Show removals and End immediately and reverse on relay rejection.

## Errors

Say what failed, why if known, and what to do next. Avoid blame and apologies. Explain internal IDs, YAML, or codes if shown.
For a failed list load, use a one-line `RetryRow` with Try again.

On desktop, use the narrowest applicable location.

| Failure | Where to show it |
| --- | --- |
| Invalid input | `FieldError` under the field with `aria-invalid`. Validate on blur or submit. Keep submit enabled. |
| Action in an open dialog | Above its retry button. If the dialog closed, use the shell reporter. |
| Workspace unusable | Full-height state or top bar over the workbench. |
| Other action or background failure | Shell reporter for a bottom-right toast and Notices row. Offer Try again when retryable, Copy beside reportable text, and clear on success. |

For persistent workspace conditions, add words to `notices/conditions.ts` and call `NoticeOwner.declare` from the shell.
For sync status warnings, use `useStatusNotices`. Each owns its toast, row, and dismissal. `NoticeCenter` renders them.

## Desktop controls

Reuse `ui/controls.tsx`, `ui/recipes.tsx`, `KindGlyph`, and `AgentGlyph`.

- Give icon buttons accessible names and tooltips. Preserve roles, `aria-*`, and `data-testid`. Distinguish hover from selection. Reserve blue for find matches. Right-align tabular numbers with `DataGrid` numeric columns.
- Name the action and object in the `ConfirmDialog` title. Add a body only if needed. Place Cancel before the primary verb on the right. Set `intent="danger"` for destructive actions. Disable the primary button while running and show progress ("Deleting…").
- Delay initial loading indicators by 150 ms with `PendingState` (`HoldScreen` on phones).

## Desktop motion

- Animate only transform and opacity with `styles.css` tokens. Use `PRESS` or `ROW_PRESS` on enabled controls. Moving or scaling controls blurs text in software rendering.
- Use `dohc-pop-in` for floating surfaces, `dohc-arrive` for incoming content, and `ToastFrame` for timed exits. Reserve `dohc-landed` for the user's own completed action. Change its `key` to replay.
- In scripts, use `animate(el, keyframes, token)` from `reducedMotion.ts`. Handle `null` for reduced motion. Use `MOTION`, `EASE`, `HOVER_INTENT_MS`, and `ACK_MS`.
- Reserve flashes, shakes, and banners for workspace outages or edits at risk. Run `pnpm check:ui-rules`. Existing exceptions may only shrink.
