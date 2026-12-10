import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";

/**
 * A Markdown file's frontmatter block as written, and the body after it. A
 * block that does not read but looks like properties is still the block, so
 * it never renders as Markdown.
 */
export function splitFrontmatter(markdown: string): { block: string; body: string } {
  const block = leadingFrontmatter(markdown)?.text ?? "";
  return { block, body: markdown.slice(block.length) };
}

// The viewer has no property form, so the block shows exactly as written:
// every comment, anchor, and key an agent reading the file receives.
// The share link page keeps it closed until asked for (`collapsed`), so the page starts with its text.
export function PropertiesAsWritten({
  block,
  collapsed = false,
}: {
  block: string;
  collapsed?: boolean;
}) {
  const text = block.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return null;
  const written = (
    <pre>
      <code>{text}</code>
    </pre>
  );
  return (
    <section className="markdown properties" aria-label="Properties">
      {collapsed ? (
        <details>
          <summary>Properties</summary>
          {written}
        </details>
      ) : (
        <>
          <p className="section-label">Properties</p>
          {written}
        </>
      )}
    </section>
  );
}
