import { useEffect, useEffectEvent, useState, type RefObject } from "react";

export function useOutsidePress(
  active: boolean,
  ref: RefObject<Element | null>,
  close: () => void,
) {
  const dismiss = useEffectEvent((event: PointerEvent) => {
    if (event.target instanceof Node && ref.current?.contains(event.target)) return;
    close();
  });
  useEffect(() => {
    if (!active) return;
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [active]);
}

export function useSize<T extends HTMLElement>() {
  const [element, ref] = useState<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((current) =>
        current.width === Math.round(width) && current.height === Math.round(height)
          ? current
          : { width: Math.round(width), height: Math.round(height) },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [ref, size] as const;
}
