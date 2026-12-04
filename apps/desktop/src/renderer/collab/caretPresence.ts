import { relayPresentation } from "../workbench/actorPresentation";

type CaretUser = { name?: unknown; paletteSlot?: unknown };

function caretColor(user: CaretUser): string {
  const hue = typeof user.paletteSlot === "number" ? relayPresentation(user.paletteSlot).hue : null;
  return hue ? `var(--dohc-hue-${hue})` : "var(--dohc-muted)";
}

export function caretRender(user: CaretUser): HTMLElement {
  const color = caretColor(user);
  const caret = document.createElement("span");
  caret.className = "collaboration-carets__caret";
  caret.style.borderColor = color;
  const label = document.createElement("div");
  label.className = "collaboration-carets__label";
  label.style.backgroundColor = color;
  label.textContent = typeof user.name === "string" ? user.name : "";
  caret.append(label);
  return caret;
}

export function caretSelectionRender(user: CaretUser): { nodeName: string; style: string } {
  return {
    nodeName: "span",
    style: `background-color: color-mix(in srgb, ${caretColor(user)} 15%, transparent)`,
  };
}
