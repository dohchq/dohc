import type { ElementContent } from "hast";

function hastText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(hastText).join("") : "";
}

export function codeSource(node: ElementContent | undefined): string {
  // Remark ends the fence with a newline the editor's block doesn't hold.
  return node ? hastText(node).replace(/\n$/u, "") : "";
}
