package org.castman.signaling

import android.content.Context
import android.content.SharedPreferences
import org.castman.protocol.CastmanProtocol
import org.json.JSONArray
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

internal fun PairedCarInfo.sameRoom(other: PairedCarInfo) =
    serverUrl == other.serverUrl && roomId == other.roomId

internal fun PairedCarInfo.sameBrowser(other: PairedCarInfo) =
    sameRoom(other) || (serverUrl == other.serverUrl && browserId.isNotBlank() && browserId == other.browserId)

internal fun inactiveAfterSelection(saved: List<PairedCarInfo>, selected: PairedCarInfo) =
    saved.filterNot { it.sameBrowser(selected) }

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
        internal const val KEY_INACTIVE_BROWSERS = "inactive_browsers"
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

    // Keep the active entry in the legacy keys so upgrades need no data migration.
    fun savedBrowsers(): List<PairedCarInfo> {
        val entries = runCatching { JSONArray(prefs.getString(KEY_INACTIVE_BROWSERS, "[]")) }
            .getOrElse { JSONArray() }
        return buildList {
            loadPairing()?.let { add(it) }
            for (index in 0 until entries.length()) {
                val item = entries.optJSONObject(index) ?: continue
                val room = item.optString("room")
                val server = item.optString("server")
                if (room.isBlank() || server.isBlank()) continue
                add(PairedCarInfo(room, item.optInt("epoch"), item.optString("id"),
                    item.optString("label"), server, item.optString("pass")))
            }
        }
    }

    private fun SharedPreferences.Editor.inactive(entries: List<PairedCarInfo>): SharedPreferences.Editor {
        val array = JSONArray()
        for (entry in entries) {
            array.put(JSONObject().put("room", entry.roomId).put("epoch", entry.pairEpoch)
                .put("id", entry.browserId).put("label", entry.browserLabel)
                .put("server", entry.serverUrl).put("pass", entry.passcode))
        }
        return putString(KEY_INACTIVE_BROWSERS, array.toString())
    }

    private fun aliasKey(info: PairedCarInfo) =
        "alias:${info.serverUrl.length}:${info.serverUrl}:${info.roomId}"

    fun alias(info: PairedCarInfo) = prefs.getString(aliasKey(info), "").orEmpty()

    fun rename(info: PairedCarInfo, name: String) {
        val key = aliasKey(info)
        val at = maxOf(System.currentTimeMillis(), prefs.getLong("time:$key", 0L) + 1)
        prefs.edit().putString(key, name.trim().take(64)).putLong("time:$key", at)
            .putLong("edit:$key", at).apply()
    }

    fun editKey(info: PairedCarInfo) = "edit:${aliasKey(info)}"

    private fun kindKey(info: PairedCarInfo) = "kind:${aliasKey(info)}:${info.browserId}"

    fun browserKind(info: PairedCarInfo) = prefs.getString(kindKey(info), "").orEmpty()

    fun reconcileLabel(info: PairedCarInfo, state: JSONObject): JSONObject? {
        val kind = state.optString(CastmanProtocol.BROWSER_KIND)
        if (kind.isNotBlank() && kind.length <= 16 && kind != browserKind(info)) {
            prefs.edit().putString(kindKey(info), kind).apply()
        }
        if (!state.has(CastmanProtocol.LABEL_AT)) return null
        val key = aliasKey(info)
        val at = state.optLong(CastmanProtocol.LABEL_AT)
        val local = prefs.getLong("time:$key", 0L)
        if (local > at) return JSONObject().put("label", alias(info)).put(CastmanProtocol.LABEL_AT, local)
        val label = state.optString("browserLabel").trim()
        if (at > 0 && label.isNotEmpty()) {
            prefs.edit().putString(key, label).putLong("time:$key", at).apply()
        }
        return null
    }

    fun forgetInactive(info: PairedCarInfo): Boolean {
        val current = loadPairing()
        if (current?.sameRoom(info) == true) return false
        val inactive = savedBrowsers().filterNot { current?.sameRoom(it) == true }
        if (info !in inactive) return false
        prefs.edit().inactive(inactive - info).remove(kindKey(info)).remove(aliasKey(info)).remove("time:${aliasKey(info)}").remove(editKey(info)).apply()
        return true
    }

    internal fun claimWake(info: PairedCarInfo, wake: BrowserWake): Boolean {
        if (!wake.validFor(info, prefs.getLong("last_browser_wake", 0L), System.currentTimeMillis())) return false
        if (loadPairing()?.sameRoom(info) == true || info !in savedBrowsers()) return false
        prefs.edit().putLong("last_browser_wake", wake.requested).apply()
        return true
    }

    internal fun noteActiveWake(requested: Long) {
        if (requested > prefs.getLong("last_browser_wake", 0L)) {
            prefs.edit().putLong("last_browser_wake", requested).apply()
        }
    }

    fun select(info: PairedCarInfo) = savePairing(info.roomId, info.pairEpoch,
        info.browserId, info.browserLabel, info.serverUrl, info.passcode)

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

        val selected = PairedCarInfo(
            roomId = cleanRoom,
            pairEpoch = cleanEpoch,
            browserId = cleanBrowserId,
            browserLabel = cleanLabel,
            serverUrl = cleanUrl,
            passcode = cleanPass,
        )
        val saved = savedBrowsers()
        val previous = saved.firstOrNull { it.sameBrowser(selected) }
        prefs.edit()
            .inactive(inactiveAfterSelection(saved, selected))
            .apply {
                if (previous != null && !previous.sameRoom(selected)) {
                    putString(aliasKey(selected), alias(previous))
                    putLong("time:${aliasKey(selected)}", prefs.getLong("time:${aliasKey(previous)}", 0L))
                    remove("time:${aliasKey(previous)}")
                    remove(editKey(previous))
                    remove(aliasKey(previous))
                }
            }
            .putString(KEY_SERVER_URL, cleanUrl)
            .putString(KEY_PASSCODE, cleanPass)
            .putString(KEY_LAST_ROOM, cleanRoom)
            .putString(KEY_PAIRED_ROOM_ID, cleanRoom)
            .putInt(KEY_PAIR_EPOCH, cleanEpoch)
            .putString(KEY_BROWSER_ID, cleanBrowserId)
            .putString(KEY_BROWSER_LABEL, cleanLabel)
            .apply()

        return selected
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
        val current = loadPairing() ?: return
        prefs.edit()
            .remove(kindKey(current))
            .remove(aliasKey(current)).remove("time:${aliasKey(current)}").remove(editKey(current))
            .remove(KEY_PAIRED_ROOM_ID)
            .remove(KEY_LAST_ROOM)
            .remove(KEY_PAIR_EPOCH)
            .remove(KEY_BROWSER_ID)
            .remove(KEY_BROWSER_LABEL)
            .apply()
    }
}
