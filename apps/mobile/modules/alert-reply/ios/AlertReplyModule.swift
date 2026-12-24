import ExpoModulesCore
import ExpoNotifications
import UIKit
import UserNotifications

/// The identifier of an alert's Reply action, as src/push/nativeReplies.ios.ts registers it.
private let replyAction = "reply"
private let titleKey = "dohc.alertReply.notSentTitle"
/// iOS lets the app run for about 30 seconds after the reply. The alert shows before that ends.
private let notSentAfter: TimeInterval = 27

/// Keeps the app awake while JavaScript sends a reply typed in an alert. expo-notifications tells iOS the reply is dealt
/// with as soon as it arrives, so without this iOS suspends the app before anything is saved. The "Not sent" alert is
/// scheduled first, so it shows even if the app crashes, is ended, or never runs JavaScript.
final class AlertReplies: NSObject, NotificationDelegate {
  static let shared = AlertReplies()

  private struct Held {
    let task: UIBackgroundTaskIdentifier
    let until: Date
  }

  /// iOS delivers a reply on the main queue, and JavaScript asks from its own.
  private let lock = NSLock()
  private var held: [String: Held] = [:]

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    guard response.actionIdentifier == replyAction, let reply = response as? UNTextInputNotificationResponse else {
      return false
    }
    let request = response.notification.request
    let content = UNMutableNotificationContent()
    content.title = UserDefaults.standard.string(forKey: titleKey) ?? "Not sent"
    content.body = reply.userText
    var data = request.content.userInfo
    data["aps"] = nil
    data["reply"] = reply.userText
    content.userInfo = data
    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: notSentAfter, repeats: false)
    UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: alertIdentifier(request.identifier), content: content, trigger: trigger)
    )
    let identifier = request.identifier
    letGo(identifier)
    let task = UIApplication.shared.beginBackgroundTask(withName: "alert-reply") { [weak self] in
      self?.letGo(identifier)
    }
    lock.withLock { held[identifier] = Held(task: task, until: Date().addingTimeInterval(notSentAfter)) }
    // JavaScript takes it from expo-notifications, which delivers it to the other delegates.
    return false
  }

  func remaining(_ identifier: String) -> Double {
    max(0, (lock.withLock { held[identifier] }?.until.timeIntervalSinceNow ?? 0) * 1000)
  }

  func finish(_ identifier: String, instead: UNNotificationContent?, done: @escaping () -> Void) {
    let center = UNUserNotificationCenter.current()
    center.removePendingNotificationRequests(withIdentifiers: [alertIdentifier(identifier)])
    let end = {
      DispatchQueue.main.async {
        self.letGo(identifier)
        done()
      }
    }
    guard let instead else { return end() }
    center.add(UNNotificationRequest(identifier: alertIdentifier(identifier), content: instead, trigger: nil)) { _ in end() }
  }

  private func alertIdentifier(_ identifier: String) -> String { "not-sent:\(identifier)" }

  private func letGo(_ identifier: String) {
    let ended = lock.withLock { held.removeValue(forKey: identifier) }
    guard let ended, ended.task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(ended.task)
  }
}

/// Listens from launch: a reply can start the app, and arrives before JavaScript runs.
public final class AlertReplySubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    NotificationCenterManager.shared.addDelegate(AlertReplies.shared)
    return true
  }
}

struct NotSentAlertRecord: Record {
  @Field var title: String = ""
  @Field var body: String = ""
  @Field var data: [String: Any] = [:]
}

public final class AlertReplyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AlertReply")

    Function("prepare") { (notSentTitle: String) in
      UserDefaults.standard.set(notSentTitle, forKey: titleKey)
    }

    Function("remaining") { (identifier: String) -> Double in
      AlertReplies.shared.remaining(identifier)
    }

    AsyncFunction("finish") { (identifier: String, instead: NotSentAlertRecord?, promise: Promise) in
      let content = instead.map { alert in
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.userInfo = alert.data
        return content
      }
      AlertReplies.shared.finish(identifier, instead: content) { promise.resolve() }
    }.runOnQueue(.main)
  }
}
