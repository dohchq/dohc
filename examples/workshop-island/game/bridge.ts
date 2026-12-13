import type { Island } from "./progress.ts";
import type { Thing } from "./types.ts";
import { isTaughtWord, kindOf, type World } from "./world.ts";

// After first light, the island points from the player's own record to a list of their own: a Collection like
// Things, made in dohc, with a form to fill it in. Nothing here writes or sends. The player reads the request, then
// copies it or presses Ask Tock.

// The record in the lamp: the light the player wrote, or whatever they've turned it into since.
export function lampRecord(things: readonly Thing[]): Thing | undefined {
  return things.find((thing) => thing.where === "lamp");
}

// Another light for the lamp's record, so a change of Word in Things keeps the lamp lit.
export function anotherLight(
  lights: readonly string[],
  world: World,
  word: string,
): string | undefined {
  const name = kindOf(world, word).name;
  return lights.find((light) => kindOf(world, light).name !== name);
}

// The words the player taught the island in world.json, in the order they added them.
export function taughtWords(world: World): string[] {
  return [...world.words.keys()].filter((word) => isTaughtWord(world, word));
}

// The keeper's line for a player who comes back past first light to words they taught. It names as many as fit in
// one line, and says nothing when there are none.
export function welcomeBack(island: Island): string | null {
  if (island.current < 2) return null;
  const named: string[] = [];
  const line = (words: readonly string[]) =>
    `Welcome back! The island still knows ${words
      .map((word) => `"${word}"`)
      .join(", ")
      .replace(/, ([^,]*)$/, " and $1")}.`;
  for (const word of taughtWords(island.world))
    if (line([...named, word]).length < 90) named.push(word);
  return named.length ? line(named) : null;
}

const JOB_MAX = 80;
// What the player keeps track of, as one plain line an agent's message can take.
export function jobOf(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, JOB_MAX)
    .trim();
}

// The request the player reviews before copying it or handing it to Tock: their own list, as a Collection they
// approve, and a form that adds to it.
export function listRequest(job: string): string {
  const what = jobOf(job);
  return [
    what
      ? `Help me keep a list of ${what} in dohc.`
      : "Ask me what I keep track of, then help me keep it as a list in dohc.",
    "Suggest a name and a few fields, and wait for my OK.",
    "Then make a new Data Collection with dohc dataset create.",
    "Use dohc dataset createForm to make a form that can add answers without reading the list.",
    "Show me where to review it. Don't publish, share or change anything else.",
  ].join(" ");
}

// Said once the request is in the agent's chat. The agent has only been asked.
export const LIST_SENT = "Your request is in your agent's chat. See what it suggests there.";
