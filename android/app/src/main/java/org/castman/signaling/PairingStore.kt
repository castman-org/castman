package org.castman.signaling

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

data class PairedCarInfo(
    val roomId: String,
    val pairEpoch: Int,
    val browserId: String,
    val browserLabel: String,
    val serverUrl: String,
    val passcode: String,
)

/**
 * Persistent pairing & server configuration store backed by `SharedPreferences("castman_prefs")`.
 */
class PairingStore(context: Context) {

    var backgroundMinutes: Int
        get() = prefs.getInt("background_minutes", 5).takeIf { it in timeoutOptions } ?: 5
        set(value) {
            require(value in timeoutOptions)
            prefs.edit().putInt("background_minutes", value).apply()
        }

    var carBluetoothKeepAlive: Boolean
        get() = prefs.getBoolean(KEY_CAR_BT_KEEP_ALIVE, true)
        set(value) {
            prefs.edit().putBoolean(KEY_CAR_BT_KEEP_ALIVE, value).apply()
        }

    var carBluetoothDeviceAddresses: Set<String>
        get() = prefs.getStringSet(KEY_CAR_BT_DEVICE_ADDRESSES, emptySet())
            ?.map { it.trim().uppercase(Locale.US) }
            ?.filter { it.isNotEmpty() }
            ?.toSet()
            ?: emptySet()
        set(value) {
            val normalized = value.map { it.trim().uppercase(Locale.US) }
                .filter { it.isNotEmpty() }
                .toSet()
            prefs.edit().putStringSet(KEY_CAR_BT_DEVICE_ADDRESSES, normalized).apply()
        }

