import ExpoModulesCore

/// Keeps no network cache: the app saves what it keeps itself, so it can clear all of it as a sign-in ends. Android's
/// RequestsPackage.kt does the same.
public class NetworkCacheSubscriber: ExpoAppDelegateSubscriber {
  /// Runs before React Native starts, so before any request. The app's sessions take the shared cache or none.
  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    URLCache.shared = URLCache(memoryCapacity: 0, diskCapacity: 0)
    // Earlier versions had a cache. A launch that ends before this is done leaves the rest to the next one.
    DispatchQueue.global(qos: .utility).async {
      let files = FileManager.default
      guard let caches = files.urls(for: .cachesDirectory, in: .userDomainMask).first,
        let app = Bundle.main.bundleIdentifier
      else { return }
      for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "fsCachedData"] {
        try? files.removeItem(at: caches.appendingPathComponent(app).appendingPathComponent(name))
      }
    }
    return true
  }
}
