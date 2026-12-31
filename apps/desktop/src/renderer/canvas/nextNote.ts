import type { Heading, ListItem, Nodes, Paragraph, PhrasingContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { markdownEditorBody } from "../markdown/frontmatter";
import { basenameOf } from "../path";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();
const wikilink = /!?\[\[([^[\]|\n]+)(?:\|([^[\]\n]*))?\]\]/g;

/** The preview and the new file use the same Markdown, independent of either folder. */
export function nextNote(markdown: string, mode: "carry" | "repeat" = "carry"): string {
  const body = markdownEditorBody(markdown.replace(/^\uFEFF/, ""));
  const source = (node: Nodes) =>
    body.slice(node.position!.start.offset, node.position!.end.offset);

  // Use visible words, never destinations, definitions, HTML or formatting.
  function words(node: PhrasingContent): string {
    if (node.type === "text") {
      // GFM reads wikilinks as text. Leave escaped brackets literal on the next round.
      if (!node.value.includes("[[")) return node.value;
      const written = new Set(source(node).match(wikilink));
      return node.value.replace(wikilink, (link, target: string, alias?: string) => {
        if (!written.has(link)) return link;
        const extension = link.startsWith("!") ? /\.[^.]+$/ : /\.md$/i;
        return alias || basenameOf(target).replace(extension, "");
      });
    }
    if (node.type === "inlineCode") return node.value;
    if (node.type === "break") return " ";
    if (node.type === "delete") return "";
    if (node.type === "image" || node.type === "imageReference")
      return node.alt?.replace(/<!--[\s\S]*?(?:-->|$)/g, "") ?? "";
    return "children" in node ? node.children.map(words).join("") : "";
  }

  function label(node: Heading | Paragraph) {
    const text = node.children.map(words).join("");
    // A list paragraph can absorb unrelated prose on the following line.
    const title = node.type === "paragraph" ? text.split(/[\r\n]/, 1)[0]! : text;
    // This is a single line already inside a heading or checkbox. Keep
    // ordinary punctuation readable while quoting markup and autolinks.
    return title
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[\\`*_{}[\]<>#|~&@]|:(?=\/\/)|(?<=www)\.|\$(?=.*\$)/gi, "\\$&")
      .replace(/^(?:[-+=]|\d+[.)])(?= |$)/, (prefix) => prefix.slice(0, -1) + "\\" + prefix.at(-1));
  }

  const items = new Map<ListItem, string>();
  let hiddenUntil = 0;
  function select(node: Nodes): boolean {
    // A comment starting mid-line can cross block boundaries. GFM then
    // reads its opener as text and the hidden examples as real tasks.
    if (node.position!.end.offset! <= hiddenUntil) return false;
    if (node.type === "text") {
      if (node.position!.start.offset! < hiddenUntil) return false;
      const at = source(node).search(/(?<!\\)<!--/);
      if (at >= 0) {
        node.value = node.value.split("<!--", 1)[0]!;
        const end = body.indexOf("-->", node.position!.start.offset! + at + 4);
        hiddenUntil = end < 0 ? body.length : end + 3;
      }
    }
    // Only retain a plain bullet if a selected descendant needs it.
    const before = items.size;
    if ("children" in node) node.children = node.children.filter(select);
    if (node.type === "listItem" && (node.checked !== true || mode === "repeat")) {
      const first = node.children[0];
      const open = typeof node.checked === "boolean";
      if (first?.type === "paragraph" && (open || items.size > before)) {
        // GFM reads a checkbox without a label as a plain bullet.
        const title = !open && /^\[[ xX]\]$/.test(source(first).trim()) ? "" : label(first);
        if (title) items.set(node, (open ? "- [ ] " : "- ") + title);
      }
    }
    return true;
  }

  const lines: string[] = [];
  function visit(node: Nodes, indent: string) {
    if (node.type === "heading") {
      const title = label(node);
      if (!title) return;
      const heading = indent + "#".repeat(node.depth) + " " + title;
      if (indent) lines.push(heading);
      else lines.push("", heading, "");
    } else if (
      node.type === "root" ||
      node.type === "blockquote" ||
      node.type === "list" ||
      node.type === "listItem"
    ) {
      const item = node.type === "listItem" && items.get(node);
      if (item) lines.push(indent + item);
      for (const child of node.children) visit(child, item ? indent + "  " : indent);
    }
  }

  const root = parser.parse(body);
  select(root);
  visit(root, "");
  const note = lines
    .join("\n")
    .trim()
    .replace(/\n{3,}/g, "\n\n");
  return note ? note + "\n" : "";
}
