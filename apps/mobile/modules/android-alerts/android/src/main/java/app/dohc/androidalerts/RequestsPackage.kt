package app.dohc.androidalerts

import android.app.Application
import android.content.Context
import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package
import java.io.File
import kotlin.concurrent.thread
import okhttp3.Dispatcher

// OkHttp runs 5 requests at once to a host, over HTTP/2 too, and the ones the server holds open for news take up to 4
// of them. A launch has 8 running when nothing makes them wait. The server's own limits still apply.
private const val REQUESTS_PER_HOST = 16

/**
 * Lets more of the app's requests run at once, and keeps no HTTP cache. Expo finds this class by its file's name and
 * starts it with the app.
 */
class RequestsPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context) =
    listOf(object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        // React Native's own client, except for the limit, and without a cache: the app saves what it keeps itself, so
        // it can clear all of it as a sign-in ends. Each caller gets a new client, since a client holds its caller's
        // cookies.
        OkHttpClientProvider.setOkHttpClientFactory {
          OkHttpClientProvider.createClientBuilder()
            .dispatcher(Dispatcher().apply { maxRequestsPerHost = REQUESTS_PER_HOST })
            .build()
        }
        // Earlier versions had a cache. A start that ends before this is done leaves the rest to the next one.
        thread { File(application.cacheDir, "http-cache").deleteRecursively() }
      }
    })
}
