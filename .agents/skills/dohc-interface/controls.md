# Controls

The look: warm paper, quiet graphite, one sans for every word of the interface, serif for brand moments, and color only for meaning.

Use the controls in [`ui/controls.tsx`](../../../apps/desktop/src/renderer/ui/controls.tsx) first: `PrimaryButton`, `SecondaryButton`, `GhostButton`, `DangerButton`, `IconButton`, `Pill`, `SectionLabel`, `EmptyState`, `RetryRow`, and `FieldError`. Then the parts in [`ui/recipes.tsx`](../../../apps/desktop/src/renderer/ui/recipes.tsx): `PanelHeader`, `ActivityRow`, `StatusMark`, and `NumberCell`. Use the class recipes below only for parts those files don't cover. If a surface needs a part that none of them covers, propose one rather than inventing it in place.

For the logo, use `DohcMark`, `DohcWordmark`, or `DohcLockup` from `packages/brand/src/DohcLogo.tsx`.

## Tokens

Token values live in `apps/desktop/src/renderer/styles.css`, mirrored in `tokens.ts`. `tokens.test.ts` fails when they drift or a color pair misses WCAG AA. Never write hex or Tailwind palette colors (`zinc-*`, `blue-*`, `black`, `white`) in components.

| Utility | Use |
| --- | --- |
| `bg-bg` | Paper: editors, inputs, popover tiles |
| `bg-panel` | Chrome: title bar, rails, sidebars, tab strip, cards, menus |
| `bg-panel-2` | Insets in the chrome: pills, counts, segmented tracks, inline code, bands |
| `hover:bg-hover` | Hover fill |
| `bg-selected` | Selected row fill |
| `bg-scrim` | The dim behind a modal |
| `border-line` | Every hairline, always 1px |
| `text-ink` | Primary text |
| `text-muted` | Secondary text, such as labels and inactive items |
| `text-subtle` | Decorative text only: hints, timestamps, kbd |
| `bg-accent`, `text-accent` | Primary buttons, checked and active states, keyboard focus |
| `bg-agent`, `text-agent` | The default agent color |
| `bg-match`, `text-match` | Find-match highlight only. Nothing else is blue |
| `text-success`, `text-warning`, `text-danger` | State only |
| `bg-danger-fill`, `text-on-danger` | A danger confirm's fill and label |
| `bg-line` as a fill | A disabled primary or danger confirm |
| `bg-danger-tint` | The tile behind a danger confirmation's glyph only |
| `border-raised-line` | A part that joins a raised frame's edge, such as the first-run card's tab |

Danger marks something that failed or is broken. Warning marks something partly loaded, held, or paused.

## Type

| Role | Classes |
| --- | --- |
| Body, rows, inputs | `text-[13px]` |
| Dense secondary text | `text-[12px] text-muted` |
| Hints and timestamps | `text-[12px] text-subtle` |
| Section labels | `dohc-section-label`, in sentence case |
| Page and dialog titles | `text-base font-semibold text-ink` |
| Panel titles and section headings | `text-sm font-semibold text-ink` |
| Brand moments | `font-serif`, rarely |
| Code and Markdown source | `font-mono` |

Text a person reads is 12px or larger, never a fraction. Only these go smaller, at 10 or 11px: a key hint, a count badge, an initial in a fixed box, and code beside small text. The heaviest weight is `font-semibold`. `font-mono` ships at 400 and 500 only, so set it no heavier than `font-medium`. Paths, addresses, names, counts, times, and shortcuts use the interface font. `<kbd>` and `<code>` are monospace by default, so give them `font-sans` when they hold one of these. Give counts and times that line up or change in place `tabular-nums`. Keep `font-mono` for what a person reads character by character: code, commands, IDs, hashes, and sign-in codes. Never uppercase a label. Draw a path with `PathLine` from `ui/PathLine.tsx`. Cut a long name in the middle so its extension shows.

## Radius and elevation

| Element | Radius |
| --- | --- |
| Inline chips, kbd | `rounded` (4px) |
| Buttons, inputs, list rows, menu items | `rounded-md` (6px) |
| Cards, menus, dropdowns, toasts | `rounded-lg` (8px) |
| Popovers, dialogs, modals | `rounded-xl` (12px) |
| Pills, dots, a person's avatar | `rounded-full` |

Use `dohc-popover` for menus and floating chrome, `dohc-elevated` for dialogs, and `dohc-pop-in` as every floating surface's entrance. Flat panels get borders, not shadows. In dark, a raised frame with `border-line` gets a stronger edge, `--dohc-raised-line` at 14% ink, and a 10% ink highlight along its top. Its fill stays the same, because a lighter fill drops menu and muted text below AA.

## Spacing

The scale is 4, 8, 12, 16, 20, 24, 32, 40, and 48 px (Tailwind `1` to `12`). Take every gap, margin, and padding between things from it. No half steps such as `gap-2.5` and no arbitrary values such as `px-[7px]`. Inside one control, follow its recipe.

- Put things that belong together closer than things that don't. Each level of grouping gets at least twice the gap of the level inside it.
- Put a heading closer to what it labels than to what comes before it.
- Separate sections with space, not a rule.
- In a panel, text, icons, and headings start on one edge, 12 px from the side. Hover and selected fills hang outside that edge.
- Anchor a page at a fixed top. Center only a short message that stands alone.

| Part | Spacing |
| --- | --- |
| Row in a panel, tree, or menu | `h-7`, `gap-2` between icon and label |
| Row in a picker or on a page | `h-8`, `gap-2` |
| Panel header | `h-9`, `px-3` |
| Icon button | `size-6` in panels and toolbars, `size-7` in the title bar, `size-9` in the rail |
| Popover | `p-3`. A menu's frame is `p-1` |
| Dialog | `p-6`, `gap-6` between parts |
| Toast and Notices row | `px-3 py-2`, `gap-2` |
| Settings | `SettingsSection` and `SettingRow` in `settings/SettingRow.tsx` |