    fun getCarBluetoothDeviceNames(): Map<String, String> {
        val raw = prefs.getString(KEY_CAR_BT_DEVICE_NAMES, null)?.trim().orEmpty()
        if (raw.isEmpty()) return emptyMap()
        return runCatching {
            val obj = JSONObject(raw)
            buildMap {
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val normalizedKey = key.trim().uppercase(Locale.US)
                    val label = obj.optString(key).trim()
                    if (normalizedKey.isNotEmpty() && label.isNotEmpty()) {
                        put(normalizedKey, label)
                    }
                }
            }
        }.getOrDefault(emptyMap())
    }

    fun setCarBluetoothDevices(devices: Map<String, String>) {
        val normalized = linkedMapOf<String, String>()
        val json = JSONObject()
        for ((addr, name) in devices) {
            val key = addr.trim().uppercase(Locale.US)
            if (key.isEmpty()) continue
            val cleanName = name.trim()
            normalized[key] = cleanName
            if (cleanName.isNotEmpty()) {
                json.put(key, cleanName)
            }
        }
        prefs.edit()
            .putStringSet(KEY_CAR_BT_DEVICE_ADDRESSES, normalized.keys.toSet())
            .putString(KEY_CAR_BT_DEVICE_NAMES, json.toString())
            .apply()
    }

    companion object {
        val timeoutOptions = listOf(0, 1, 5, 10, 30)
        private const val PREFS_NAME = "castman_prefs"
        private const val LEGACY_PREFS_NAME = "cast_prefs"
        private const val KEY_MIGRATED_V2 = "migrated_from_legacy_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_PASSCODE = "passcode"
        private const val KEY_LAST_ROOM = "last_room"
        private const val KEY_PAIRED_ROOM_ID = "paired_room_id"
        private const val KEY_PAIR_EPOCH = "pair_epoch"
        private const val KEY_BROWSER_ID = "browser_id"
        private const val KEY_BROWSER_LABEL = "browser_label"
        private const val KEY_PHONE_ID = "phone_id"
        private const val KEY_CAR_BT_KEEP_ALIVE = "car_bt_keep_alive"
        private const val KEY_CAR_BT_DEVICE_ADDRESSES = "car_bt_device_addresses"
        private const val KEY_CAR_BT_DEVICE_NAMES = "car_bt_device_names"

        fun openPrefs(context: Context): SharedPreferences {
            val appCtx = context.applicationContext
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(KEY_MIGRATED_V2, false)) {
                val legacy = appCtx.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
                val editor = prefs.edit()
                for (key in listOf(KEY_SERVER_URL, KEY_PASSCODE, KEY_LAST_ROOM)) {
                    if (!prefs.contains(key)) {
                        val oldVal = legacy.getString(key, null)
                        if (!oldVal.isNullOrBlank()) {
                            editor.putString(key, oldVal)
                        }
                    }
                }
                editor.putBoolean(KEY_MIGRATED_V2, true).apply()
            }
            return prefs
        }
    }

    private val prefs: SharedPreferences = openPrefs(context)

    fun getOrCreatePhoneId(): String {
        val existing = prefs.getString(KEY_PHONE_ID, null)?.trim().orEmpty()
        if (existing.isNotEmpty()) return existing
        val created = "phone_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        prefs.edit().putString(KEY_PHONE_ID, created).apply()
        return created
    }

    fun getServerUrl(defaultUrl: String): String {
        return prefs.getString(KEY_SERVER_URL, null)?.trim()?.takeIf { it.isNotEmpty() }
            ?: defaultUrl
    }

    fun getPasscode(): String = prefs.getString(KEY_PASSCODE, "")?.trim().orEmpty()

    fun saveServerConfig(serverUrl: String, passcode: String) {
        prefs.edit()
            .putString(KEY_SERVER_URL, serverUrl.trim().trimEnd('/'))
            .putString(KEY_PASSCODE, passcode.trim())
            .apply()
    }

    fun savePairing(
        roomId: String,
        pairEpoch: Int,
        browserId: String,
        browserLabel: String,
        serverUrl: String,
        passcode: String,
    ): PairedCarInfo {
        val cleanRoom = roomId.trim()
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val cleanPass = passcode.trim()
        val cleanBrowserId = browserId.trim()
        val cleanLabel = browserLabel.trim().ifBlank { "车机浏览器" }
        val cleanEpoch = pairEpoch.coerceAtLeast(0)

        prefs.edit()
            .putString(KEY_SERVER_URL, cleanUrl)
            .putString(KEY_PASSCODE, cleanPass)
            .putString(KEY_LAST_ROOM, cleanRoom)
            .putString(KEY_PAIRED_ROOM_ID, cleanRoom)
            .putInt(KEY_PAIR_EPOCH, cleanEpoch)
            .putString(KEY_BROWSER_ID, cleanBrowserId)
            .putString(KEY_BROWSER_LABEL, cleanLabel)
            .apply()

        return PairedCarInfo(
            roomId = cleanRoom,
            pairEpoch = cleanEpoch,
            browserId = cleanBrowserId,
            browserLabel = cleanLabel,
            serverUrl = cleanUrl,
            passcode = cleanPass,
        )
    }

    fun updateBrowserLabel(label: String) {
        val clean = label.trim()
        if (clean.isEmpty()) return
        prefs.edit().putString(KEY_BROWSER_LABEL, clean).apply()
    }

    fun updatePairEpoch(epoch: Int) {
        if (epoch <= 0) return
        prefs.edit().putInt(KEY_PAIR_EPOCH, epoch).apply()
    }

    fun loadPairing(): PairedCarInfo? {
        val roomId = prefs.getString(KEY_PAIRED_ROOM_ID, null)?.trim().orEmpty()
        if (roomId.isEmpty()) return null
        val serverUrl = prefs.getString(KEY_SERVER_URL, null)?.trim().orEmpty()
        val passcode = prefs.getString(KEY_PASSCODE, "")?.trim().orEmpty()
        val epoch = prefs.getInt(KEY_PAIR_EPOCH, 0)
        val browserId = prefs.getString(KEY_BROWSER_ID, "")?.trim().orEmpty()
        val browserLabel = prefs.getString(KEY_BROWSER_LABEL, null)?.trim()?.ifBlank { "车机浏览器" }
            ?: "车机浏览器"
        return PairedCarInfo(
            roomId = roomId,
            pairEpoch = epoch,
            browserId = browserId,
            browserLabel = browserLabel,
            serverUrl = serverUrl,
            passcode = passcode,
        )
    }

    fun clearPairing() {
        prefs.edit()
            .remove(KEY_PAIRED_ROOM_ID)
            .remove(KEY_LAST_ROOM)
            .remove(KEY_PAIR_EPOCH)
            .remove(KEY_BROWSER_ID)
            .remove(KEY_BROWSER_LABEL)
            .apply()
    }
}
