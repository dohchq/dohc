import { type NativeModule, requireOptionalNativeModule } from "expo";
import type { SharedItem } from "../../src/home/sharedText";

// Besides capture, this module turns off iOS's network cache as the app starts, with nothing to call from here
// (NetworkCacheSubscriber.swift). It shares this module because that is where the app listens for its start.

declare class SharedTextModule extends NativeModule<{ onShared(): void }> {
  /** Names the sign-in by number, 0 for signed out, and answers what waits for it, oldest first. */
  follow(session: number): readonly SharedItem[];
  remove(id: string): void;
}

/** Text another app shared on Android. Null on iOS. */
export const SharedText = requireOptionalNativeModule<SharedTextModule>("SharedText");

declare class CaptureCameraModule extends NativeModule {
  readonly available: boolean;
}

/** False on an Apple device with no camera. Android's camera app answers for itself. */
export const hasCamera =
  requireOptionalNativeModule<CaptureCameraModule>("CaptureCamera")?.available ?? true;