## Recipes

- **Text input:** `w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle focus:border-ink`.
- **List row:** copy `MENU_ROW` and `MENU_ROW_TONE` from `ui/Menu.tsx`. At rest, `hover:bg-hover hover:text-ink`. Selected, `bg-selected text-ink`. Never fade a state fill. A disabled menu row says why on a second line, through `MenuItem`'s `description`.
- **Card:** `rounded-lg border border-line bg-panel p-3`, `gap-2` inside. Only for repeated, independent items. Never a card in a card.
- **Link:** `text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent`. Documents draw the same link in `styles.css`. Never blue. Every link opens its target; use plain text when nothing opens.
- **Empty state:** `EmptyState`. One line that says what is missing, then at most one primary action and one secondary. Never a dashed box.
- **Panel header:** `PanelHeader`. The panel's name, then its own actions at the right. The 36px band lines up with the tab strip. A Back button or the object's glyph goes in `leading`, before the name.
- **Activity or timeline row:** `ActivityRow` inside a `ul`. A mark, who did what in one sentence, a detail line if needed, and the time at the right in tabular figures. Group a run of entries under one heading per day. Never box each entry or repeat the same time in bold.
- **Status mark:** `StatusMark`. Normal is plain words. Other states take a dot or a tinted fill, never both, and one form for a whole list. Color marks severity only.
- **Number cell:** `NumberCell`. Grouped, tabular, right-aligned, so digits line up. Its column header aligns right too.
- **Segmented control:** track `flex rounded-lg border border-line bg-panel-2 p-0.5`, segment `rounded-md px-2.5 py-1 text-xs`, active `bg-bg text-ink shadow-sm`, rest `text-muted hover:text-ink`.
- **Kbd chip:** `rounded border border-line bg-bg px-1 font-sans text-[11px] text-subtle`.
- Every dialog, picker, popover, and menu closes on a press outside.

## Keyboard focus

Focus shows only while the person moves with the keyboard. `keyboardNavigation.ts` sets `data-keyboard-nav` on the root for those keys.

- Give a row `dohc-focus-row`: the hover fill and a 1px accent line inside its edge.
- Every other control wears the global halo, a 2px accent outline. Inside a scroller, inset it with `focus-visible:-outline-offset-2`.
- If you show focus another way, use the `keyboard:` variant, never a bare `focus-visible:`.

## Agents

An agent's avatar is a rounded square. A person's is round. Shape tells them apart, because people pick agent colors. Give every agent mark a text alternative, as `AgentBadge` does. A running agent shows a 6px round `bg-agent` dot.

## Motion

The tokens live in `styles.css`, mirrored in `MOTION` and `EASE` in `reducedMotion.ts`. A bare `transition-*` uses the quick duration and the settle curve.

| Token | Value | Use |
| --- | --- | --- |
| `--dohc-duration-quick` | 100 ms | Color and opacity: hover, a press's release, small fades |
| `--dohc-duration-enter` | 130 ms | A floating surface's entrance |
| `--dohc-duration-exit` | 120 ms | A timed exit |
| `--dohc-duration-move` | 160 ms | Movement, such as a chevron, a switch thumb, or a progress fill, and the landed beat |
| `--dohc-ease-settle` | `cubic-bezier(0.2, 0.8, 0.3, 1)` | Everything except an exit. Also `ease-settle` |
| `--dohc-ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` | A timed exit |

- Animate only transform and opacity. Panels take 220 to 280 ms. No bounce.
- **Press.** Add `PRESS` from `ui/controls.tsx`. The pressed state shows on the frame of the press and releases over the quick duration. Never scale or move a control on press on desktop, because a transform blurs text under software rendering. Primary and danger fills press one step away from the surface, to `bg-accent-press` and `bg-danger-press`. A row presses to the selected fill with `ROW_PRESS`, never deeper. A muted label turns `text-ink` while pressed. A disabled or `aria-disabled` control does not press. The controls and `MENU_ROW` already do all of this.
- **Landed beat.** Give the glyph a person just pressed, such as Copy's check, `dohc-landed`. It settles from 86% to full size over the move duration. Use it only for the person's own action, never on a failure. Change the glyph's `key` so a repeat plays again.
- **Arrival.** Only floating surfaces animate on mount, with `dohc-pop-in`. Content that arrives, such as a new message, may fade in with `dohc-arrive`. Nothing else animates when it appears.
- **Timed exit.** A toast that fades waits 6 s, fades out over the exit duration, and hides when the fade ends. The pointer, focus, or an open detail holds it, and its 6 s start again when they leave. Opening Notices ends it. `ToastFrame` in `workbench/NoticeCenter.tsx` does this for every toast.
- **Impact frames.** Anything louder than a quiet beat, such as a flash, a shake, or a banner, is only for two cases: the workspace is down, or edits are at risk.
- **Scripts.** Animate with `animate(el, keyframes, token)` from `reducedMotion.ts`. It returns `null` when motion is reduced, so then go straight to the end state. Wait `HOVER_INTENT_MS` before a hover opens something. Show a short answer, such as "Copied" or "Saved", for `ACK_MS`.
- Reduced motion is handled globally. Never write an inline `animation` that bypasses it.

## Optimistic paint

Paint a write before it is confirmed only when the guess is safe and a rollback would show. These wait for their answer: link create and reset, invites, Protect and the passphrase, app approval, anything that grants access (including rejoining a share), and agent-run starts. Removals and End show at once and reverse through the relay receipt.
