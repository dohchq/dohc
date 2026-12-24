import Darwin
import Foundation

/// The app group's folder, where the share extension leaves one file per share and the app collects them
/// (src/server/keptShares.ts). plugins/shareExtension.js compiles this file into both.
///
/// `inbox` says whom the extension may keep things for, a random name only the app can tie to an account, and how many
/// files that account has room for. Every change to it, and the extension's whole save, holds one lock, and the save
/// checks that the name is still the one it started with. So a share is never kept under a name that is already gone, or
/// for an account that signed in after the person shared it.
struct SharedFolder {
  static let maxBytes = 256 * 1024

  enum Refusal: Error, Equatable {
    case signedOut
    case tooLong(Int)
    case full
  }

  struct Share: Codable {
    var generation: String
    var text: String
    var title: String
    /// When it was shared, in seconds since 1970.
    var at: Double
  }

  private struct Owner: Decodable {
    var generation: String
  }

  private struct Inbox: Codable {
    var generation: String
    var room: Int
  }

  private let folder: URL
  private var inboxFile: URL { folder.appendingPathComponent("inbox") }
  /// Where a file is written before it is renamed into place. One left here by a process that ended holds text nobody
  /// was told is kept.
  private var aside: URL { folder.appendingPathComponent("aside") }

  /// Null in a build without the app group.
  init?(bundle: Bundle = .main) {
    guard let group = bundle.object(forInfoDictionaryKey: "DohcShareGroup") as? String,
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    else { return nil }
    folder = container.appendingPathComponent("dohc-shares", isDirectory: true)
  }

  /// The name to keep a share under, asked for before anything is read from the other app.
  func generation() throws -> String {
    try locked {
      guard let inbox = inbox() else { throw Refusal.signedOut }
      return inbox.generation
    }
  }

  /// Keeps a share, and returns once it would survive power loss. When it throws, the share is gone again.
  func keep(text: String, title: String, for generation: String) throws {
    let bytes = text.utf8.count + title.utf8.count
    if bytes > Self.maxBytes { throw Refusal.tooLong(bytes) }
    try locked {
      guard let inbox = inbox(), inbox.generation == generation else { throw Refusal.signedOut }
      let waiting = try files().filter {
        let data = try Data(contentsOf: $0)
        return (try? JSONDecoder().decode(Owner.self, from: data).generation) == generation
      }
      if waiting.count >= inbox.room { throw Refusal.full }
      let share = Share(generation: generation, text: text, title: title, at: Date().timeIntervalSince1970)
      let file = folder.appendingPathComponent("\(UUID().uuidString).json")
      do {
        try write(JSONEncoder().encode(share), to: file)
      } catch {
        unlink(file.path)
        try? flushFolder()
        throw error
      }
    }
  }

  /// The room goes first: a crash before the imported files do leaves too little room, never too much.
  func publish(_ generation: String?, room: Int, imported: [String]) throws {
    try locked {
      if let generation {
        try write(JSONEncoder().encode(Inbox(generation: generation, room: room)), to: inboxFile)
        try delete(imported.compactMap(file))
      } else {
        try delete([inboxFile, aside])
      }
    }
  }

  /// Every share by its ID, oldest first. One that can't be decoded has none, but a file that can't be opened fails the
  /// whole read, as before the phone is first unlocked.
  func all() throws -> [(id: String, share: Share?)] {
    try locked {
      try files().map { url in
        let data = try Data(contentsOf: url)
        return (url.deletingPathExtension().lastPathComponent, try? JSONDecoder().decode(Share.self, from: data))
      }
      .sorted { ($0.share?.at ?? 0) < ($1.share?.at ?? 0) }
    }
  }

  func remove(_ ids: [String]) throws {
    try locked {
      try delete(ids.compactMap(file) + [aside])
    }
  }

  /// None when the app has left none, or left one this can't read.
  private func inbox() -> Inbox? {
    try? JSONDecoder().decode(Inbox.self, from: Data(contentsOf: inboxFile))
  }

  /// The file for an ID, which is never a path.
  private func file(_ id: String) -> URL? {
    UUID(uuidString: id) == nil ? nil : folder.appendingPathComponent("\(id).json")
  }

  private func files() throws -> [URL] {
    try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "json" && file($0.deletingPathExtension().lastPathComponent) != nil }
  }

  private func delete(_ files: [URL]) throws {
    for file in files where unlink(file.path) != 0 && errno != ENOENT { throw failure() }
    try flushFolder()
  }

  /// One process at a time. The lock goes with its descriptor, so an extension iOS ends can't leave it held.
  private func locked<T>(_ body: () throws -> T) throws -> T {
    if mkdir(folder.path, 0o700) == 0 {
      try flush(folder.deletingLastPathComponent())
    } else if errno != EEXIST {
      throw failure()
    }
    try FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: folder.path)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var excluded = folder
    try excluded.setResourceValues(values)
    let fd = open(folder.appendingPathComponent("lock").path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw failure() }
    defer { close(fd) }
    while flock(fd, LOCK_EX) != 0 {
      guard errno == EINTR else { throw failure() }
    }
    return try body()
  }

  /// A whole file or none: written aside, flushed, renamed into place, and its folder flushed.
  private func write(_ data: Data, to url: URL) throws {
    let fd = open(aside.path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw failure() }
    do {
      defer { close(fd) }
      try FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: data)
      try flush(fd)
      guard rename(aside.path, url.path) == 0 else { throw failure() }
    } catch {
      unlink(aside.path)
      throw error
    }
    try flushFolder()
  }

  private func flushFolder() throws { try flush(folder) }

  private func flush(_ directory: URL) throws {
    let fd = open(directory.path, O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else { throw failure() }
    defer { close(fd) }
    try flush(fd)
  }

  /// F_FULLFSYNC also flushes the drive's cache, as DurableFileModule does.
  private func flush(_ fd: Int32) throws {
    if fcntl(fd, F_FULLFSYNC) != -1 { return }
    guard errno == ENOTSUP || errno == ENOTTY || errno == EINVAL, fsync(fd) == 0 else { throw failure() }
  }

  private func failure() -> Error { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
}
