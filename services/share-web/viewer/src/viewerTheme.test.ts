import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const PAGES = [
  "./namedRecipient.css",
  "./namedChat.css",
  "./LinkEntry.css",
  "./join.css",
  "./workspace.css",
];
const defined = (block: string) =>
  [...block.matchAll(/(--viewer-[a-z0-9-]+):/g)].map((match) => match[1]).sort();

it("draws every viewer color from one token set with a dark value for each", () => {
  const styles = read("./styles.css");
  const light = /^:root \{([^}]*)\}/m.exec(styles)?.[1] ?? "";
  const dark =
    /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}\s*\}/.exec(styles)?.[1] ?? "";
  expect(light).toContain("color-scheme: light dark;");
  expect(defined(light).length).toBeGreaterThan(0);
  expect(defined(dark)).toEqual(defined(light));
  const rules = [styles.replace(light, "").replace(dark, ""), ...PAGES.map(read)].join("\n");
  expect(rules.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi)).toBeNull();
  const used = new Set([...rules.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]));
  for (const token of used)
    if (!token!.startsWith("--chat-")) expect(defined(light)).toContain(token);
  for (const page of ["index", "apps", "chat", "edit"])
    expect(read(`../${page}.html`)).toContain('<meta name="color-scheme" content="light dark" />');
});

it("rounds the pages' chrome on the desktop's scale, and every button and field at 6px", () => {
  const scale = new Set(["0", "4px", "6px", "8px", "12px", "999px", "50%"]);
  const css = ["./styles.css", ...PAGES]
    .map(read)
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }))
    .filter(({ selector }) => !/\.markdown|\.ProseMirror/.test(selector));
  for (const { selector, body } of rules) {
    const radius = /border-radius:\s*([^;}]+)/.exec(body)?.[1]?.trim();
    if (radius === undefined) continue;
    for (const corner of radius.split(/\s+/))
      expect(scale, `${selector}: ${radius}`).toContain(corner);
    if (/button|input(?![a-z-])|textarea/.test(selector) && selector !== ".chat-read-only textarea")
      expect(radius, selector).toBe("6px");
  }
});
