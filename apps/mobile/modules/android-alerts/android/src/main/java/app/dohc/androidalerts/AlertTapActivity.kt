package app.dohc.androidalerts

import android.app.Activity
import android.os.Bundle

/**
 * Where a tapped alert goes. Only dohc's own alerts can start it, so no other app can say an alert was tapped, and it
 * stays out of Recents, which would start it again. It keeps what was tapped and brings dohc to the front.
 */
class AlertTapActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val instance = intent.getStringExtra(INSTANCE)
    val alert = intent.getStringExtra(ALERT)
    if (instance != null && alert != null) Alerts.tapped(this, instance, alert)
    packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
    finish()
  }

  companion object {
    const val INSTANCE = "instance"
    const val ALERT = "alert"
  }
}
