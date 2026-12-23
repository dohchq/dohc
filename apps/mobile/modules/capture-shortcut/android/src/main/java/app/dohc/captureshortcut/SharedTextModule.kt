package app.dohc.captureshortcut

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Shared text waiting for JavaScript to take it. It goes with the process. */
internal object SharedText {
  /** The most the server takes in one capture, text and all (CAPTURE_MAX_BODY_BYTES in captureQueue.ts). */
  private const val MAX_BYTES = 256 * 1024
  private const val MAX_WAITING = 8
  private val waiting = ArrayDeque<Map<String, String?>>()
  private var listener: (() -> Unit)? = null

  /** False when it is too long, or too many wait already. */
  fun add(text: String, title: String?): Boolean {
    val bytes = text.toByteArray().size + (title?.toByteArray()?.size ?: 0)
    val heard = synchronized(this) {
      if (bytes > MAX_BYTES || waiting.size >= MAX_WAITING) return false
      waiting.addLast(mapOf("text" to text, "title" to title))
      listener
    }
    heard?.invoke()
    return true
  }

  @Synchronized fun take(): Map<String, String?>? = waiting.removeFirstOrNull()

  @Synchronized fun listen(next: (() -> Unit)?) {
    listener = next
  }
}

class SharedTextModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SharedText")
    Events("onShared")
    Function("take") { SharedText.take() }
    OnStartObserving("onShared") { SharedText.listen { sendEvent("onShared") } }
    OnStopObserving("onShared") { SharedText.listen(null) }
  }
}
