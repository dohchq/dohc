package app.dohc.androidalerts

import android.content.Context
import android.content.Intent
import java.util.concurrent.Executors
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.MessagingReceiver
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/** Google's messages, decrypted by the connector. Each is handled off the main thread, before Android may stop dohc. */
class AlertReceiver : MessagingReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val pending = goAsync()
    worker.execute {
      try {
        super.onReceive(context, intent)
      } catch (error: Exception) {
        // The kind of failure only: a message or an address could be in its words.
        Alerts.log("Couldn't take a push: ${error.javaClass.simpleName}")
      } finally {
        pending.finish()
      }
    }
  }

  override fun onMessage(context: Context, message: PushMessage, instance: String) {
    // The connector passes on what it can't decrypt as it came, and anyone can have written that.
    if (message.decrypted) Alerts.show(context, instance, message.content)
  }

  override fun onNewEndpoint(context: Context, endpoint: PushEndpoint, instance: String) =
    Alerts.registered(context, instance, endpoint)

  override fun onRegistrationFailed(context: Context, reason: FailedReason, instance: String) =
    Alerts.failed(instance, reason)

  override fun onUnregistered(context: Context, instance: String) = Alerts.ended(context, instance)

  private companion object {
    val worker = Executors.newSingleThreadExecutor()
  }
}
