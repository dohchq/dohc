import type { VersionFilesOutcome } from "@dohc/workspace-engine-client";

type Files<Kind extends VersionFilesOutcome["kind"]> = Extract<
  VersionFilesOutcome,
  { kind: Kind }
>["files"][number];

/** What was asked for. `created` made the version, then did not switch to it. */
export type VersionFilesChange = "switch" | "create" | "created";

const MB = 1 << 20;

function sizeOf({ byteLength = 0, limitBytes = 0 }: Files<"blocked">["files"][number]): string {
  const limit = String(limitBytes / MB);
  const size = (byteLength / MB).toFixed(1).replace(/\.0$/, "");
  // A size that rounds to the limit shows in bytes.
  return `(${size === limit ? `${byteLength} bytes` : `${size} MB`}, limit ${limit} MB)`;
}

function list(names: readonly string[], count: number): string {
  const more = count - names.length;
  // A name can hold a line break, and would then read as a line of dohc's own.
  const all = names.map((name) => name.replace(/\s+/g, " "));
  if (more > 0) all.push(`${more} more ${more === 1 ? "file" : "files"}`);
  return all.length === 1 ? all[0]! : `${all.slice(0, -1).join(", ")} and ${all.at(-1)!}`;
}

/** Why these files stop a change, a detail that explains it, and what clears it. */
function blockedWords(group: Files<"blocked">, dohc: string) {
  const one = group.count === 1;
  const names = list(
    group.files.map(({ path }) => path),
    group.count,
  );
  const them = one ? "it" : "them";
  switch (group.reason) {
    case "open":
      return {
        why: `another program has ${names} open`,
        fix: `Close the ${one ? "file" : "files"} there`,
      };
    case "denied":
      return {
        why: `${dohc} can't change ${names}`,
        detail: `${one ? "The" : "Each"} file or its folder is read-only, or dohc doesn't have permission.`,
        fix: `Allow changes to ${them}`,
      };
    case "too-large": {
      const each = group.files.map((file) => `${file.path} ${sizeOf(file)}`);
      return {
        why: one
          ? `${names} is too large to save in History ${sizeOf(group.files[0]!)}`
          : `${list(each, group.count)} are too large to save in History`,
        fix: `Move ${them} out of the folder`,
      };
    }
    case "unsaveable":
      return {
        why: `${dohc} can't save ${names} in History`,
        detail: `${one ? "It is" : "Each is"} a link, a folder or not text.`,
        fix: `Move ${them} out of the folder`,
      };
    case "held-change":
      return {
        why: `${names} changed outside dohc and History does not have ${one ? "that change" : "those changes"}`,
        fix: `Run dohc document keep-outside-change <path> to keep ${one ? "it" : "each"} as a copy`,
      };
    case "just-saved":
      return { why: `${names} ${one ? "was" : "were"} just saved` };
    case "unwritten":
      return {
        why: `${dohc} couldn't write ${names}`,
        fix: "Check the disk and the folder's access",
      };
  }
}

function unwrittenWords(group: Files<"unwritten">, to: string, from: string | null) {
  const one = group.count === 1;
  const names = list(
    group.files.map(({ path }) => path),
    group.count,
  );
  const old = from === null ? "the old text" : `${from}'s text`;
  const them = one ? "it" : "them";
  const again = `switch to ${to} again to finish.`;
  switch (group.reason) {
    case "old-text":
      return `couldn't replace ${names}, which still ${one ? "has" : "have"} ${old}. Close any program using ${them}, then ${again}`;
    case "missing":
      return `couldn't write ${names}. Look for a folder in ${one ? "its" : "their"} place, a full disk or missing access, then ${again}`;
    case "new-edit": {
      const edit = one ? "edit" : "edits";
      return `${names} ${one ? "was" : "were"} saved during the switch. ${one ? "It still has" : "They still have"} ${old} with ${one ? "that" : "those"} ${edit}, and dohc may record ${them} in ${to}. To keep the ${edit} in ${from ?? "another version"}, copy ${them} there.`;
    }
  }
}

function others<Group extends { count: number }>(groups: readonly Group[]): number {
  return groups.slice(1).reduce((sum, group) => sum + group.count, 0);
}

/**
 * What an agent is told when files stopped a version change, or stayed behind
 * after it. Files with other reasons are counted, and named once these are
 * clear. `from` is the version that was active, or null when it was `to`.
 */
export function versionFilesWords(
  outcome: VersionFilesOutcome,
  change: VersionFilesChange,
  to: string,
  from: string | null,
): string {
  if (outcome.kind === "blocked") {
    const { why, detail, fix } = blockedWords(
      outcome.files[0]!,
      change === "created" ? "dohc" : "it",
    );
    const start = {
      switch: `dohc didn't switch to ${to}`,
      create: `dohc didn't create ${to}`,
      created: `Created ${to}, but didn't switch to it`,
    }[change];
    const [then, alone] = (
      {
        switch: ["switch again", "Switch again"],
        create: ["create it again", "Create it again"],
        created: ["switch to it", "Switch to it"],
      } as const
    )[change];
    const more = others(outcome.files);
    return [
      `${start} because ${why}.`,
      ...(detail ? [detail] : []),
      ...(more > 0 ? [`${more} other ${more === 1 ? "file" : "files"} also stopped it.`] : []),
      ...(from === null ? [] : [`You're still on ${from}.`]),
      fix ? `${fix}, then ${then}.` : `${alone}.`,
    ].join(" ");
  }
  const group = outcome.files[0]!;
  const more = others(outcome.files);
  const subject = from === null && group.reason !== "new-edit" ? "dohc " : "";
  return [
    ...(change === "created" ? [`Created ${to}.`] : []),
    `${from === null ? `You're on ${to}` : `dohc switched to ${to}`}, but ${subject}${unwrittenWords(group, to, from)}`,
    ...(more > 0
      ? [`${more} other ${more === 1 ? "file was" : "files were"} also not written.`]
      : []),
  ].join(" ");
}
