package app.dohc.androidalerts

import android.Manifest
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.UUID
import org.json.JSONException
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.keys.DefaultKeyManager

private const val TAG = "DohcAlerts"
private const val ID = 1
private const val CHANNEL = "messages"
private const val SILENT_CHANNEL = "messages-silent"
/** The replaceable alerts whose last sequence is kept: more chats than anyone's shade holds. */
private const val SEQUENCES = 200

/** What a tap or a new address tells dohc's JavaScript, when it runs. */
internal interface AlertsListener {
  fun onAddress(address: String)
  fun onTap()
}

/**
 * This phone's one registration with Google's push service, and the alerts shown for it. A registration belongs to one
 * sign-in and is a random instance with keys of its own. Clearing it writes that down first, then deletes the keys, so
 * nothing sent to it can be read or shown again. `lock` covers "is this instance current, then show" and the clearing.
 */
internal object Alerts {
  private val lock = Any()
  private var waiting: Pair<String, (Result<String>) -> Unit>? = null
  /** Counts the clearings, so a registration asked for before one can't start after it. */
  private var cleared = 0
  /** Whether this process has looked for keys an earlier one was stopped from deleting. */
  private var swept = false
  @Volatile var listener: AlertsListener? = null
  /** Whether dohc is what the person is looking at. False from the moment they leave it. */
  @Volatile var onScreen = false

  private fun saved(context: Context): SharedPreferences =
    context.applicationContext.getSharedPreferences("dohc-alerts", Context.MODE_PRIVATE)

  /** Whether Google Play services, which carries the alerts, is on this phone and turned on. */
  fun hasPlayServices(context: Context): Boolean =
    try {
      context.packageManager.getApplicationInfo("com.google.android.gms", 0).enabled
    } catch (_: PackageManager.NameNotFoundException) {
      false
    }

  /**
   * Whether Android lets dohc show an alert: the permission, and the channel alerts use with or without sound. Before
   * the sound choice is known, `sound` is null and only the permission counts.
   */
  fun allowed(context: Context, sound: Boolean?): Boolean {
    val manager = NotificationManagerCompat.from(context)
    if (!manager.areNotificationsEnabled()) return false
    if (sound == null) return true
    val channel = manager.getNotificationChannelCompat(if (sound) CHANNEL else SILENT_CHANNEL)
    return channel?.importance != NotificationManagerCompat.IMPORTANCE_NONE
  }

  /** Taken before asking for a registration, which `clear` then refuses. */
  fun ticket(): Int = synchronized(lock) { cleared }

  /**
   * Answers with the address and keys the server needs, as JSON. `reuse` keeps the saved one while its owner and server
   * key are the same and its private key can still be read; otherwise this makes a new registration. `done` runs once,
   * also when the registration is cleared.
   */
  fun register(
    context: Context,
    ticket: Int,
    owner: String,
    serverKey: String,
    reuse: Boolean,
    done: (Result<String>) -> Unit,
  ) {
    var replaced: ((Result<String>) -> Unit)? = null
    var refused = false
    val address = synchronized(lock) {
      refused = ticket != cleared
      if (refused) return@synchronized null
      val saved = saved(context)
      val kept = saved.getString("address", null)
      if (
        reuse && kept != null && saved.getString("owner", null) == owner &&
          saved.getString("serverKey", null) == serverKey && hasKeys(context)
      ) {
        kept
      } else {
        replaced = clearRegistration(context)
        val instance = UUID.randomUUID().toString()
        saved.edit().putString("instance", instance).putString("owner", owner)
          .putString("serverKey", serverKey).commit()
        waiting = instance to done
        // Only dohc's own distributor, never another app's, so the address is always Google's.
        UnifiedPush.saveDistributor(context, context.packageName)
        UnifiedPush.register(context, instance, null, serverKey)
        null
      }
    }
    replaced?.invoke(Result.failure(IllegalStateException("replaced")))
    if (refused) done(Result.failure(IllegalStateException("cleared")))
    else if (address != null) done(Result.success(address))
  }

