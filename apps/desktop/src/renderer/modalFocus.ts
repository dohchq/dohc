import { focusedElementIn } from "./ui/focusedElement";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), details > summary:first-of-type, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

// Toasts sit above every dialog. F6 moves focus from the dialog to its toasts
// and back, and Tab cycles within whichever of the two holds focus, so focus
// never reaches the workbench behind the dialog. Notices opens above every
// dialog too, and Tab cycles within it the same way.
const TOASTS_SELECTOR = "[data-dohc-toasts]";
const NOTICES_SELECTOR = "[data-focus-surface='notices']";

function regionAboveDialogs(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>(`${TOASTS_SELECTOR}, ${NOTICES_SELECTOR}`) ?? null;
}

// Where F6 left each dialog, so F6 or Escape from a toast goes back there,
// and the dialog it left last, which need not be an Overlay: the page icon
// picker is a bare dialog with its own trap.
const leftAt = new WeakMap<HTMLElement, HTMLElement>();
let leftLast: WeakRef<HTMLElement> | null = null;

export function trapModalTabKey(event: KeyboardEvent, dialog: HTMLElement | null): void {
  if (event.key !== "Tab" || !dialog) return;
  const container = regionAboveDialogs(focusedElementIn(dialog)) ?? dialog;
  const focusable = modalFocusableElements(container);
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    event.preventDefault();
    dialog.focus();
    return;
  }

  const active = focusedElementIn(dialog);
  const boundary = event.shiftKey ? first : last;
  const direction = event.shiftKey
    ? Node.DOCUMENT_POSITION_PRECEDING
    : Node.DOCUMENT_POSITION_FOLLOWING;
  if (
    !active ||
    !container.contains(active) ||
    !(active.compareDocumentPosition(boundary) & direction)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

// Moves focus between a dialog and the toasts above it, and answers whether it
// did. Escape in a toast goes back too, so it never closes the dialog. Escape
// in Notices is left to Notices, which closes and hands focus back.
export function switchModalRegion(event: KeyboardEvent, dialog: HTMLElement | null): boolean {
  if (!dialog || (event.key !== "F6" && event.key !== "Escape")) return false;
  const active = focusedElementIn(dialog);
  const region = regionAboveDialogs(active);
  if (region?.matches(NOTICES_SELECTOR) && event.key === "Escape") return true;
  if (region) {
    event.preventDefault();
    event.stopPropagation();
    const back = leftAt.get(dialog);
    (back?.isConnected && dialog.contains(back) ? back : dialog).focus();
    return true;
  }
  if (event.key !== "F6") return false;
  const controls = [...document.querySelectorAll<HTMLElement>(TOASTS_SELECTOR)].flatMap(
    modalFocusableElements,
  );
  const first = controls[0]?.closest(`${TOASTS_SELECTOR} > *`);
  const toast =
    controls.find(
      (control) =>
        control.closest(`${TOASTS_SELECTOR} > *`) === first &&
        control.closest("[data-toast-actions]"),
    ) ?? controls[0];
  if (!toast) return false;
  // Stopped here, so a dialog inside this one, with a handler of its own,
  // does not read the same key as a way back from the toast.
  event.preventDefault();
  event.stopPropagation();
  if (active instanceof HTMLElement && dialog.contains(active)) leftAt.set(dialog, active);
  leftLast = new WeakRef(dialog);
  toast.focus();
  return true;
}

export function modalFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => {
    if (
      element.closest('[hidden], [aria-hidden="true"], [inert]') !== null ||
      element.matches(':disabled, input[type="hidden"]') ||
      (element.hasAttribute("tabindex") && element.tabIndex < 0)
    )
      return false;
    // Closed details expose only their first summary, including when nested.
    for (
      let details = element.closest("details:not([open])");
      details;
      details = details.parentElement?.closest("details:not([open])") ?? null
    ) {
      if (!details.querySelector(":scope > summary")?.contains(element)) return false;
    }
    return true;
  });
}

// Excalidraw marks the color rows in its side panel as modal dialogs, though
// they block nothing and stay on screen while someone draws.
export const NOT_COLOR_ROW = ":not(.excalidraw .color-picker-container)";
export const MODAL_SELECTOR = `[aria-modal='true']${NOT_COLOR_ROW}`;
const BLOCKING_MODAL_SELECTOR = `${MODAL_SELECTOR}, [data-dohc-modal='true']`;

export function hasBlockingModal() {
  return document.querySelector(BLOCKING_MODAL_SELECTOR) !== null;
}

export function topModalPanel(): HTMLElement | null {
  const panels = document.querySelectorAll<HTMLElement>(
    "[data-dohc-modal='true'] > [data-focus-surface='dialog']",
  );
  return panels[panels.length - 1] ?? null;
}

// Where focus goes back to from a toast: the control F6 left from in the
// Overlay on top, or else that Overlay's panel. With no Overlay open, the
// bare dialog F6 left last, such as the icon picker, while it is open. An
// Overlay's handler sees F6 first and stops it, so a dialog inside an
// Overlay is reached through the Overlay's panel.
export function modalReturnTarget(): HTMLElement | null {
  const left = leftLast?.deref();
  const dialog = topModalPanel() ?? (left?.isConnected ? left : null);
  if (!dialog) return null;
  const back = leftAt.get(dialog);
  return back?.isConnected && dialog.contains(back) ? back : dialog;
}
