import ExpoModulesCore
import UIKit

/// Whether there is a camera to open. The image picker raises an exception where there is none, as in a simulator or on
/// a Mac without one.
public final class CaptureCameraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CaptureCamera")
    Constant("available") { UIImagePickerController.isSourceTypeAvailable(.camera) }
  }
}
