import { CanvasMark, type DrawingElementSummary } from "@dohc/workspace-contracts/drawing";
export const LINEAR = new Set(["arrow", "line", "freedraw"]);

export function summarizeDrawing(
  elements: readonly unknown[],
  points: boolean,
): DrawingElementSummary[] {
  return elements.flatMap((element) => {
    if (!isObject(element) || element.isDeleted === true) return [];
    if (typeof element.id !== "string" || typeof element.type !== "string") return [];
    const summary: DrawingElementSummary = {
      id: element.id,
      type: element.type,
      version: numberOr(element.version) || 1,
      x: numberOr(element.x),
      y: numberOr(element.y),
      width: numberOr(element.width),
      height: numberOr(element.height),
    };
    if (isObject(element.customData) && element.customData.dohc) {
      const mark = CanvasMark.safeParse(element.customData.dohc);
      if (mark.success) summary.canvas = mark.data;
    }
    if (numberOr(element.angle) !== 0) summary.angle = numberOr(element.angle);
    const text = typeof element.originalText === "string" ? element.originalText : element.text;
    if (typeof text === "string") summary.text = text;
    for (const key of ["strokeColor", "backgroundColor"] as const) {
      if (typeof element[key] === "string") summary[key] = element[key];
    }
    for (const key of ["link", "frameId", "containerId"] as const) {
      if (typeof element[key] === "string") summary[key] = element[key];
    }
    for (const key of ["startBinding", "endBinding"] as const) {
      const binding = element[key];
      if (isObject(binding) && typeof binding.elementId === "string")
        summary[key] = { elementId: binding.elementId };
    }
    const groupIds = strings(element.groupIds);
    if (groupIds.length > 0) summary.groupIds = groupIds;
    const bound = Array.isArray(element.boundElements)
      ? element.boundElements.filter(
          (item): item is { id: string; type: string } =>
            isObject(item) && typeof item.id === "string" && typeof item.type === "string",
        )
      : [];
    if (bound.length > 0) summary.boundElements = bound.map(({ id, type }) => ({ id, type }));
    if (Array.isArray(element.points) && LINEAR.has(element.type)) {
      if (points) summary.points = element.points as number[][];
      else summary.pointCount = element.points.length;
    }
    return [summary];
  });
}

export function numberOr(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
