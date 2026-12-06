export type OpenIn = "default" | "tab";

type MouseButtonEvent = Pick<MouseEvent, "button" | "preventDefault" | "stopPropagation">;

export function onMiddleMouseDown(event: MouseButtonEvent): void {
  if (event.button === 1) event.preventDefault();
}

export function onMiddleAuxClick<Event extends MouseButtonEvent>(action: (event: Event) => void) {
  return (event: Event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    action(event);
  };
}

export function middleClick<Event extends MouseButtonEvent>(action?: (event: Event) => void) {
  return action ? { onMouseDown: onMiddleMouseDown, onAuxClick: onMiddleAuxClick(action) } : {};
}
