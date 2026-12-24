import ExpoModulesCore
import ExpoNotifications
import UIKit
import UserNotifications

/// The identifier of an alert's Reply action, as src/push/nativeReplies.ios.ts registers it.
private let replyAction = "reply"
private let alertPrefix = "dohc-reply:"
private let onReply = "onReply"
/// iOS lets the app run for about 30 seconds after the reply. The alert shows before that ends.
private let alertAfter: TimeInterval = 27
/// The fields that say which question an alert is about. Nothing else of the alert is kept.
private let kept = ["generation", "workspaceId", "threadId", "messageId"]

/// Keeps the app awake while JavaScript sends a reply typed in an alert. expo-notifications tells iOS the reply is dealt
/// with as soon as it arrives, so without this iOS suspends the app before anything is saved. The "Not sent" alert is
/// scheduled first, so it shows even if the app crashes, is ended, or never runs JavaScript.
final class AlertReplies: NSObject, NotificationDelegate {
  static let shared = AlertReplies()

  private struct Held {
    let text: String
    let data: [String: Any]
    let until: Date
    var task: UIBackgroundTaskIdentifier
  }

  /// iOS delivers a reply on the main queue, and JavaScript asks from its own.
  private let lock = NSLock()
  private var held: [String: Held] = [:]
  /// The replies JavaScript hasn't taken, in the order they came.
  private var untaken: [String] = []
  var changed: (() -> Void)?

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    guard response.actionIdentifier == replyAction, let reply = response as? UNTextInputNotificationResponse else {
      return false
    }
    let id = UUID().uuidString.lowercased()
    let userInfo = response.notification.request.content.userInfo
    var data: [String: Any] = [:]
    for field in kept where userInfo[field] is String || userInfo[field] is NSNumber { data[field] = userInfo[field] }
    let task = UIApplication.shared.beginBackgroundTask(withName: "alert-reply") { [weak self] in self?.sleep(id) }
    let entry = Held(text: reply.userText, data: data, until: Date().addingTimeInterval(alertAfter), task: task)
    lock.withLock {
      held[id] = entry
      untaken.append(id)
    }
    show(id, entry, title: "Not sent", body: nil, after: alertAfter) {}
    changed?()
    // JavaScript takes it from this module. Every other delegate sees a response it ignores.
    return true
  }

  func take() -> [[String: Any]] {
    lock.withLock {
      defer { untaken = [] }
      return untaken.compactMap { id in
        guard let entry = held[id] else { return nil }
        // Its alert has shown already, so it is the person's to send again.
        guard entry.until > Date() else {
          held[id] = nil
          return nil
        }
        return ["id": id, "text": entry.text, "data": entry.data]
      }
    }
  }

  func remaining(_ id: String) -> Double {
    max(0, (lock.withLock { held[id] }?.until.timeIntervalSinceNow ?? 0) * 1000)
  }

  func reword(_ id: String, title: String, body: String?, done: @escaping () -> Void) {
    guard let entry = lock.withLock({ held[id] }), entry.until.timeIntervalSinceNow > 1 else { return done() }
    show(id, entry, title: title, body: body, after: entry.until.timeIntervalSinceNow, done: done)
  }

  func finish(_ id: String, title: String?, body: String?, done: @escaping () -> Void) {
    guard let entry = lock.withLock({ held[id] }) else { return done() }
    let end = {
      self.end(id)
      done()
    }
    guard let title else {
      withdraw([id])
      return end()
    }
    // Takes the place of the one still to show, which stays if iOS refuses this one.
    show(id, entry, title: title, body: body, after: nil, done: end)
  }

  func clear(title: String?, body: String?, done: @escaping () -> Void) {
    let center = UNUserNotificationCenter.current()
    let ids = lock.withLock {
      untaken = []
      return Array(held.keys)
    }
    withdraw(ids)
    // Alerts of replies from an earlier run of the app are iOS's alone.
    center.getPendingNotificationRequests { requests in
      center.removePendingNotificationRequests(withIdentifiers: requests.map(\.identifier).filter { $0.hasPrefix(alertPrefix) })
      center.getDeliveredNotifications { shown in
        center.removeDeliveredNotifications(withIdentifiers: shown.map(\.request.identifier).filter { $0.hasPrefix(alertPrefix) })
        let end = {
          ids.forEach(self.end)
          done()
        }
        guard let title, !ids.isEmpty else { return end() }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body ?? ""
        center.add(UNNotificationRequest(identifier: "dohc-replies-ended", content: content, trigger: nil)) { _ in end() }
      }
    }
  }

  private func show(_ id: String, _ entry: Held, title: String, body: String?, after: TimeInterval?, done: @escaping () -> Void) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body ?? entry.text
    content.userInfo = entry.data.merging(["reply": entry.text, "replyId": id]) { _, own in own }
    let trigger = after.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
    let request = UNNotificationRequest(identifier: alertPrefix + id, content: content, trigger: trigger)
    UNUserNotificationCenter.current().add(request) { _ in
      // Cleared meanwhile, as by a Sign out, whose own withdrawal may have run before iOS had this one.
      if self.lock.withLock({ self.held[id] }) == nil { self.withdraw([id]) }
      done()
    }
  }

  private func withdraw(_ ids: [String]) {
    let identifiers = ids.map { alertPrefix + $0 }
    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: identifiers)
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
  }

  private func end(_ id: String) {
    let ended = lock.withLock { held.removeValue(forKey: id) }
    if let ended { endTask(ended.task) }
  }

  /// iOS is about to suspend the app. The reply stays held, so JavaScript can still end it if the app runs again.
  private func sleep(_ id: String) {
    let task = lock.withLock {
      defer { held[id]?.task = .invalid }
      return held[id]?.task
    }
    if let task { endTask(task) }
  }

  private func endTask(_ task: UIBackgroundTaskIdentifier) {
    guard task != .invalid else { return }
    // iOS expects it ended before its expiration handler returns, which it calls on the main queue.
    if Thread.isMainThread { return UIApplication.shared.endBackgroundTask(task) }
    DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) }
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

struct ReplyAlertRecord: Record {
  @Field var title: String = ""
  @Field var body: String?
}

public final class AlertReplyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AlertReply")
    Events(onReply)

    OnCreate {
      AlertReplies.shared.changed = { [weak self] in self?.sendEvent(onReply, [:]) }
    }

    Function("take") { AlertReplies.shared.take() }

    Function("remaining") { (id: String) -> Double in AlertReplies.shared.remaining(id) }

    AsyncFunction("reword") { (id: String, alert: ReplyAlertRecord, promise: Promise) in
      AlertReplies.shared.reword(id, title: alert.title, body: alert.body) { promise.resolve() }
    }

    AsyncFunction("finish") { (id: String, alert: ReplyAlertRecord?, promise: Promise) in
      AlertReplies.shared.finish(id, title: alert?.title, body: alert?.body) { promise.resolve() }
    }

    AsyncFunction("clear") { (alert: ReplyAlertRecord?, promise: Promise) in
      AlertReplies.shared.clear(title: alert?.title, body: alert?.body) { promise.resolve() }
    }
  }
}
