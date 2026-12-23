package app.dohc.captureshortcut

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/**
 * Takes text or a link another app shares, and opens dohc, which asks where it goes (src/home/sharedText.ts). Any app
 * can start this with anything in its intent, so it reads only plain text and its subject, never a file, passes on
 * nothing else, and keeps them in memory: nothing is saved until the person adds it.
 */
class ShareTextActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (isShare()) {
      val refusal = extra(Intent.EXTRA_TEXT).let { text ->
        if (text.isNullOrBlank()) getString(R.string.shared_text_none)
        else SharedText.add(text, extra(Intent.EXTRA_SUBJECT)?.trim())?.let(::words)
      }
      if (refusal == null) packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
      else Toast.makeText(applicationContext, refusal, Toast.LENGTH_LONG).show()
    }
    // Nothing shared stays on the activity.
    intent = Intent()
    finish()
  }

  /** An intent sent straight to this activity skips the manifest's filter, and Recents can send an old one again. */
  private fun isShare() =
    intent.action == Intent.ACTION_SEND &&
      Intent.normalizeMimeType(intent.type) == "text/plain" &&
      intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0

  /** Reading one extra unpacks them all, and one of an unknown class throws. */
  private fun extra(name: String) =
    runCatching { intent.getCharSequenceExtra(name)?.toString() }.getOrNull()

  private fun words(refusal: SharedText.Refusal) =
    when (refusal) {
      is SharedText.Refusal.TooLong ->
        getString(R.string.shared_text_too_long, refusal.kib, SharedText.MAX_KIB)
      SharedText.Refusal.Full -> getString(R.string.shared_text_full, SharedText.MAX_WAITING)
    }
}
