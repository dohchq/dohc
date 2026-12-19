// The standing conditions a workspace can be in, such as a drive that cannot
// protect a save. While one holds, Notices shows its one row. Callers declare
// a condition through `NoticeOwner.declare`, which decides whether the row
// toasts, files quietly, or stays away.
export interface ConditionFacts {
  // The drive cannot refuse to replace a file (FAT, exFAT, some shares).
  "drive-no-atomic-placement": true;
  // The share's server, not dohc, decides who can read History.
  "network-share": { platform: NodeJS.Platform };
  // A cloud-synced folder, named when dohc knows the service.
  "cloud-sync-folder": { service: string | null };
  // Recovery copies as [original path, copy path], and the step that shows
  // their folder.
  "kept-files": { paths: readonly (readonly [string, string])[]; openFolder: () => void };
}

export type ConditionKind = keyof ConditionFacts;

// The row a condition files, in the fields of a shell error.
export interface ConditionRow {
  tone?: "warning";
  title?: string;
  message: string;
  details: readonly (readonly [string, string])[];
  action?: { label: string; run: () => void };
}

interface Condition<K extends ConditionKind> {
  row(facts: ConditionFacts[K]): ConditionRow;
  // The person hears it once on this computer, not once each launch.
  oncePerComputer?: true;
  // What this computer remembers telling. Only an item it has not told toasts.
  told?(facts: ConditionFacts[K]): readonly string[];
}

export const CONDITIONS: { [K in ConditionKind]: Condition<K> } = {
  "drive-no-atomic-placement": {
    oncePerComputer: true,
    row: () => ({
      message:
        "This drive cannot protect a file if another program changes it while dohc saves it. Keep this workspace on your computer's main drive to avoid data loss.",
      details: [["Detail", "no-atomic-placement"]],
    }),
  },
  // On Windows, History is as private as the folder that holds it, and a
  // user's own folder is the one private by default. On a Mac or Linux
  // computer, the engine makes History private on this computer's own disk.
  "network-share": {
    oncePerComputer: true,
    row: ({ platform }) => ({
      tone: "warning",
      title: "This workspace is on a network share",
      message: `Anyone who can read this network share can read its History, including deleted text. To keep History private, move the workspace ${
        platform === "win32" ? "to your user folder on this computer" : "to this computer's drive"
      }.`,
      details: [["Detail", "network-share"]],
    }),
  },
  "cloud-sync-folder": {
    oncePerComputer: true,
    row: ({ service }) => ({
      tone: "warning",
      ...(service
        ? {
            title: `This workspace is inside ${service}`,
            message: `${service} can corrupt your workspace data when syncing across computers. Move this workspace to a local folder outside ${service}.`,
          }
        : {
            title: "This workspace is in a cloud-synced folder",
            message:
              "Cloud sync can corrupt your workspace data across computers. Move this workspace to a local folder outside cloud sync.",
          }),
      details: [
        ["Detail", "cloud-sync-folder"],
        ...(service ? [["Service", service] as const] : []),
      ],
    }),
  },
  "kept-files": {
    told: ({ paths }) => paths.map(([, copy]) => copy),
    row: ({ paths, openFolder }) => ({
      message:
        "dohc kept recovery copies of files. Review the copies in .dohc/engine/displaced inside your workspace folder.",
      details: paths.map(([original, copy]) => [original || "Copy", copy] as const),
      action: { label: "Show recovery folder", run: openFolder },
    }),
  },
};

// What this window told, per workspace and condition: the news last filed,
// and whether the person dismissed it. Module state, because the shell
// remounts on every workspace switch.
export const toldConditions = new Map<string, { news: string; dismissed: boolean }>();

export function forgetConditionsForTests(): void {
  toldConditions.clear();
}