  /** Stops waiting for Google. An address that still comes is kept, and announced. */
  fun stopWaiting(done: (Result<String>) -> Unit) = synchronized(lock) {
    if (waiting?.second === done) waiting = null
  }

  /** Ends the registration and takes down everything shown for it. */
  fun clear(context: Context) {
    val stopped = synchronized(lock) {
      cleared++
      clearRegistration(context)
    }
    stopped?.invoke(Result.failure(IllegalStateException("cleared")))
  }

  /** Call with `lock` held. Returns who was waiting for the registration this ends. */
  private fun clearRegistration(context: Context): ((Result<String>) -> Unit)? {
    val saved = saved(context)
    val stopped = waiting?.second
    waiting = null
    if (saved.all.isEmpty() && swept) return stopped
    // Nothing shows without the instance, so this comes first and no failure after it can hold up a sign-out.
    val recorded = sequences(saved).keys().asSequence().toList()
    saved.edit().clear().commit()
    try {
      // Every tag on record, since Android can still be posting the last one, and what Android lists, which also has
      // any an interrupted clearing left.
      val manager = NotificationManagerCompat.from(context)
      for (tag in recorded) manager.cancel(tag, ID)
      for (shown in manager.activeNotifications)
        if (shown.id == ID && shown.tag != null) manager.cancel(shown.tag, ID)
    } catch (error: Exception) {
      log("Couldn't take the alerts down: ${error.javaClass.simpleName}")
    }
    try {
      // Deletes every private key on this phone, one an interrupted clearing left too, and then asks Google to let the
      // addresses go.
      UnifiedPush.removeDistributor(context)
      swept = true
    } catch (error: Exception) {
      log("Couldn't delete the push keys: ${error.javaClass.simpleName}")
    }
    return stopped
  }

  /** Whether the private key that reads this registration's alerts is still there. Android can lose it. */
  private fun hasKeys(context: Context): Boolean =
    try {
      saved(context).getString("instance", null)
        ?.let { DefaultKeyManager(context).getPublicKeySet(it) } != null
    } catch (_: Exception) {
      false
    }

  private fun isCurrent(context: Context, instance: String) =
    saved(context).getString("instance", null) == instance

  fun registered(context: Context, instance: String, endpoint: PushEndpoint) {
    val keys = endpoint.pubKeySet
    var done: ((Result<String>) -> Unit)? = null
    val address = synchronized(lock) {
      if (!isCurrent(context, instance)) return UnifiedPush.unregister(context, instance)
      if (waiting?.first == instance) {
        done = waiting?.second
        waiting = null
      }
      if (keys == null) {
        saved(context).edit().remove("address").commit()
        null
      } else {
        JSONObject()
          .put("endpoint", endpoint.url)
          .put("p256dh", keys.pubKey)
          .put("auth", keys.auth)
          .put("vapidPublicKey", saved(context).getString("serverKey", null))
          .toString()
          .also { saved(context).edit().putString("address", it).commit() }
      }
    }
    if (address == null) done?.invoke(Result.failure(IllegalStateException("no keys")))
    else done?.invoke(Result.success(address)) ?: listener?.onAddress(address)
  }

  fun failed(instance: String, reason: FailedReason) {
    val done = synchronized(lock) {
      waiting?.takeIf { it.first == instance }?.second?.also { waiting = null }
    }
    done?.invoke(Result.failure(IllegalStateException(reason.name)))
  }

  /** Google ended the registration. The next sync makes another. */
  fun ended(context: Context, instance: String) {
    synchronized(lock) {
      if (isCurrent(context, instance)) saved(context).edit().remove("address").commit()
    }
    failed(instance, FailedReason.INTERNAL_ERROR)
  }

