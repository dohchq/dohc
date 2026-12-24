package app.dohc.appwebview

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream
import java.net.URLEncoder
import java.util.Collections
import java.util.WeakHashMap

class AppWebViewModule : Module() {
  private val activeViews = Collections.newSetFromMap(WeakHashMap<AppWebView, Boolean>())

  override fun definition() = ModuleDefinition {
    Name("AppWebView")
    OnActivityEntersBackground {
      for (view in activeViews.toList()) view.pause()
    }
    OnActivityEntersForeground {
      for (view in activeViews.toList()) view.resume()
    }
    View(AppWebView::class) {
      Events("onOpenLink", "onAsk", "onShown", "onEnd")
      Prop("bootstrap") { view: AppWebView, value: String -> view.bootstrap = value }
      Prop("handoff") { view: AppWebView, value: String -> view.handoff = value }
      OnViewDidUpdateProps { view: AppWebView ->
        activeViews.add(view)
        view.start()
      }
      OnViewDestroys { view: AppWebView ->
        activeViews.remove(view)
        view.end()
      }
    }
  }
}

/** A workspace app on Android. It decides here, at once, and refuses by default. What it refuses, and what the app
 * frame's sandbox and the server's policies hold instead: docs/engineering/security-boundaries.md. */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
class AppWebView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  var bootstrap = ""
  var handoff = ""
  private val onOpenLink by EventDispatcher()
  private val onAsk by EventDispatcher()
  private val onShown by EventDispatcher()
  private val onEnd by EventDispatcher()
  private val main = Handler(Looper.getMainLooper())
  private var web: WebView? = null
  private var catcher: WebView? = null
  private var started = false
  private var failed = false
  private var shown = false

  init {
    val view = WebView(context)
    view.settings.apply {
      javaScriptEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      setGeolocationEnabled(false)
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      cacheMode = WebSettings.LOAD_NO_CACHE
      useWideViewPort = true
      loadWithOverviewMode = true
      mediaPlaybackRequiresUserGesture = true
      setSupportMultipleWindows(true)
      javaScriptCanOpenWindowsAutomatically = false
    }
    // The screen's own background shows until the bootstrap paints, so dark mode doesn't flash white.
    view.setBackgroundColor(Color.TRANSPARENT)
    CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
    view.webViewClient = object : WebViewClient() {
      // Every load is refused. The bootstrap's own page loading /open-collection or /ended on its host asks the phone
      // to show a table or open the app again, which src/apps/appNavigation.ts reads; the app's sandboxed frame can't
      // load the page.
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        if (request.isForMainFrame && url.scheme == "https" && url.authority == Uri.parse(bootstrap).authority &&
          (url.path == "/open-collection" || url.path == "/ended")
        ) onAsk(mapOf("url" to url.toString()))
        return true
      }

      // A failed main-frame bootstrap would paint Chromium's white error page with the internal URL; end cleanly instead.
      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) fail()
      }

      override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
      ) {
        if (request.isForMainFrame) failed = true
        if (request.isForMainFrame && errorResponse.statusCode >= 500) fail()
      }

      override fun onPageFinished(view: WebView, url: String) {
        if (failed || shown || url != bootstrap) return
        shown = true
        onShown(mapOf<String, Any>())
      }

      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        handler.cancel()
        if (error.url == bootstrap) fail()
      }

      // Android ends dohc itself when a renderer dies and this returns false. The app ends instead.
      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        fail()
        return true
      }
    }
    view.webChromeClient = object : WebChromeClient() {
      override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
        val transport = resultMsg.obj as? WebView.WebViewTransport
        if (!isUserGesture || transport == null) return false
        transport.webView = catcher()
        resultMsg.sendToTarget()
        return true
      }

      override fun onPermissionRequest(request: PermissionRequest) = request.deny()

      override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
        callback.invoke(origin, false, false)
    }
    addView(view, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    web = view
  }

  /** Loads the bootstrap once both props are set. A later render never sends the one-use handoff again. */
  fun start() {
    val view = web ?: return
    if (started || !bootstrap.startsWith("https://") || handoff.isEmpty()) return
    started = true
    view.postUrl(bootstrap, "handoff=${URLEncoder.encode(handoff, "UTF-8")}".toByteArray())
  }

  fun pause() {
    web?.onPause()
  }

  fun resume() {
    web?.onResume()
  }

  private fun fail() {
    if (web == null) return
    end()
    onEnd(mapOf<String, Any>())
  }

  /** Ends the app once, when React removes the view or its renderer is gone. */
  fun end() {
    drop()
    val view = web ?: return
    web = null
    view.stopLoading()
    removeView(view)
    view.destroy()
  }

  /** The window a tap opened: a hidden view that answers every request empty, reports the first address it's sent to,
   * and is gone after that or after a second. One at a time. */
  private fun catcher(): WebView {
    drop()
    val view = WebView(context)
    view.settings.apply {
      javaScriptEnabled = false
      allowFileAccess = false
      allowContentAccess = false
    }
    view.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
        WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        if (view === catcher) {
          onOpenLink(mapOf("url" to request.url.toString()))
          drop()
        }
        return true
      }

      // It shares the app's renderer; returning false here would end dohc too.
      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (view === catcher) drop()
        return true
      }
    }
    catcher = view
    main.postDelayed({ if (catcher === view) drop() }, 1_000)
    return view
  }

  private fun drop() {
    val view = catcher ?: return
    catcher = null
    // Not from inside its own callback.
    main.post { view.destroy() }
  }
}
