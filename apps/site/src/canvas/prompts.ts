// Canvases the gallery's prompts can lead to, when no example in kits.ts shows one.

import type { Seed } from "./content.ts";

/** Each prompt's canvas, by the prompt's heading. */
export const prompts: Record<string, Seed> = {
  "seat-dinner-guests": {
    lists: {
      "Guest list": {
        fields: [
          { name: "Seat", type: "number" },
          { name: "Guest", type: "text" },
          { name: "Eats", type: "text" },
        ],
        rows: [
          [1, "Bea", "Everything"],
          [3, "Noor", "No nuts"],
          [6, "Milo", "Vegetarian"],
        ],
      },
    },
    canvases: [
      {
        id: "supper",
        name: "Supper",
        paper: "Paper",
        arrows: [],
        room: [],
        widgets: [
          {
            id: "plan",
            kind: "app",
            title: "Seating plan",
            box: [0, 0, 640, 377],
            phone: [0, 0, 300, 220],
            image: {
              src: "/shots/seating-plan.webp",
              alt: "A table with three of eight seats taken",
            },
          },
          {
            id: "guests",
            kind: "list",
            list: "Guest list",
            view: "table",
            title: "Guest list",
            box: [0, 407, 330, 233],
            phone: [0, 240, 300, 220],
          },
          {
            id: "host",
            kind: "note",
            title: "Host note",
            box: [360, 407, 280, 233],
            phone: [312, 0, 300, 220],
            lines: [
              "After the pasta",
              "Milo’s cake is next door",
              "Ask Noor for the photo album",
              "Candles are in the blue tin",
            ],
          },
          {
            id: "invitation",
            kind: "app",
            title: "Guest view",
            box: [670, 0, 379, 640],
            phone: [312, 240, 300, 220],
            image: {
              src: "/shots/supper-invitation.webp",
              alt: "The same table for guests, with no names",
            },
          },
        ],
      },
    ],
  },
  "coordinate-coding-agents": {
    lists: {
      Tasks: {
        fields: [
          { name: "Task", type: "text" },
          { name: "Status", type: "select", options: ["Waiting", "Working", "Your check", "Done"] },
          { name: "Owner", type: "text" },
          { name: "Waits for", type: "text" },
          { name: "Check", type: "text" },
        ],
        rows: [
          ["Record what each import adds", "Done", "Codex", "", "Tests pass"],
          ["Undo an import", "Working", "Codex", "", "1,000 rows in 5 seconds"],
          ["Undo button", "Your check", "OpenCode", "", "Try it on a phone"],
          [
            "List the edited rows",
            "Waiting",
            "Claude Code",
            "Sample result",
            "Shows only edited rows",
          ],
          ["Try the whole flow", "Waiting", "You", "Every task", "Import, edit a row, undo"],
        ],
      },
      Later: {
        fields: [
          { name: "Idea", type: "text" },
          { name: "From", type: "text" },
        ],
        rows: [
          ["Undo part of an import", "Support"],
          ["Name each import", "Codex"],
          ["Email a summary", "Sales"],
        ],
      },
    },
    canvases: [
      {
        id: "build",
        name: "Undo import",
        paper: "Mint",
        arrows: [],
        room: [],
        widgets: [
          {
            id: "spec",
            kind: "note",
            title: "Spec",
            box: [0, 0, 280, 600],
            phone: [0, 0, 300, 462],
            html: "<h2>Undo a bulk import</h2><p>People import the wrong file and delete hundreds of rows by hand.</p><h3>Build</h3><ul><li>One button to undo an import</li><li>Keep it for 30 days</li><li>Leave edited rows and list them</li></ul><h3>Not now</h3><ul><li>Undoing part of an import</li></ul>",
          },
          {
            id: "tasks",
            kind: "list",
            list: "Tasks",
            view: "board",
            title: "Tasks",
            box: [310, 0, 820, 300],
            phone: [312, 0, 600, 220],
          },
          {
            id: "handoffs",
            kind: "note",
            title: "Handoffs",
            box: [310, 330, 400, 270],
            phone: [312, 240, 300, 220],
            html: "<h2>Before Claude Code starts</h2><p>Codex shares a sample result with one edited row and one untouched row.</p><h3>Before it ships</h3><p>I import two rows, edit one and undo. Only the edited row stays.</p>",
          },
          {
            id: "later",
            kind: "list",
            list: "Later",
            view: "table",
            title: "Later",
            box: [740, 330, 390, 270],
            phone: [624, 240, 300, 220],
          },
        ],
      },
    ],
  },
  "review-agent-work": {
    lists: {
      Review: {
        fields: [
          { name: "Change", type: "text" },
          { name: "Status", type: "select", options: ["To check", "Needs decision", "Checked"] },
          { name: "Proof", type: "text" },
          { name: "Open question", type: "text" },
          { name: "Checked", type: "date" },
        ],
        rows: [
          ["Edited rows stay", "Checked", "Tried it on two rows", "", "2027-06-10"],
          ["Undo 1,000 rows", "Checked", "Timed it at 3 seconds", "", "2027-06-10"],
          [
            "Undo after 30 days",
            "Needs decision",
            "Read the test",
            "Hide it or say why?",
            "2027-06-11",
          ],
          ["Button on phones", "To check", "Only the agent’s word", "Does it fit?", null],
          ["Two undos at once", "To check", "No test yet", "Which one wins?", null],
        ],
      },
    },
    canvases: [
      {
        id: "review",
        name: "Review",
        paper: "Dusk",
        arrows: [],
        room: [],
        widgets: [
          {
            id: "brief",
            kind: "note",
            title: "Brief",
            box: [0, 0, 280, 570],
            phone: [0, 0, 300, 462],
            html: "<h2>Can we ship undo?</h2><p>I decide on Friday.</p><h3>What passes</h3><ul><li>I tried it, or read the test that proves it</li><li>An agent’s summary doesn’t count</li></ul><h3>Check again</h3><p>After any new push, clear the date and set the change back to To check.</p>",
          },
          {
            id: "list",
            kind: "list",
            list: "Review",
            view: "table",
            title: "Review list",
            box: [310, 0, 820, 300],
            phone: [312, 0, 600, 220],
          },
          {
            id: "board",
            kind: "list",
            list: "Review",
            view: "board",
            title: "Review by status",
            box: [310, 330, 820, 240],
            phone: [312, 240, 600, 220],
          },
        ],
      },
    ],
  },
};
