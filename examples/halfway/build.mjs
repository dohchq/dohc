import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startHalfway } from "./halfway.mjs";

// This same envelope is used for the first card and every reply. Only the inert
// template and the original program travel again. Never serialize the live editor.
function envelope(template, program, policy, half) {
  const data = JSON.stringify(half).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meet me halfway</title>
</head>
<body>
<noscript>Open this file in a browser with JavaScript enabled to make a postcard.</noscript>
<template id="paper">${template}</template>
<script id="half" type="application/json">${data}</script>
<script>${program}</script>
</body>
</html>\n`;
}

export function buildHalfway() {
  const read = (path) =>
    readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const art = (name) =>
    "data:image/svg+xml;base64," +
    Buffer.from(read(`../after-dark/${name}.svg`)).toString("base64");
  const style = read("card.css");
  const template = read("card.html")
    .replace("{{license}}", read("../LICENSE"))
    .replace("{{style}}", style)
    .replace("{{midnight}}", art("02 Midnight"))
    .replace("{{sunrise}}", art("03 Sunrise"));
  // The envelope function itself contains closing tags inside a string.
  const program = `(${startHalfway})(${envelope});`
    .replaceAll("\r\n", "\n")
    .replaceAll("</script", "<\\/script");
  const hash = (source) => createHash("sha256").update(source).digest("base64");
  const policy = `default-src 'none'; script-src 'sha256-${hash(program)}'; style-src 'sha256-${hash(style)}'; img-src data:; base-uri 'none'; form-action 'none'`;
  return envelope(template, program, policy, null);
}

if (import.meta.main) {
  const dir = new URL("../../.agent-artifacts/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  const path = fileURLToPath(new URL("halfway.html", dir));
  writeFileSync(path, buildHalfway());
  console.log(path);
}
