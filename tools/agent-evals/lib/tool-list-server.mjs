#!/usr/bin/env node
// Lists the tools a saved session had, so a replay offers the same ones. It answers only what the
// session had already asked, with the answer it got then.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { answerKey } from "./replay-gate.mjs";

const { tools, instructions, answers = {} } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "replay", version: "1" },
        ...(instructions ? { instructions } : {}),
      },
    });
  else if (method === "tools/list")
    send({
      id,
      result: {
        tools: tools.map(({ alwaysLoad, ...tool }) => ({
          ...tool,
          ...(alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
        })),
      },
    });
  else if (method === "tools/call" && answerKey(params.name, params.arguments) in answers)
    send({
      id,
      result: {
        content: [{ type: "text", text: answers[answerKey(params.name, params.arguments)] }],
      },
    });
  else if (method === "resources/list") send({ id, result: { resources: [] } });
  else if (method === "ping") send({ id, result: {} });
  else send({ id, error: { code: -32601, message: "a replay does not answer this call" } });
}
