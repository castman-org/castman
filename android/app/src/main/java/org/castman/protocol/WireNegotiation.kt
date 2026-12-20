package org.castman.protocol

import org.json.JSONArray
import org.json.JSONObject

/** Only list versions for which the media path implements the full framing. */
object WireNegotiation {
    const val INCOMPATIBLE = "通信协议不兼容，请刷新网页并更新手机 App 后重试"
    val versions = listOf(CastmanProtocol.PROTOCOL_VERSION)
    val capabilities = listOf(
        "lan_signal", "notification_sync", "video_h264", "audio_opus", "multi_display",
        "touch_injection", "diagnostic_health",
    )

    fun advertisement(): JSONObject = JSONObject()
        .put("channel", org.castman.BuildConfig.CHANNEL)
        .put("versions", JSONArray(versions))
        .put("capabilities", JSONArray(capabilities))

    internal fun highestCommon(local: List<Int>, remote: List<*>): Int? {
        if (remote.size !in 1..15 || remote.any { it !is Int || it !in 1..15 }) return null
        return local.filter { it in remote }.maxOrNull()
    }

    data class Selection(
        val selected: Int,
        val webVersions: List<Int>,
        val features: List<String>,
        val legacy: Boolean,
        val webVersion: String?,
        val webCommit: String? = null,
        val webBuildTime: String? = null,
    ) {
        fun acceptsAnswer(value: Any?) = (legacy && value == null) || value == selected
        fun supports(feature: String) = if (legacy) {
            feature == "lan_signal" || feature == "notification_sync"
        } else feature in features
        fun offer() = advertisement().put("selected", selected)
        fun diagnostics() = mapOf(
            "webVersion" to webVersion,
            "webCommit" to webCommit,
            "webBuildTime" to webBuildTime,
            "webSupportedVersions" to webVersions,
            "androidSupportedVersions" to versions,
            "negotiatedVersion" to selected,
            "legacyClient" to legacy,
            "compatibilityMode" to (legacy || selected < maxOf(webVersions.max(), versions.max())),
            "capabilities" to features,
        )
    }

    private fun JSONArray.values(limit: Int): List<Any?>? =
        if (length() > limit) null else List(length()) { opt(it) }

    fun fromRequest(payload: JSONObject?): Selection? {
        if (!org.castman.Channel.acceptsDeclaration(payload?.optJSONObject("protocol")?.opt("channel"))) return null
        if (payload == null || !payload.has("protocol")) return select(null, emptyList<String>(), null)
        val protocol = payload.optJSONObject("protocol") ?: return null
        val remote = protocol.optJSONArray("versions")?.values(15) ?: return null
        val caps = if (protocol.has("capabilities")) {
            protocol.optJSONArray("capabilities")?.values(64) ?: return null
        } else emptyList<Any?>()
        return select(
            remote = remote,
            caps = caps,
            web = payload.opt("webVersion"),
            webCommit = payload.opt("webCommit"),
            webBuildTime = payload.opt("webBuildTime"),
        )
    }

    internal fun select(
        remote: List<*>?,
        caps: List<*>,
        web: Any?,
        webCommit: Any? = null,
        webBuildTime: Any? = null,
    ): Selection? {
        val supported = remote ?: listOf(1)
        val selected = highestCommon(versions, supported) ?: return null
        if (caps.size > 64 || caps.any { it !is String || it.length > 64 }) return null
        val safeWeb = (web as? String)?.takeIf { it.matches(Regex("[A-Za-z0-9.+-]{1,48}")) }
        val safeCommit = (webCommit as? String)?.takeIf { it.matches(Regex("[0-9a-f]{7,40}")) }
        val safeBuildTime = (webBuildTime as? String)?.takeIf {
            it.length <= 32 && runCatching { java.time.Instant.parse(it) }.isSuccess
        }
        return Selection(
            selected = selected,
            webVersions = supported.filterIsInstance<Int>(),
            features = capabilities.filter { it in caps },
            legacy = remote == null,
            webVersion = safeWeb,
            webCommit = safeCommit,
            webBuildTime = safeBuildTime,
        )
    }
}