  fun show(context: Context, instance: String, content: ByteArray) {
    val alert = Alert.read(content) ?: return
    synchronized(lock) {
      if (!isCurrent(context, instance)) return
      if (!isNewest(context, alert)) return
      // As on iPhone, an open dohc shows its own changes and no alert.
      if (onScreen) return
      val manager = NotificationManagerCompat.from(context)
      if (
        Build.VERSION.SDK_INT >= 33 &&
          ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
          PackageManager.PERMISSION_GRANTED
      ) return
      val channel = if (alert.sound) CHANNEL else SILENT_CHANNEL
      manager.createNotificationChannel(channelFor(context, channel))
      val open = Intent(context, AlertTapActivity::class.java)
        // Its own identity, so no alert opens another's chat.
        .setData(Uri.fromParts("dohc-alert", alert.tag, null))
        .putExtra(AlertTapActivity.INSTANCE, instance)
        .putExtra(AlertTapActivity.ALERT, alert.opens)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      val notification = NotificationCompat.Builder(context, channel)
        .setSmallIcon(R.drawable.dohc_alert)
        .setContentTitle(alert.title)
        .setContentText(alert.body)
        .setStyle(NotificationCompat.BigTextStyle().bigText(alert.body))
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setDefaults(if (alert.sound) NotificationCompat.DEFAULT_ALL else 0)
        // The person's own lock screen setting decides whether the words show there.
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setContentIntent(
          PendingIntent.getActivity(
            context,
            0,
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
          )
        )
        .setAutoCancel(true)
        .build()
      manager.notify(alert.tag, ID, notification)
    }
  }

  private fun channelFor(context: Context, channel: String): NotificationChannelCompat {
    val made = NotificationChannelCompat.Builder(channel, NotificationManagerCompat.IMPORTANCE_HIGH)
      .setName(
        context.getString(
          if (channel == CHANNEL) R.string.dohc_alerts_channel else R.string.dohc_alerts_silent_channel
        )
      )
    if (channel == SILENT_CHANNEL) made.setSound(null, null).setVibrationEnabled(false)
    return made.build()
  }

  /** Google can deliver a chat's alerts late and out of order. An older one never replaces a newer. */
  private fun isNewest(context: Context, alert: Alert): Boolean {
    val saved = saved(context)
    val last = sequences(saved)
    if (alert.seq <= last.optLong(alert.tag, 0)) return false
    last.put(alert.tag, alert.seq)
    if (last.length() > SEQUENCES)
      last.keys().asSequence().minByOrNull { last.optLong(it) }?.let { last.remove(it) }
    saved.edit().putString("sequences", last.toString()).commit()
    return true
  }

  /** The last sequence shown for each tag. */
  private fun sequences(saved: SharedPreferences): JSONObject =
    try {
      JSONObject(saved.getString("sequences", null) ?: "{}")
    } catch (_: JSONException) {
      JSONObject()
    }

  /** Keeps the tapped alert for dohc's JavaScript, unless its registration has ended. */
  fun tapped(context: Context, instance: String, opens: String) {
    synchronized(lock) {
      if (!isCurrent(context, instance)) return
      saved(context).edit().putString("tap", opens).commit()
    }
    listener?.onTap()
  }

  fun tap(context: Context): String? = synchronized(lock) { saved(context).getString("tap", null) }

  fun forgetTap(context: Context, tap: String) = synchronized(lock) {
    if (saved(context).getString("tap", null) == tap) saved(context).edit().remove("tap").commit()
  }

  fun log(what: String) = Log.i(TAG, what)
}

/** One alert, as the server sealed it for this phone (androidPayload in the relay). */
internal class Alert(
  val title: String,
  val body: String,
  val tag: String,
  val seq: Long,
  val sound: Boolean,
  /** What a tap opens, as JSON. */
  val opens: String,
) {
  companion object {
    fun read(content: ByteArray): Alert? =
      try {
        val alert = JSONObject(String(content, Charsets.UTF_8))
        Alert(
          title = alert.getString("title"),
          body = alert.getString("body"),
          tag = alert.getString("tag").also { require(it.length in 1..64) },
          seq = alert.getLong("seq").also { require(it > 0) },
          sound = alert.getBoolean("sound"),
          opens = JSONObject()
            .put("workspaceId", alert.getString("workspaceId"))
            .put("threadId", alert.getString("threadId"))
            .put("messageId", alert.getString("messageId"))
            .put("deliveryId", alert.getString("deliveryId"))
            .put("generation", alert.getLong("generation"))
            .toString(),
        )
      } catch (_: JSONException) {
        null
      } catch (_: IllegalArgumentException) {
        null
      }
  }
}
