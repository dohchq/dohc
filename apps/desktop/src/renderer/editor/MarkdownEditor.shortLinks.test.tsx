// @vitest-environment jsdom
import { createElement, createRef } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ResizeObserverStub, stubEditorFrames } from "../layout.testSupport";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  stubEditorFrames(0);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("saves a file with its short links spelled as the file spelled them", async () => {
  const ref = createRef<MarkdownEditorHandle>();
  render(
    createElement(MarkdownEditor, {
      ref,
      value: "See https://a.example, <b@c.example> and www.d.example now\n",
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/links.md",
      knownFiles: [],
    }),
  );
  await screen.findByTestId("markdown-editor");

  expect(ref.current?.getMarkdown()).toBe(
    "See https://a.example, <b@c.example> and www.d.example now",
  );
});
