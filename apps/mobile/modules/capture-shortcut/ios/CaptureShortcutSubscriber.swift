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
    // expo-linking keeps the link, so a cold launch finds it once JavaScript runs.
    _ = application.delegate?.application?(application, open: link, options: [:])
    // A running app hears links from React Native, which ignores the call above in an app that uses scenes.
    NotificationCenter.default.post(
      name: Notification.Name("RCTOpenURLNotification"), object: self, userInfo: ["url": link.absoluteString])
    completionHandler(true)
  }
}
