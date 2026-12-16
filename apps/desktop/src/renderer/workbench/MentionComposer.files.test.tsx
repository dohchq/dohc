// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { MentionComposer, type AddMessageFiles } from "./MentionComposer";

function Harness(props: {
  onAddFiles?: AddMessageFiles;
  composerId?: string;
  initial?: string;
  composerKey?: string;
  onSend?: () => void;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <>
      <output data-testid="draft">{value}</output>
      <MentionComposer
        key={props.composerKey}
        testIdPrefix="chats"
        composerId={props.composerId ?? "chats-composer"}
        value={value}
        sending={false}
        placeholder="Write a message…"
        sendLabel="Send message"
        candidates={[]}
        onAddFiles={props.onAddFiles}
        onChange={setValue}
        onSend={props.onSend ?? (() => {})}
      />
    </>
  );
}

const draft = () => screen.getByTestId("draft").textContent;
const added = () =>
  screen.queryAllByTestId("chats-added-file").map((tile) => tile.getAttribute("data-path"));

function transfer(files: File[], text = ""): DataTransfer {
  return {
    files,
    types: ["Files"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
    dropEffect: "none",
  } as unknown as DataTransfer;
}

const picture = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MentionComposer files", () => {
  it("shows pasted files above the words, and holds Send while they save", async () => {
    const onSend = vi.fn();
    const saving = deferred();
    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      await saving.promise;
      link(["team/image-1.png", "team/My notes.pdf"]);
    });
    render(<Harness onAddFiles={onAddFiles} onSend={onSend} />);
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-composer");
    await userEvent.type(composer, "look at this");

    fireEvent.paste(composer, { clipboardData: transfer([picture]) });

    expect(onAddFiles).toHaveBeenCalledWith(expect.any(Function), [picture]);
    expect(screen.getByTestId("chats-adding-files")).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>("chats-send").disabled).toBe(true);
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.submit(composer.closest("form")!);
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {
      saving.resolve();
      await saving.promise;
    });
    expect(composer.value).toBe("look at this");
    expect(added()).toEqual(["team/image-1.png", "team/My notes.pdf"]);
    expect(draft()).toBe("look at this\n@[team/image-1.png] @[team/My notes.pdf]");
    expect(screen.queryByTestId("chats-adding-files")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("chats-send").disabled).toBe(false);
  });

  it("links dropped files", async () => {
    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      link(["clip.mp4"]);
    });
    render(<Harness onAddFiles={onAddFiles} />);
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-composer");
    const form = composer.closest("form")!;
    const video = new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" });

    fireEvent.dragOver(form, { dataTransfer: transfer([video]) });
    expect(form.dataset.dropping).toBe("true");
    await act(async () => {
      fireEvent.drop(form, { dataTransfer: transfer([video]) });
    });

    expect(onAddFiles).toHaveBeenCalledWith(expect.any(Function), [video]);
    expect(form.dataset.dropping).toBeUndefined();
    expect(composer.value).toBe("");
    expect(added()).toEqual(["clip.mp4"]);
  });

  it("offers Add files in + only where files can be added, and opens the picker", async () => {
    const { unmount } = render(<Harness />);
    expect(screen.queryByTestId("chats-add")).toBeNull();
    unmount();

    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      link(["notes.txt"]);
    });
    render(<Harness onAddFiles={onAddFiles} />);
    await userEvent.click(screen.getByTestId("chats-add"));
    await userEvent.click(await screen.findByTestId("chats-add-files"));

    expect(onAddFiles).toHaveBeenCalledWith(expect.any(Function), undefined);
    expect(added()).toEqual(["notes.txt"]);
  });

  it("links nothing from a retry that ends after the message was sent", async () => {
    const onSend = vi.fn();
    let retryLink: Parameters<AddMessageFiles>[0] | null = null;
    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      retryLink = link;
    });
    render(<Harness onAddFiles={onAddFiles} onSend={onSend} />);
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-composer");
    await userEvent.type(composer, "hi");
    await act(async () => {
      fireEvent.paste(composer, { clipboardData: transfer([picture]) });
    });

    fireEvent.keyDown(composer, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    act(() => {
      retryLink!(["team/late.png"]);
    });

    expect(composer.value).toBe("hi");
  });

  it("links nothing into another chat's box", async () => {
    const saving = deferred();
    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      await saving.promise;
      link(["team/image-1.png"]);
    });
    const { rerender } = render(<Harness onAddFiles={onAddFiles} />);
    fireEvent.paste(screen.getByTestId("chats-composer"), {
      clipboardData: transfer([picture]),
    });

    rerender(<Harness onAddFiles={onAddFiles} composerId="chats-other" />);
    await act(async () => {
      saving.resolve();
      await saving.promise;
    });

    expect(screen.getByTestId<HTMLTextAreaElement>("chats-composer").value).toBe("");
    expect(screen.queryByTestId("chats-adding-files")).toBeNull();
  });

  it("links at most 20 files in a message and says how many it left out", async () => {
    let unlinked = -1;
    const onAddFiles = vi.fn<AddMessageFiles>(async (link) => {
      unlinked = link(["c.png", "d.png", "e.png"]);
    });
    const initial = Array.from({ length: 18 }, (_, index) => `@[f${index}.md]`).join(" ");
    render(<Harness onAddFiles={onAddFiles} initial={`${initial} `} />);
    await act(async () => {
      fireEvent.paste(screen.getByTestId("chats-composer"), {
        clipboardData: transfer([picture]),
      });
    });

    expect(added()).toEqual(["c.png", "d.png"]);
    expect(draft()).not.toContain("e.png");
    expect(unlinked).toBe(1);
  });

  describe("in a chat that saves copies into a folder", () => {
    function chatAdder(paths: string[]) {
      const add = vi.fn(async (link: (paths: readonly string[]) => number) => {
        link(paths);
      });
      return { onAddFiles: Object.assign(add, { into: "team" }), add };
    }

    it("shows Attach files and says where the copy goes before the picker opens", async () => {
      const { onAddFiles, add } = chatAdder(["team/clip.mp4"]);
      render(<Harness onAddFiles={onAddFiles} />);

      await userEvent.click(screen.getByTestId("chats-attach"));
      const choose = await screen.findByTestId("chats-attach-choose");
      expect(choose.textContent).toContain("Saves a copy in team/");
      expect(screen.getByTestId("chats-attach-note").textContent).toContain(
        "Anyone who can open team/ can see the copy.",
      );
      expect(add).not.toHaveBeenCalled();

      await userEvent.click(choose);
      expect(add).toHaveBeenCalledWith(expect.any(Function), undefined);
      expect(added()).toEqual(["team/clip.mp4"]);
      expect(screen.getByTestId("chats-added-file").dataset.look).toBe("video");
    });

    it("keeps Add files out of + once Attach files is on the bar", async () => {
      const { onAddFiles } = chatAdder([]);
      render(<Harness onAddFiles={onAddFiles} />);
      expect(screen.queryByTestId("chats-add")).toBeNull();
    });

    it("names the folder while files are dragged over the box", () => {
      const { onAddFiles } = chatAdder([]);
      render(<Harness onAddFiles={onAddFiles} />);
      const form = screen.getByTestId("chats-composer").closest("form")!;
      const video = new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" });

      fireEvent.dragOver(form, { dataTransfer: transfer([video]) });
      expect(screen.getByTestId("chats-drop-hint").textContent).toContain(
        "Drop to save a copy in team/",
      );
      fireEvent.drop(form, { dataTransfer: transfer([video]) });
      expect(screen.queryByTestId("chats-drop-hint")).toBeNull();
    });

    it("removes video and document links without disturbing the draft", async () => {
      const { onAddFiles } = chatAdder(["team/clip.mp4", "team/notes.pdf"]);
      render(<Harness onAddFiles={onAddFiles} initial="hi" />);
      await act(async () => {
        fireEvent.drop(screen.getByTestId("chats-composer").closest("form")!, {
          dataTransfer: transfer([picture]),
        });
      });
      expect(added()).toEqual(["team/clip.mp4", "team/notes.pdf"]);

      const [clip, notes] = screen.getAllByTestId("chats-added-file-remove");
      await userEvent.click(clip!);
      expect(added()).toEqual(["team/notes.pdf"]);

      await userEvent.click(notes!);
      expect(added()).toEqual([]);
      expect(draft()).toBe("hi");
    });
  });
});
