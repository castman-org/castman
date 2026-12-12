package com.niocast.service

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet

data class CastNotificationPayload(
    val key: String,
    val packageName: String,
    val appName: String,
    val title: String,
    val text: String,
    val postTime: Long,
    val category: String?,
    val hasContentIntent: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("key", key)
        put("packageName", packageName)
        put("appName", appName)
        put("title", title)
        put("text", text)
        put("postTime", postTime)
        if (!category.isNullOrBlank()) {
            put("category", category)
        }
        put("hasContentIntent", hasContentIntent)
    }
}

interface CastNotificationObserver {
    fun onNotificationPosted(item: CastNotificationPayload)
    fun onNotificationRemoved(key: String)
}

object CastNotificationFilter {
    private const val MAX_CACHED_ITEMS = 30
    private val SKIPPED_PACKAGES = setOf(
        "com.niocast.cloud",
        "android",
        "com.android.systemui",
        "com.android.providers.downloads",
    )

    internal fun shouldForwardNotification(
        packageName: String,
        flags: Int,
        title: String,
        text: String,
    ): Boolean {
        if (packageName.isBlank() || packageName in SKIPPED_PACKAGES) return false
        val blockedFlags = Notification.FLAG_ONGOING_EVENT or
            Notification.FLAG_FOREGROUND_SERVICE or
            Notification.FLAG_GROUP_SUMMARY
        if ((flags and blockedFlags) != 0) return false
        if (title.isBlank() && text.isBlank()) return false
        return true
    }

    internal fun trimStore(
        items: MutableMap<String, CastNotificationPayload>,
        maxSize: Int = MAX_CACHED_ITEMS,
    ) {
        while (items.size > maxSize) {
            val oldestKey = items.entries.minByOrNull { it.value.postTime }?.key ?: break
            items.remove(oldestKey)
        }
    }

    internal fun normalizeDismissKeys(
        singleKey: String?,
        batchKeys: Collection<String>? = null,
    ): List<String> {
        val result = LinkedHashSet<String>()
        singleKey?.trim()?.takeIf { it.isNotEmpty() }?.let { result.add(it) }
        if (batchKeys != null) {
            for (raw in batchKeys) {
                val trimmed = raw.trim()
                if (trimmed.isNotEmpty()) {
                    result.add(trimmed)
                }
            }
        }
        return result.toList()
    }

    internal fun removeKeys(
        items: MutableMap<String, CastNotificationPayload>,
        keys: Collection<String>,
    ): List<String> {
        val removed = ArrayList<String>()
        for (key in keys) {
            if (items.remove(key) != null) {
                removed.add(key)
            }
        }
        return removed
    }

    internal fun dispatchCancel(
        keys: List<String>,
        cancelSingle: (String) -> Unit,
        cancelBatch: (Array<String>) -> Unit,
    ): Boolean {
        if (keys.isEmpty()) return false
        if (keys.size == 1) {
            return runCatching { cancelSingle(keys[0]) }.isSuccess
        }
        val batchOk = runCatching { cancelBatch(keys.toTypedArray()) }.isSuccess
        if (batchOk) return true
        var anyOk = false
        for (key in keys) {
            if (runCatching { cancelSingle(key) }.isSuccess) {
                anyOk = true
            }
        }
        return anyOk
    }
}

/**
 * Listens to Android notifications and forwards user-facing alerts to `NioCastSessionService`
 * so the NIO Cast car UI can show top banners and tap-to-open virtual displays.
 */
class CastNotificationListenerService : NotificationListenerService() {

    companion object {
        private val observers = CopyOnWriteArraySet<CastNotificationObserver>()
        private val activeLock = Any()
        private val activeItems = LinkedHashMap<String, CastNotificationPayload>()

        @Volatile
        private var instance: CastNotificationListenerService? = null

        fun addObserver(observer: CastNotificationObserver) {
            observers.add(observer)
        }

        fun removeObserver(observer: CastNotificationObserver) {
            observers.remove(observer)
        }

        fun isNotificationAccessGranted(context: Context): Boolean {
            return try {
                val enabled = Settings.Secure.getString(
                    context.contentResolver,
                    "enabled_notification_listeners",
                ) ?: return false
                val target = ComponentName(context, CastNotificationListenerService::class.java)
                val flat = target.flattenToString()
                val shortFlat = target.flattenToShortString()
                enabled.split(':').any { entry ->
                    val trimmed = entry.trim()
                    trimmed == flat || trimmed == shortFlat ||
                        trimmed.contains("${context.packageName}/") && trimmed.endsWith("CastNotificationListenerService")
                }
            } catch (_: Throwable) {
                false
            }
        }

        fun getActiveNotificationsJson(): JSONArray {
            val snapshot = synchronized(activeLock) {
                activeItems.values
                    .sortedByDescending { it.postTime }
                    .toList()
            }
            val arr = JSONArray()
            for (item in snapshot) {
                arr.put(item.toJson())
            }
            return arr
        }

        internal fun recordPostedItem(item: CastNotificationPayload) {
            synchronized(activeLock) {
                activeItems[item.key] = item
                CastNotificationFilter.trimStore(activeItems)
            }
            observers.forEach { observer ->
                runCatching { observer.onNotificationPosted(item) }
            }
        }

        internal fun recordRemovedKey(key: String) {
            synchronized(activeLock) {
                activeItems.remove(key)
            }
            observers.forEach { observer ->
                runCatching { observer.onNotificationRemoved(key) }
            }
        }

        fun dismissNotifications(keys: List<String>): Boolean {
            val normalized = CastNotificationFilter.normalizeDismissKeys(null, keys)
            if (normalized.isEmpty()) return false
            synchronized(activeLock) {
                CastNotificationFilter.removeKeys(activeItems, normalized)
            }
            val svc = instance ?: return false
            return CastNotificationFilter.dispatchCancel(
                keys = normalized,
                cancelSingle = { key -> svc.cancelNotification(key) },
                cancelBatch = { keyArray -> svc.cancelNotifications(keyArray) },
            )
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        syncInitialActiveNotifications()
    }

    override fun onListenerDisconnected() {
        if (instance === this) {
            instance = null
        }
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val payload = extractPayload(sbn ?: return) ?: return
        recordPostedItem(payload)
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        val key = sbn?.key ?: return
        recordRemovedKey(key)
    }

    private fun syncInitialActiveNotifications() {
        val list = runCatching { activeNotifications }.getOrNull() ?: return
        synchronized(activeLock) {
            activeItems.clear()
            for (sbn in list) {
                val payload = extractPayload(sbn) ?: continue
                activeItems[payload.key] = payload
            }
            CastNotificationFilter.trimStore(activeItems)
        }
    }

    private fun extractPayload(sbn: StatusBarNotification): CastNotificationPayload? {
        val notif = sbn.notification ?: return null
        val extras: Bundle = notif.extras ?: Bundle.EMPTY
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val rawText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
        val text = rawText.ifBlank { bigText }
        val pkg = sbn.packageName.orEmpty()

        if (!CastNotificationFilter.shouldForwardNotification(pkg, notif.flags, title, text)) {
            return null
        }

        val appName = runCatching {
            val ai = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(ai).toString()
        }.getOrElse { pkg }

        return CastNotificationPayload(
            key = sbn.key ?: "$pkg:${sbn.id}:${sbn.postTime}",
            packageName = pkg,
            appName = appName,
            title = title,
            text = text,
            postTime = sbn.postTime,
            category = notif.category,
            hasContentIntent = notif.contentIntent != null,
        )
    }
}
