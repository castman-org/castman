package com.niocast.webrtc

/**
 * Pure connection/recovery policy helpers for Android WebRTC sessions,
 * ensuring LAN-direct casting stays completely unaffected by public signaling drops
 * and only tears down when the data plane itself fails unrecoverably.
 */
object WebRtcSessionPolicy {

    const val DISCONNECTED_UNRECOVERABLE_MS = 30_000L
    const val HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS = 6_000L
    const val HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS = 3_000L

    /** Maximum client cache duration for TURN credentials (4h out of 6h default TTL). */
    const val MAX_ICE_CACHE_TTL_MS = 4 * 60 * 60 * 1000L
    /** Brief cache duration for STUN-only fallback so TURN is retried soon after recovery. */
    const val STUN_FALLBACK_CACHE_TTL_MS = 20_000L
    const val SERVER_TTL_SAFETY_RATIO = 0.75
    const val ICE_SOFT_REFRESH_RATIO = 0.6

    /**
     * Mainland China reachable STUN servers prioritized ahead of Cloudflare STUN fallback.
     * Omits Google STUN which is unreachable in Mainland China.
     */
    val DEFAULT_STUN_URLS: List<String> = listOf(
        "stun:stun.miwifi.com:3478",
        "stun:stun.chat.bilibili.com:3478",
        "stun:stun.qq.com:3478",
        "stun:stun.cloudflare.com:3478",
    )

    data class IceCacheWindow(
        val fetchedAtMs: Long,
        val softRefreshAtMs: Long,
        val expiresAtMs: Long,
        val hardExpiresAtMs: Long,
    )

    fun computeIceCacheWindow(
        fetchedAtMs: Long,
        hasTurn: Boolean,
        serverTtlSeconds: Long?,
    ): IceCacheWindow {
        if (!hasTurn) {
            val exp = fetchedAtMs + STUN_FALLBACK_CACHE_TTL_MS
            return IceCacheWindow(
                fetchedAtMs = fetchedAtMs,
                softRefreshAtMs = exp,
                expiresAtMs = exp,
                hardExpiresAtMs = exp,
            )
        }
        val serverTtlMs = if (serverTtlSeconds != null && serverTtlSeconds > 0L) {
            serverTtlSeconds * 1000L
        } else {
            6 * 60 * 60 * 1000L
        }
        val usableTtlMs = minOf((serverTtlMs * SERVER_TTL_SAFETY_RATIO).toLong(), MAX_ICE_CACHE_TTL_MS)
        val softTtlMs = (usableTtlMs * ICE_SOFT_REFRESH_RATIO).toLong()
        val hardTtlMs = maxOf(usableTtlMs, (serverTtlMs * 0.95).toLong())
        return IceCacheWindow(
            fetchedAtMs = fetchedAtMs,
            softRefreshAtMs = fetchedAtMs + softTtlMs,
            expiresAtMs = fetchedAtMs + usableTtlMs,
            hardExpiresAtMs = fetchedAtMs + hardTtlMs,
        )
    }

    enum class DataPlaneSeverity {
        DISCONNECTED,
        FAILED,
        CHANNEL_CLOSED,
    }

    private val PRIVATE_IP_RE = Regex(
        "^(10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.|fe80:|fd)",
        RegexOption.IGNORE_CASE,
    )

    fun isPrivateIp(ip: String): Boolean {
        return ip.isNotBlank() && PRIVATE_IP_RE.containsMatchIn(ip)
    }

    fun classifyTransportPath(
        localType: String,
        remoteType: String,
        localIp: String,
        remoteIp: String,
    ): String {
        val local = localType.lowercase()
        val remote = remoteType.lowercase()
        return when {
            local == "relay" || remote == "relay" -> "relay"
            (local == "host" && remote == "host") ||
                (local == "host" && remote == "prflx" && (remoteIp.isBlank() || isPrivateIp(remoteIp))) ||
                (remote == "host" && local == "prflx" && (localIp.isBlank() || isPrivateIp(localIp))) -> "host"
            local == "srflx" || remote == "srflx" -> "srflx"
            local == "prflx" || remote == "prflx" -> "prflx"
            local == "host" || remote == "host" -> "host"
            else -> "unknown"
        }
    }

    /**
     * Resolves a single effective display/lifecycle state from PeerConnectionState and IceConnectionState.
     * Hard failures always take precedence over stale `COMPLETED` ICE states.
     */
    fun resolveEffectiveState(connState: String, iceState: String): String {
        return when {
            connState == "FAILED" || iceState == "FAILED" -> "FAILED"
            connState == "CLOSED" || iceState == "CLOSED" -> "CLOSED"
            connState == "DISCONNECTED" || iceState == "DISCONNECTED" -> "DISCONNECTED"
            connState == "CONNECTED" || iceState == "CONNECTED" || iceState == "COMPLETED" -> "CONNECTED"
            connState == "CONNECTING" || iceState == "CHECKING" -> "CONNECTING"
            else -> connState.ifBlank { "IDLE" }
        }
    }

    /**
     * Signaling `peerLeft(web)` must NOT tear down an active or locally self-healing
     * WebRTC data plane (especially LAN direct where data does not traverse public internet).
     */
    fun shouldIgnoreSignalingPeerLeft(
        hasPeerConnection: Boolean,
        effectiveWebRtcState: String,
    ): Boolean {
        if (!hasPeerConnection) return false
        return effectiveWebRtcState == "CONNECTED" ||
            effectiveWebRtcState == "DISCONNECTED" ||
            effectiveWebRtcState == "CONNECTING"
    }

    /**
     * Computes how long to wait before declaring the data plane unrecoverably dead and
     * cleaning up CastDaemon virtual displays.
     *
     * - `DISCONNECTED`: 30s (RFC 7675 ICE consent timeout) to let LAN/P2P self-heal locally.
     * - `FAILED` / `CHANNEL_CLOSED`: 6s when signaling is online (allows web-initiated `startOffer`
     *   rebuild without losing virtual displays), or 3s when signaling is offline.
     */
    fun computeFailureWatchdogDelayMs(
        severity: DataPlaneSeverity,
        signalingConnected: Boolean,
    ): Long {
        return when (severity) {
            DataPlaneSeverity.DISCONNECTED -> DISCONNECTED_UNRECOVERABLE_MS
            DataPlaneSeverity.FAILED,
            DataPlaneSeverity.CHANNEL_CLOSED,
            -> if (signalingConnected) {
                HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS
            } else {
                HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS
            }
        }
    }
}
