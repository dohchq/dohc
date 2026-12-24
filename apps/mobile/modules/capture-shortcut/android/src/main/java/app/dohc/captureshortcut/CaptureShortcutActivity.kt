package app.dohc.captureshortcut

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/**
 * Opens dohc://capture for the app icon's shortcut. Android clears the task a static shortcut starts, so the shortcut
 * starts this in a task of its own, and the running app keeps its screens and what is typed in them. It takes nothing
 * from the intent.
 */
class CaptureShortcutActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    startActivity(
      Intent(Intent.ACTION_VIEW, Uri.parse("dohc://capture"))
        .setPackage(packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
    finish()
  }
}
