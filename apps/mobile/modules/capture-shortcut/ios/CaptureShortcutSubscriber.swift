import ExpoModulesCore

/// Opens dohc://capture when a person picks the app icon's shortcut (plugins/captureShortcut.js writes it).
public class CaptureShortcutSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void
  ) {
    guard shortcutItem.type == "app.dohc.mobile.capture", let link = URL(string: "dohc://capture") else {
      completionHandler(false)
      return
    }
    // The way iOS delivers a link. expo-linking keeps it, so a cold launch finds it once JavaScript runs.
    _ = application.delegate?.application?(application, open: link, options: [:])
    completionHandler(true)
  }
}
