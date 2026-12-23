import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { fitPhoto } from "./fitPhoto";

export type PhotoSource = "camera" | "library";
export type PickedPhoto =
  | { readonly kind: "photo"; readonly base64: string }
  | { readonly kind: "cancelled" | "camera-off" | "too-large" | "failed" };

/** Deletes a copy the picker or the resizer left in Caches. */
const forget = (uri: string) => {
  try {
    new File(uri).delete();
  } catch {
    // The system clears Caches anyway.
  }
};

/**
 * One photo from the camera or the person's library, drawn again as a JPEG that Incoming takes. Drawing it again also
 * turns a HEIC or a PNG into a JPEG, and leaves out where it was taken and everything else the file said.
 */
export async function pickCapturePhoto(source: PhotoSource): Promise<PickedPhoto> {
  try {
    if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted)
      return { kind: "camera-off" };
    const result = await (source === "camera"
      ? ImagePicker.launchCameraAsync({ mediaTypes: ["images"] })
      : ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          preferredAssetRepresentationMode:
            ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
        }));
    const uri = result.canceled ? undefined : result.assets[0]?.uri;
    if (!uri) return { kind: "cancelled" };
    try {
      const base64 = await fitPhoto(async (width) => {
        const context = ImageManipulator.manipulate(uri);
        if (width !== null) context.resize({ width });
        const image = await context.renderAsync();
        try {
          const saved = await image.saveAsync({
            base64: true,
            compress: 0.8,
            format: SaveFormat.JPEG,
          });
          forget(saved.uri);
          return { base64: saved.base64 ?? "", width: saved.width };
        } finally {
          image.release();
          context.release();
        }
      });
      return base64 === null ? { kind: "too-large" } : { kind: "photo", base64 };
    } finally {
      forget(uri);
    }
  } catch {
    return { kind: "failed" };
  }
}
