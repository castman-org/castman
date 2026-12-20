package org.castman.signaling

import android.os.Build
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

data class PairingApprovalResult(
    val roomId: String,
    val pairEpoch: Int,
    val browserId: String,
    val browserLabel: String,
)

interface SignalingListener {
    fun onSignalingConnected(roomId: String)
    fun onSignalingDisconnected(reason: String)
    fun onSessionJoined(
        roomId: String,
        peerId: String,
        webOnline: Boolean,
        pairing: JSONObject?,
        webProbeCapable: Boolean = false,
    ) {}
    fun onPairingState(pairing: JSONObject) {}
    fun onPairingUnpaired(pairEpoch: Int, reason: String, by: String) {}
    fun onPeerOnline(role: String, name: String, probeCapable: Boolean = false)
    fun onPeerOffline(role: String, name: String)
    fun onHostOccupied(activeName: String) {}
    fun onHostSuperseded(reason: String) {}
    fun onSignalMessage(signalType: String, msg: JSONObject)
    fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?)
    fun onSignalingError(code: String, message: String) {}
}

/**
 * Connects to the Cloudflare Worker Durable Object SignalingRoom over WSS for
 * pairing state sync, idle online standby, and hotspot-LAN WebRTC handshake.
 */
class EdgeSignalingClient(private val listener: SignalingListener) {

    companion object {
        const val CONNECT_TIMEOUT_MS = 10_000L
    }

