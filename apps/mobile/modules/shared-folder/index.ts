import { type NativeModule, requireOptionalNativeModule } from "expo";
import type { ShareFolder } from "../../src/server/keptShares";

declare class SharedFolderModule extends NativeModule {
  /** False in a build without the share extension, which has no app group. */
  readonly available: boolean;
  publish: ShareFolder["publish"];
  files: ShareFolder["files"];
  remove: ShareFolder["remove"];
}

const native = requireOptionalNativeModule<SharedFolderModule>("SharedFolder");

/** The folder the iPhone's share extension writes to, or null where there is no extension. */
export const sharedFolder: ShareFolder | null = native?.available ? native : null;
