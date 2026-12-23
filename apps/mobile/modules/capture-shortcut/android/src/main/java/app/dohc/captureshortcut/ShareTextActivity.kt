package app.dohc.captureshortcut

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/**
 * Takes text or a link another app shares, and opens dohc, which asks where it goes (src/home/sharedText.ts). Any app
 * can start this, so it reads only the text and its subject, never a file, and keeps them in memory: nothing is saved
 * until the person adds it.
 */
class ShareTextActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val text = extra(Intent.EXTRA_TEXT)
    if (intent.action == Intent.ACTION_SEND && !text.isNullOrBlank()) {
      if (SharedText.add(text, extra(Intent.EXTRA_SUBJECT)))
        packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
      else Toast.makeText(applicationContext, R.string.shared_text_refused, Toast.LENGTH_LONG).show()
    }
    finish()
  }

  private fun extra(name: String) = intent.getCharSequenceExtra(name)?.toString()
}
