import { expect, it, vi } from "vitest";
import { createGroup } from "./groupCreate";

const existing = {
  id: "existing",
  workspaceId: "ws",
  name: "Project",
  slug: "project",
  kind: "channel",
  type: "both",
  purpose: "",
  createdAtMs: 1,
  updatedAtMs: 1,
} as const;

it.each([
  ["My agent notes", "kept for agent chats"],
  ["Project", "already exists"],
  ["!!!", "at least one letter or number"],
  ["x".repeat(81), "1 to 80 characters"],
])("refuses %s before making the requested folder", async (name, reason) => {
  const ensureFolder = vi.fn(async () => {});
  const createChannel = vi.fn(async () => {
    throw new Error(
      name === "Project" || name === "My agent notes" ? "channel-exists" : "invalid-channel-name",
    );
  });
  const findChannelBySlug = vi.fn(async ({ slug }: { slug: string }) =>
    slug === existing.slug ? existing : null,
  );
  await expect(
    createGroup({ createChannel, findChannelBySlug }, ensureFolder, {
      workspaceId: "ws",
      name,
      folderPath: "New folder",
    }),
  ).rejects.toThrow(reason);
  expect(ensureFolder).not.toHaveBeenCalled();
  expect(createChannel).not.toHaveBeenCalled();
});

it("gives a new group its folder before publishing it", async () => {
  const ensureFolder = vi.fn(async () => {});
  const createChannel = vi.fn(async () => existing);
  const findChannelBySlug = vi.fn(async () => null);
  await createGroup({ createChannel, findChannelBySlug }, ensureFolder, {
    workspaceId: "ws",
    name: "Project",
  });
  expect(ensureFolder).toHaveBeenCalledWith("project");
  expect(ensureFolder).toHaveBeenCalledBefore(createChannel);
});
