package app.dohc.androidalerts

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val GOOGLE_ANSWERS_MS = 20_000L

/** Alerts through Google's push service without a Firebase project. The rules are in Alerts.kt. */
class AndroidAlertsModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val events = object : AlertsListener {
    override fun onAddress(address: String) = sendEvent("onAddress", mapOf("address" to address))

    override fun onTap() = sendEvent("onTap")
  }

  override fun definition() = ModuleDefinition {
    Name("AndroidAlerts")
    Events("onAddress", "onTap")

    OnCreate { Alerts.listener = events }
    OnDestroy {
      if (Alerts.listener === events) Alerts.listener = null
    }
    OnActivityEntersForeground { Alerts.onScreen = true }
    OnActivityEntersBackground { Alerts.onScreen = false }

    Function("hasPlayServices") { Alerts.hasPlayServices(context) }
    Function("allowed") { sound: Boolean? -> Alerts.allowed(context, sound) }
    Function("ticket") { Alerts.ticket() }

    AsyncFunction("register") {
        ticket: Int, owner: String, serverKey: String, reuse: Boolean, promise: Promise ->
      val main = Handler(Looper.getMainLooper())
      val done = object : (Result<String>) -> Unit {
        private var settled = false

        override fun invoke(answer: Result<String>) {
          synchronized(this) {
            if (settled) return
            settled = true
          }
          main.removeCallbacksAndMessages(this)
          answer.fold(promise::resolve) {
            promise.reject(CodedException("ERR_ALERTS_NOT_REGISTERED", it.message ?: "failed", null))
          }
        }
      }
      main.postAtTime(
        {
          Alerts.stopWaiting(done)
          done(Result.failure(IllegalStateException("timeout")))
        },
        done,
        android.os.SystemClock.uptimeMillis() + GOOGLE_ANSWERS_MS,
      )
      Alerts.register(context, ticket, owner, serverKey, reuse, done)
    }

    // Done before it returns, so a finished sign-out leaves nothing that could show an alert.
    Function("clear") { Alerts.clear(context) }

    Function("tap") { Alerts.tap(context) }
    Function("forgetTap") { tap: String -> Alerts.forgetTap(context, tap) }
  }
}
