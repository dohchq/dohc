import { escapeHtml } from "@dohc/workspace-core/html";

// A small reading vocabulary, with no HTML, resource or link targets. Keep
// other notation as text. The untouched source is available to a reply.
function inline(text: string): string {
  return escapeHtml(text).replace(
    /`([^`\n]+)`|(!?)\[([^[\]\n]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g,
    (_, code, image, label, strong, emphasis) => {
      if (code) return `<code>${code}</code>`;
      if (image) {
        const alt = label.trim();
        return `<span class="missing">[Image not included${alt ? ` · ${alt}` : ""}]</span>`;
      }
      if (label !== undefined) return label;
      if (strong) return `<strong>${strong}</strong>`;
      return `<em>${emphasis}</em>`;
    },
  );
}

export function prose(markdown: string, title: string): string {
  const lines = markdown.trim().split(/\r\n?|\n/);
  const lead = lines[0]?.match(/^#\s+(.+)/);
  const blocks = [`<h2 dir="auto">${lead ? inline(lead[1]!) : escapeHtml(title)}</h2>`];
  for (let i = lead ? 1 : 0; i < lines.length;) {
    const line = lines[i++]!;
    if (!line.trim()) continue;
    const heading = line.match(/^#{1,6}\s+(.+)/);
    if (heading) {
      blocks.push(`<h3 dir="auto">${inline(heading[1]!)}</h3>`);
    } else if (line.startsWith("```")) {
      const start = i;
      while (i < lines.length && !lines[i]!.startsWith("```")) i++;
      blocks.push(`<pre><code>${escapeHtml(lines.slice(start, i).join("\n"))}</code></pre>`);
      i++;
    } else if (/^[-*+]\s/.test(line)) {
      const items = [line.slice(2)];
      while (/^[-*+]\s/.test(lines[i] ?? "")) items.push(lines[i++]!.slice(2));
      const list = items.map((item) => `<li dir="auto">${inline(item)}</li>`).join("");
      blocks.push(`<ul>${list}</ul>`);
    } else if (/^>\s/.test(line)) {
      blocks.push(`<blockquote dir="auto">${inline(line.slice(2))}</blockquote>`);
    } else if (line === "---") {
      blocks.push("<hr>");
    } else {
      const start = i - 1;
      while (lines[i]?.trim() && !/^(?:#{1,6}\s|[-*+>]\s|```|---$)/.test(lines[i]!)) i++;
      blocks.push(`<p dir="auto">${inline(lines.slice(start, i).join("\n"))}</p>`);
    }
  }
  return blocks.join("");
}
