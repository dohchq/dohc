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
    /// JavaScript has it. Until then the alert alone speaks for it.
    var taken = false
  }

  /// iOS delivers a reply on the main queue, and JavaScript asks from its own. A reply leaves `held` once, whoever ends
  /// it, and from then nothing shows its words again.
  private let lock = NSLock()
  private var held: [String: Held] = [:]
  private var listener: (() -> Void)?

  func onReply(_ listener: @escaping () -> Void) {
    lock.withLock { self.listener = listener }
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    guard response.actionIdentifier == replyAction, let reply = response as? UNTextInputNotificationResponse else {
      return false
    }
    let id = UUID().uuidString.lowercased()
    let userInfo = response.notification.request.content.userInfo
    var data: [String: Any] = [:]
    for field in kept where userInfo[field] is String || userInfo[field] is NSNumber { data[field] = userInfo[field] }
    let task = UIApplication.shared.beginBackgroundTask(withName: "alert-reply") { [weak self] in self?.expire(id) }
    let entry = Held(text: reply.userText, data: data, until: Date().addingTimeInterval(alertAfter), task: task)
    let changed = lock.withLock {
      held[id] = entry
      return listener
    }
    show(id, entry, ReplyAlertRecord(title: "Not sent"), after: alertAfter) { _ in }
    changed?()
    // JavaScript takes it from this module. Every other delegate sees a response it ignores.
    return true
  }

  func take() -> [[String: Any]] {
    var late: [Held] = []
    let replies = lock.withLock {
      held.filter { !$0.value.taken }.sorted { $0.value.until < $1.value.until }.compactMap { id, entry -> [String: Any]? in
        // Its alert has shown already, so it is the person's to send again.
        guard entry.until > Date() else {
          held[id] = nil
          late.append(entry)
          return nil
        }
        held[id]?.taken = true
        return ["id": id, "text": entry.text, "data": entry.data]
      }
    }
    late.forEach { endTask($0.task) }
    return replies
  }

  func remaining(_ id: String) -> Double {
    max(0, (lock.withLock { held[id] }?.until.timeIntervalSinceNow ?? 0) * 1000)
  }

  func reword(_ id: String, _ alert: ReplyAlertRecord, done: @escaping (Bool) -> Void) {
    guard let entry = lock.withLock({ held[id] }) else { return done(false) }
    let after = entry.until.timeIntervalSinceNow
    guard after > 1 else { return done(false) }
    show(id, entry, alert, after: after, done: done)
  }

  func finish(_ id: String, _ alert: ReplyAlertRecord?, done: @escaping () -> Void) {
    guard let entry = lock.withLock({ held[id] }) else { return done() }
    let end = {
      if let ended = self.lock.withLock({ self.held.removeValue(forKey: id) }) { self.endTask(ended.task) }
      done()
    }
    guard let alert else {
      withdraw(id)
      return end()
    }
    // Once it has shown, it says what was true as the app ended, and a second one would only repeat it.
    guard entry.until > Date() else { return end() }
    show(id, entry, alert, after: nil) { shown in
      // iOS shows this one at once and keeps the one still to show, though both have one identifier. That one stays only
      // if iOS refused this one.
      if shown { self.unschedule(id) }
      end()
    }
  }

  func clear(_ alert: ReplyAlertRecord?, done: @escaping () -> Void) {
    let ended = lock.withLock {
      defer { held = [:] }
      return held
    }
    let center = UNUserNotificationCenter.current()
    center.removeAllDeliveredNotifications()
    center.removePendingNotificationRequests(withIdentifiers: ended.keys.map { alertPrefix + $0 })
    // Alerts of replies from an earlier run of the app are iOS's alone.
    center.getPendingNotificationRequests { requests in
      center.removePendingNotificationRequests(withIdentifiers: requests.map(\.identifier).filter { $0.hasPrefix(alertPrefix) })
      let end = {
        ended.values.forEach { self.endTask($0.task) }
        done()
      }
      guard let alert, ended.values.contains(where: { $0.until > Date() }) else { return end() }
      let content = UNMutableNotificationContent()
      content.title = alert.title
      content.body = alert.body ?? ""
      center.add(UNNotificationRequest(identifier: "dohc-replies-ended", content: content, trigger: nil)) { _ in end() }
    }
  }

  /// dohc is open, so the alerts that ask for that have done their work, and those an earlier run left still to show have
  /// none to do. A reply held now ends its own. "Not sent" stays: the person may not open the chat that shows why.
  func opened() {
    let center = UNUserNotificationCenter.current()
    let waiting = { (requests: [UNNotificationRequest]) in
      requests.filter { $0.content.userInfo["replyWaiting"] as? Bool == true }.map(\.identifier)
    }
    center.getDeliveredNotifications { shown in
      center.removeDeliveredNotifications(withIdentifiers: waiting(shown.map(\.request)))
    }
    center.getPendingNotificationRequests { requests in
      let held = self.lock.withLock { Set(self.held.keys.map { alertPrefix + $0 }) }
      center.removePendingNotificationRequests(withIdentifiers: waiting(requests).filter { !held.contains($0) })
    }
  }

  private func show(
    _ id: String, _ entry: Held, _ alert: ReplyAlertRecord, after: TimeInterval?, done: @escaping (Bool) -> Void
  ) {
    let content = UNMutableNotificationContent()
    content.title = alert.title
    // Never the reply's own words: iOS may show them on a locked phone whose owner hides what dohc's alerts say.
    content.body = alert.body ?? (alert.kept ? "" : "Tap to see your reply.")
    // A tap gives back the words of a reply the outbox may not have. One it keeps is in its chat.
    var own: [String: Any] = alert.kept ? ["replyWaiting": alert.waiting] : ["reply": entry.text, "replyId": id]
    own["owner"] = alert.owner
    content.userInfo = entry.data.merging(own) { _, own in own }
    let trigger = after.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
    let request = UNNotificationRequest(identifier: alertPrefix + id, content: content, trigger: trigger)
    UNUserNotificationCenter.current().add(request) { error in
      // Ended meanwhile, as by a Sign out, whose own withdrawal may have run before iOS had this one. One still to show
      // goes alone: the reply may have ended with an alert that shows already.
      let live = self.lock.withLock { self.held[id] != nil }
      if !live {
        if trigger == nil { self.withdraw(id) } else { self.unschedule(id) }
      }
      done(live && error == nil)
    }
  }

  private func unschedule(_ id: String) {
    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [alertPrefix + id])
  }

  private func withdraw(_ id: String) {
    unschedule(id)
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [alertPrefix + id])
  }

  /// iOS is about to suspend the app, after the alert has shown. A reply JavaScript took stays held, to end if it runs
  /// again.
  private func expire(_ id: String) {
    let task = lock.withLock {
      defer {
        if held[id]?.taken == true { held[id]?.task = .invalid } else { held[id] = nil }
      }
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

  public func applicationDidBecomeActive(_ application: UIApplication) {
    AlertReplies.shared.opened()
  }
}

struct ReplyAlertRecord: Record {
  @Field var title: String = ""
  @Field var body: String?
  @Field var kept: Bool = false
  @Field var waiting: Bool = false
  @Field var owner: String?

  init() {}
  init(title: String) { self.title = title }
}

public final class AlertReplyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AlertReply")
    Events(onReply)

    OnCreate {
      AlertReplies.shared.onReply { [weak self] in self?.sendEvent(onReply, [:]) }
    }

    Function("take") { AlertReplies.shared.take() }

    Function("remaining") { (id: String) -> Double in AlertReplies.shared.remaining(id) }

    AsyncFunction("reword") { (id: String, alert: ReplyAlertRecord, promise: Promise) in
      AlertReplies.shared.reword(id, alert) { promise.resolve($0) }
    }

    AsyncFunction("finish") { (id: String, alert: ReplyAlertRecord?, promise: Promise) in
      AlertReplies.shared.finish(id, alert) { promise.resolve() }
    }

    AsyncFunction("clear") { (alert: ReplyAlertRecord?, promise: Promise) in
      AlertReplies.shared.clear(alert) { promise.resolve() }
    }
  }
}
