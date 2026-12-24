import { type NativeModule, requireOptionalNativeModule } from "expo";
import type { SharedItem } from "../../src/home/sharedText";

declare class SharedTextModule extends NativeModule<{ onShared(): void }> {
  /** Names the sign-in by number, 0 for signed out, and answers what waits for it, oldest first. */
  follow(session: number): readonly SharedItem[];
  remove(id: number): void;
}

/** Text another app shared on Android. Null on iOS. */
export const SharedText = requireOptionalNativeModule<SharedTextModule>("SharedText");
