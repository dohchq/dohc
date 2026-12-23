package app.dohc.captureshortcut

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Shared text waiting for a capture to hold it, in memory only. It is the one list of them, so its limit holds whatever
 * JavaScript is doing. Each share takes the sign-in it arrives in, which JavaScript names by number, 0 when signed out.
 */
internal object SharedText {
  /** The most the server takes in one capture, text and all (CAPTURE_MAX_BODY_BYTES in captureQueue.ts). */
  const val MAX_KIB = 256
  const val MAX_WAITING = 8

  sealed interface Refusal {
    data class TooLong(val kib: Int) : Refusal
    data object Full : Refusal
  }

  private class Share(val id: Int, val text: String, val title: String, var session: Int?)

  private val waiting = mutableListOf<Share>()
  private var ids = 0
  /** Null until JavaScript says who is signed in. */
  private var session: Int? = null
  private var listener: (() -> Unit)? = null

  fun add(text: String, title: String?): Refusal? {
    // A UTF-16 unit takes at least one byte, so text this long needs no encoding to measure.
    val units = text.length + (title?.length ?: 0)
    val bytes =
      if (units > MAX_KIB * 1024) units
      else text.toByteArray().size + (title?.toByteArray()?.size ?: 0)
    if (bytes > MAX_KIB * 1024) return Refusal.TooLong((bytes + 1023) / 1024)
    val heard = synchronized(this) {
      if (waiting.size >= MAX_WAITING) return Refusal.Full
      waiting += Share(++ids, text, title.orEmpty(), session)
      listener
    }
    heard?.invoke()
    return null
  }

  /**
   * Names the sign-in from here on, and answers what waits for it. Everything waiting goes when a sign-in ends, in the
   * same step, so no share is ever offered to the next one.
   */
  @Synchronized
  fun follow(next: Int): List<Map<String, Any>> {
    val last = session
    if (last != null && last != 0 && last != next) waiting.clear()
    // What arrived before JavaScript ran belongs to the sign-in the phone had saved.
    for (share in waiting) if (share.session == null) share.session = next
    session = next
    return waiting.map {
      mapOf("id" to it.id, "text" to it.text, "title" to it.title, "unclaimed" to (it.session == 0))
    }
  }

  @Synchronized
  fun remove(id: Int) {
    waiting.removeAll { it.id == id }
  }

  fun listen(next: () -> Unit) {
    val missed = synchronized(this) {
      listener = next
      waiting.isNotEmpty()
    }
    if (missed) next()
  }

  /** JavaScript is going, and the next one names the same saved sign-in with a number of its own. */
  @Synchronized
  fun leave(last: () -> Unit) {
    if (listener !== last) return
    listener = null
    for (share in waiting) if (share.session != 0) share.session = null
    session = null
  }
}

class SharedTextModule : Module() {
  private val heard: () -> Unit = { sendEvent("onShared") }

  override fun definition() = ModuleDefinition {
    Name("SharedText")
    Events("onShared")
    Function("follow") { session: Int -> SharedText.follow(session) }
    Function("remove") { id: Int -> SharedText.remove(id) }
    OnStartObserving("onShared") { SharedText.listen(heard) }
    OnStopObserving("onShared") { SharedText.leave(heard) }
    // A module goes without its observers being told, and its events then throw.
    OnDestroy { SharedText.leave(heard) }
  }
}
