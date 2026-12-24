import type { DohcDesktopBridge } from "../../ipc/bridgeContract";

type ListedCollection = Extract<
  Awaited<ReturnType<DohcDesktopBridge["dataset"]>>,
  { kind: "list" }
>["datasets"][number];

/** What the server says a list gives this person, to compare two answers. Where its file is says nothing of that. */
export function listGrant(list: ListedCollection): string {
  const {
    datasetPath: _path,
    datasetAddressStatus: _status,
    datasetPaths: _paths,
    ...given
  } = list;
  return JSON.stringify(given);
}
