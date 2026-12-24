import ExpoModulesCore

public final class SharedFolderModule: Module {
  private let folder = SharedFolder()

  public func definition() -> ModuleDefinition {
    Name("SharedFolder")
    Constant("available") { folder != nil }
    AsyncFunction("publish") { (generation: String?, room: Int, imported: [String]) in
      try awake { try $0.publish(generation, room: room, imported: imported) }
    }
    AsyncFunction("files") { () -> [[String: Any?]] in
      try awake { folder in
        try folder.all().map { id, share in
          ["id": id, "generation": share?.generation, "text": share?.text ?? "", "title": share?.title ?? ""]
        }
      }
    }
    AsyncFunction("remove") { (ids: [String]) in
      try awake { try $0.remove(ids) }
    }
  }

  /// iOS ends an app it suspends while it holds a lock in an app group, so this asks for the moment it takes.
  private func awake<T>(_ body: (SharedFolder) throws -> T) throws -> T {
    guard let folder else {
      throw Exception(name: "SharedFolderMissing", description: "This build has no share extension.", code: "ERR_SHARED_FOLDER")
    }
    let time = BackgroundTime()
    defer { DispatchQueue.main.async { time.end() } }
    return try body(folder)
  }
}

/// A background task, begun and ended on the main thread, where iOS also says its time is up.
private final class BackgroundTime {
  private var task = UIBackgroundTaskIdentifier.invalid

  init() {
    DispatchQueue.main.sync {
      task = UIApplication.shared.beginBackgroundTask(withName: "dohc-shares") { self.end() }
    }
  }

  func end() {
    if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
    task = .invalid
  }
}
