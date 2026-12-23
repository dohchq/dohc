import { type NativeModule, requireOptionalNativeModule } from "expo";

declare class SharedTextModule extends NativeModule<{ onShared(): void }> {
  /** The oldest share waiting, once, or null. */
  take(): { readonly text: string; readonly title: string | null } | null;
}

/** Text another app shared on Android. Null on iOS. */
export const SharedText = requireOptionalNativeModule<SharedTextModule>("SharedText");
