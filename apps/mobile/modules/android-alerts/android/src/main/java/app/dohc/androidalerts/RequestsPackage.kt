package app.dohc.androidalerts

import android.app.Application
import android.content.Context
import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package
import java.io.File
import okhttp3.Cache
import okhttp3.Dispatcher

// OkHttp runs 5 requests at once to a host, over HTTP/2 too, and the ones the server holds open for news take up to 4
// of them. A launch has 8 running when nothing makes them wait. The server's own limits still apply.
private const val REQUESTS_PER_HOST = 16

/** Lets more of the app's requests run at once. Expo finds this class by its file's name and starts it with the app. */
class RequestsPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context) =
    listOf(object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        // React Native's own client, except for the limit. Each caller gets a new one, since a client holds its caller's
        // cookies, but they share a cache, since OkHttp allows one to a folder. Its folder and size are React Native's.
        val cache by lazy { Cache(File(application.cacheDir, "http-cache"), 10L * 1024 * 1024) }
        OkHttpClientProvider.setOkHttpClientFactory {
          OkHttpClientProvider.createClientBuilder()
            .cache(cache)
            .dispatcher(Dispatcher().apply { maxRequestsPerHost = REQUESTS_PER_HOST })
            .build()
        }
      }
    })
}