    // Application ping/pong lets a live socket change cadence without rejoining the room.
    private val wsHttp = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // Dedicated bounded-timeout REST client for pairing approval & unpair.
    private val restHttp = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .writeTimeout(8, TimeUnit.SECONDS)
        .callTimeout(10, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var webSocket: WebSocket? = null

    @Volatile
    private var serverBaseUrl: String = ""

    @Volatile
    private var passcode: String = ""

    @Volatile
    private var currentRoomId: String = ""

    @Volatile
    private var currentPhoneId: String = ""

    @Volatile
    private var currentPairEpoch: Int = 0

    @Volatile
    private var shouldReconnect: Boolean = false

    @Volatile
    private var connected: Boolean = false

    private val wsGen = AtomicLong(0)
    private var reconnectAttempt: Int = 0

    private val reconnectExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "signaling-reconnect").apply { isDaemon = true }
    }
    private var reconnectTask: ScheduledFuture<*>? = null
    private var connectTimeoutTask: ScheduledFuture<*>? = null

    @Volatile var lanActive = false
    @Volatile private var offline = false
    @Volatile private var pendingPing: Long? = null
    private var heartbeat: ScheduledFuture<*>? = null

    @Synchronized
    private fun schedulePing(ws: WebSocket, gen: Long) {
        if (wsGen.get() != gen || !connected) return
        heartbeat?.cancel(false)
        heartbeat = reconnectExecutor.schedule({
            if (wsGen.get() != gen || !connected) return@schedule
            val ts = System.currentTimeMillis()
            pendingPing = ts
            if (!ws.send(JSONObject().put("type", "ping").put("ts", ts).toString())) {
                ws.cancel()
                return@schedule
            }
            reconnectExecutor.schedule({
                if (wsGen.get() == gen && pendingPing == ts) ws.cancel()
            }, 12L, TimeUnit.SECONDS)
            schedulePing(ws, gen)
        }, if (lanActive) 45L else 15L, TimeUnit.SECONDS)
    }

    @Synchronized
    private fun clearConnectTimeout() {
        connectTimeoutTask?.cancel(false)
        connectTimeoutTask = null
    }

    @Synchronized
    fun setOffline(value: Boolean) {
        val wasOffline = offline
        offline = value
        if (value) {
            reconnectTask?.cancel(false)
        } else if (wasOffline && shouldReconnect && !connected && webSocket == null) {
            reconnectAttempt = 0
            openWebSocket()
        }
    }

    fun isConnected(): Boolean = connected

    @Synchronized
    fun isConnectingOrConnectedTo(
        baseUrl: String,
        roomId: String,
        passcode: String,
        phoneId: String,
        pairEpoch: Int,
    ): Boolean {
        return shouldReconnect &&
            webSocket != null &&
            serverBaseUrl == baseUrl.trimEnd('/') &&
            currentRoomId == roomId.trim() &&
            this.passcode == passcode.trim() &&
            currentPhoneId == phoneId.trim() &&
            currentPairEpoch == pairEpoch.coerceAtLeast(0)
    }

    @Synchronized
    fun refreshStandbySocket(): Boolean {
        if (!shouldReconnect || offline || lanActive || !connected) return false
        val old = webSocket
        openWebSocket()
        old?.close(1000, "standby_repair")
        return true
    }

    @Synchronized
    fun reconnectNow(): Boolean {
        if (!shouldReconnect || serverBaseUrl.isBlank() || currentRoomId.isBlank()) return false
        offline = false
        reconnectAttempt = 0
        reconnectTask?.cancel(false)
        reconnectTask = null
        clearConnectTimeout()
        heartbeat?.cancel(false)
        pendingPing = null
        val oldWs = webSocket
        val wasConnected = connected
        connected = false
        webSocket = null
        openWebSocket()
        try {
            if (wasConnected) {
                oldWs?.close(1000, "reconnect_now")
            } else {
                oldWs?.cancel()
            }
        } catch (_: Throwable) {
        }
        return true
    }

    @Synchronized
    fun onNetworkAvailable() {
        offline = false
        if (shouldReconnect && !connected) {
            reconnectNow()
        }
    }

    fun getCurrentRoomId(): String = currentRoomId

    fun getCurrentPairEpoch(): Int = currentPairEpoch

    fun approvePairingCode(
        baseUrl: String,
        code: String,
        passcode: String = "",
        phoneId: String = "",
    ): PairingApprovalResult? {
        require(org.castman.Channel.accepts(baseUrl)) { "投屏渠道不匹配" }
        val cleanBase = baseUrl.trimEnd('/')
        val body = JSONObject().apply {
            put("code", code.trim().uppercase())
            put("deviceName", "${Build.BRAND} ${Build.MODEL}")
            put("deviceModel", Build.MODEL)
            if (phoneId.isNotBlank()) {
                put("phoneId", phoneId.trim())
            }
        }.toString().toRequestBody("application/json".toMediaType())

        val req = Request.Builder()
            .url("$cleanBase/api/pairing/approve?channel=${org.castman.BuildConfig.CHANNEL}")
            .apply { if (passcode.isNotBlank()) header("X-Access-Passcode", passcode) }
            .post(body)
            .build()

        restHttp.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            val json = JSONObject(resp.body?.string() ?: return null)
            if (!json.optBoolean("ok")) return null
            val roomId = json.optString("roomId").trim()
            if (roomId.isEmpty()) return null
            return PairingApprovalResult(
                roomId = roomId,
                pairEpoch = json.optInt("pairEpoch", 1),
                browserId = json.optString("browserId"),
                browserLabel = json.optString("browserLabel", "车机浏览器").ifBlank { "车机浏览器" },
            )
        }
    }

    fun unpairRoom(
        baseUrl: String,
        roomId: String,
        pairEpoch: Int,
        passcode: String = "",
        reason: String = "phone_unpaired",
    ): Boolean {
        val cleanBase = baseUrl.trimEnd('/')
        val cleanRoom = roomId.trim()
        if (cleanBase.isEmpty() || cleanRoom.isEmpty()) return false
        val body = JSONObject().apply {
            put("by", "phone")
            if (pairEpoch > 0) {
                put("pairEpoch", pairEpoch)
            }
            put("reason", reason)
        }.toString().toRequestBody("application/json".toMediaType())

        val encodedRoom = URLEncoder.encode(cleanRoom, "UTF-8")
        val req = Request.Builder()
            .url("$cleanBase/api/room/$encodedRoom/unpair?channel=${org.castman.BuildConfig.CHANNEL}")
            .apply { if (passcode.isNotBlank()) header("X-Access-Passcode", passcode) }
            .post(body)
            .build()

        return try {
            restHttp.newCall(req).execute().use { resp ->
                resp.isSuccessful
            }
        } catch (_: Throwable) {
            false
        }
    }

    @Synchronized
    fun connect(
        baseUrl: String,
        roomId: String,
        passcode: String = "",
        phoneId: String = "",
        pairEpoch: Int = 0,
    ) {
        if (!org.castman.Channel.accepts(baseUrl)) return
        if (isConnectingOrConnectedTo(baseUrl, roomId, passcode, phoneId, pairEpoch)) {
            return
        }
        disconnect()
        this.serverBaseUrl = baseUrl.trimEnd('/')
        this.currentRoomId = roomId.trim()
        this.passcode = passcode.trim()
        this.currentPhoneId = phoneId.trim()
        this.currentPairEpoch = pairEpoch.coerceAtLeast(0)
        this.shouldReconnect = true
        this.reconnectAttempt = 0
        if (!offline) openWebSocket()
    }

    @Synchronized
    private fun openWebSocket() {
        clearConnectTimeout()
        val wsScheme = if (serverBaseUrl.startsWith("https://")) "wss://" else "ws://"
        val hostPart = serverBaseUrl.removePrefix("https://").removePrefix("http://")
        val name = URLEncoder.encode("${Build.BRAND}-${Build.MODEL}", "UTF-8")
        val passQuery = if (this.passcode.isNotBlank()) {
            "&passcode=${URLEncoder.encode(this.passcode, "UTF-8")}"
        } else {
            ""
        }
        val phoneIdQuery = if (this.currentPhoneId.isNotBlank()) {
            "&phoneId=${URLEncoder.encode(this.currentPhoneId, "UTF-8")}"
        } else {
            ""
        }
        val epochQuery = if (this.currentPairEpoch > 0) {
            "&pairEpoch=${this.currentPairEpoch}"
        } else {
            ""
        }
        val wsUrl = "$wsScheme$hostPart/ws/room/${URLEncoder.encode(currentRoomId, "UTF-8")}?role=phone&channel=${org.castman.BuildConfig.CHANNEL}&name=$name$passQuery$phoneIdQuery$epochQuery"

        val gen = wsGen.incrementAndGet()
        connected = false
        val req = Request.Builder().url(wsUrl).build()
        val ws = wsHttp.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (wsGen.get() != gen) return
                clearConnectTimeout()
                connected = true
                reconnectAttempt = 0
                pendingPing = null
                schedulePing(ws, gen)
                listener.onSignalingConnected(currentRoomId)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                if (wsGen.get() != gen) return
                try {
                    val msg = JSONObject(text)
                    when (val type = msg.optString("type")) {
                        "session.joined" -> {
                            val peers = msg.optJSONArray("peers")
                            var webOnline = false
                            var webProbeCapable = false
                            if (peers != null) {
                                for (i in 0 until peers.length()) {
                                    val peer = peers.optJSONObject(i) ?: continue
                                    if (peer.optString("role") == "web") {
                                        webOnline = true
                                        webProbeCapable = peer.optBoolean("probeCapable", false)
                                        break
                                    }
                                }
                            }
                            listener.onSessionJoined(
                                msg.optString("roomId", currentRoomId),
                                msg.optString("peerId"),
                                webOnline,
                                msg.optJSONObject("pairing"),
                                webProbeCapable,
                            )
                        }
                        "pairing.state" -> msg.optJSONObject("pairing")?.let {
                            listener.onPairingState(it)
                        }
                        "pairing.unpaired" -> listener.onPairingUnpaired(
                            msg.optInt("pairEpoch", 0),
                            msg.optString("reason"),
                            msg.optString("by"),
                        )
                        "peer.online" -> listener.onPeerOnline(
                            msg.optString("role"),
                            msg.optString("name"),
                            msg.optBoolean("probeCapable", false),
                        )
                        "peer.offline" -> listener.onPeerOffline(
                            msg.optString("role"),
                            msg.optString("name"),
                        )
                        "host.occupied" -> listener.onHostOccupied(
                            msg.optString("activeName"),
                        )
                        "host.superseded" -> listener.onHostSuperseded(
                            msg.optString("reason"),
                        )
                        "offer", "answer", "candidate" -> listener.onSignalMessage(type, msg)
                        "command" -> listener.onCommandMessage(
                            msg.optString("cmdType"),
                            msg.optJSONObject("payload"),
                            msg.optString("negotiationId").ifEmpty { null },
                        )
                        "pong" -> if (msg.optLong("ts") == pendingPing) pendingPing = null
                        "ping" -> sendJson(
                            JSONObject().apply {
                                put("type", "pong")
                                put("ts", msg.optLong("ts", System.currentTimeMillis()))
                            },
                        )
                        "error" -> listener.onSignalingError(
                            msg.optString("code"),
                            msg.optString("message"),
                        )
                    }
                } catch (_: Throwable) {
                }
            }

            override fun onClosing(ws: WebSocket, code: Int, reason: String) {
                // Complete the close handshake so onClosed can schedule a fresh socket.
                ws.close(1000, null)
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (wsGen.get() != gen) return
                clearConnectTimeout()
                connected = false
                webSocket = null
                val pairingRevoked = code == 4005
                val terminalClose = code == 1000 || code == 4002 || code == 4003 || code == 4004 || pairingRevoked
                if (terminalClose) {
                    shouldReconnect = false
                }
                if (pairingRevoked) {
                    listener.onPairingUnpaired(
                        pairEpoch = 0,
                        reason = reason.ifBlank { "pairing_revoked" },
                        by = "web",
                    )
                }
                listener.onSignalingDisconnected(reason.ifBlank { "closed($code)" })
                if (shouldReconnect && !terminalClose) {
                    scheduleReconnect()
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                if (wsGen.get() != gen) return
                clearConnectTimeout()
                connected = false
                webSocket = null
                listener.onSignalingDisconnected(t.message ?: "network_failure")
                if (shouldReconnect) {
                    scheduleReconnect()
                }
            }
        })
        webSocket = ws
        connectTimeoutTask = reconnectExecutor.schedule({
            val timedOutWs = synchronized(this) {
                if (wsGen.get() != gen || connected || webSocket !== ws) return@schedule
                connectTimeoutTask = null
                wsGen.incrementAndGet()
                webSocket = null
                ws
            }
            try {
                timedOutWs.cancel()
            } catch (_: Throwable) {
            }
            listener.onSignalingDisconnected("connect_timeout")
            if (shouldReconnect && !offline) {
                scheduleReconnect()
            }
        }, CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    @Synchronized
    private fun scheduleReconnect() {
        if (offline || !shouldReconnect) return
        reconnectTask?.cancel(false)
        val delaysSec = longArrayOf(1L, 2L, 4L, 8L, 30L, 60L)
        val delaySec = delaysSec[minOf(reconnectAttempt, delaysSec.lastIndex)]
        reconnectAttempt++
        reconnectTask = reconnectExecutor.schedule({
            synchronized(this) {
                if (shouldReconnect && !offline && webSocket == null) openWebSocket()
            }
        }, delaySec, TimeUnit.SECONDS)
    }

    fun sendJson(obj: JSONObject): Boolean {
        return webSocket?.send(obj.toString()) == true
    }

    fun sendOffer(sdp: String, negotiationId: String?, protocol: JSONObject): Boolean {
        return sendJson(
            JSONObject().apply {
                put("type", "offer")
                put("protocol", protocol)
                put("negotiationId", negotiationId)
                put("sdp", sdp)
            },
        )
    }

    fun sendAnswer(sdp: String): Boolean {
        return sendJson(
            JSONObject().apply {
                put("type", "answer")
                put("sdp", sdp)
            },
        )
    }

    fun sendCandidate(candidate: String, sdpMid: String?, sdpMLineIndex: Int, negotiationId: String? = null): Boolean {
        return sendJson(
            JSONObject().apply {
                put("type", "candidate")
                put("negotiationId", negotiationId)
                put("candidate", candidate)
                if (sdpMid != null) put("sdpMid", sdpMid)
                put("sdpMLineIndex", sdpMLineIndex)
            },
        )
    }

    fun sendCommand(cmdType: String, payload: JSONObject? = null, negotiationId: String? = null): Boolean {
        return sendJson(
            JSONObject().apply {
                put("type", "command")
                put("cmdType", cmdType)
                put("negotiationId", negotiationId)
                if (payload != null) put("payload", payload)
            },
        )
    }

    @Synchronized
    fun disconnect() {
        clearConnectTimeout()
        heartbeat?.cancel(false)
        pendingPing = null
        val wasConnected = connected
        shouldReconnect = false
        connected = false
        reconnectAttempt = 0
        wsGen.incrementAndGet()
        reconnectTask?.cancel(false)
        reconnectTask = null
        val oldWs = webSocket
        webSocket = null
        try {
            if (wasConnected) {
                oldWs?.close(1000, "phone_disconnect")
            } else {
                oldWs?.cancel()
            }
        } catch (_: Throwable) {
        }
    }

    fun shutdown() {
        disconnect()
        reconnectExecutor.shutdownNow()
    }
}
