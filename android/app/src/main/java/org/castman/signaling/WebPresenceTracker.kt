package org.castman.signaling

enum class WebPresenceState {
    OFFLINE,
    CHECKING,
    ONLINE,
    UNRESPONSIVE,
}

data class WebPresencePollResult(
    val probe: Boolean,
    val delayMs: Long?,
    val stateChanged: Boolean = false,
)

/**
 * Tracks whether the remote car browser reported by Cloudflare SignalingRoom
 * is genuinely responsive, preventing half-open WebSockets from leaving the
 * phone UI stuck in an "online" state after the car locks or loses power.
 */
class WebPresenceTracker {
    companion object {
        const val RESPONSE_TIMEOUT_MS = 8_000L
        const val STANDBY_PROBE_INTERVAL_MS = 30_000L
        const val LAN_PROBE_INTERVAL_MS = 45_000L
    }

    @Volatile
    var state: WebPresenceState = WebPresenceState.OFFLINE
        private set

    @Volatile
    var probeCapable: Boolean = false
        private set

    private var peerPresent: Boolean = false
    private var lastActivityMs: Long = 0L
    private var probeSentMs: Long? = null
    private var nextProbeAtMs: Long? = null

    @Synchronized
    fun reset(): Boolean {
        val changed = state != WebPresenceState.OFFLINE
        peerPresent = false
        probeCapable = false
        lastActivityMs = 0L
        probeSentMs = null
        nextProbeAtMs = null
        state = WebPresenceState.OFFLINE
        return changed
    }

    @Synchronized
    fun onSessionJoined(webPresent: Boolean, probeCapable: Boolean, nowMs: Long): Boolean {
        if (!webPresent) {
            return onPeerOffline()
        }
        val prev = state
        this.peerPresent = true
        this.probeCapable = probeCapable
        this.lastActivityMs = nowMs
        this.probeSentMs = null
        if (probeCapable) {
            this.state = WebPresenceState.CHECKING
            this.nextProbeAtMs = nowMs
        } else {
            this.state = WebPresenceState.ONLINE
            this.nextProbeAtMs = null
        }
        return state != prev
    }

    @Synchronized
    fun onPeerOnline(probeCapable: Boolean, nowMs: Long): Boolean {
        return onSessionJoined(webPresent = true, probeCapable = probeCapable, nowMs = nowMs)
    }

    @Synchronized
    fun onPeerOffline(): Boolean = reset()

    @Synchronized
    fun onWebActivity(nowMs: Long): Boolean {
        if (!peerPresent) return false
        val prev = state
        lastActivityMs = nowMs
        probeSentMs = null
        nextProbeAtMs = null
        state = WebPresenceState.ONLINE
        return state != prev
    }

    @Synchronized
    fun requestImmediateProbe(nowMs: Long): Boolean {
        if (!peerPresent || !probeCapable) return false
        if (probeSentMs == null) {
            nextProbeAtMs = nowMs
        }
        return true
    }

    @Synchronized
    fun poll(nowMs: Long, lanActive: Boolean): WebPresencePollResult {
        if (!peerPresent || !probeCapable) {
            return WebPresencePollResult(probe = false, delayMs = null, stateChanged = false)
        }
        val interval = if (lanActive) LAN_PROBE_INTERVAL_MS else STANDBY_PROBE_INTERVAL_MS
        val sentAt = probeSentMs
        if (sentAt != null) {
            val timeoutIn = sentAt + RESPONSE_TIMEOUT_MS - nowMs
            if (timeoutIn > 0L) {
                return WebPresencePollResult(probe = false, delayMs = timeoutIn, stateChanged = false)
            }
            val prev = state
            state = WebPresenceState.UNRESPONSIVE
            probeSentMs = null
            nextProbeAtMs = nowMs + interval
            return WebPresencePollResult(
                probe = false,
                delayMs = interval,
                stateChanged = state != prev,
            )
        }

        val dueAt = nextProbeAtMs ?: (lastActivityMs + interval)
        val dueIn = dueAt - nowMs
        if (dueIn <= 0L) {
            probeSentMs = nowMs
            nextProbeAtMs = null
            return WebPresencePollResult(
                probe = true,
                delayMs = RESPONSE_TIMEOUT_MS,
                stateChanged = false,
            )
        }
        return WebPresencePollResult(probe = false, delayMs = dueIn, stateChanged = false)
    }
}
