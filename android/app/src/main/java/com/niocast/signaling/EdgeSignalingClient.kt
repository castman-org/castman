package com.niocast.signaling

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

interface SignalingListener {
    fun onSignalingConnected(roomId: String)
    fun onSignalingDisconnected(reason: String)
    fun onSessionJoined(roomId: String, peerId: String) {}
    fun onPeerOnline(role: String, name: String)
    fun onPeerOffline(role: String, name: String)
    fun onHostOccupied(activeName: String) {}
    fun onHostSuperseded(reason: String) {}
    fun onSignalMessage(signalType: String, msg: JSONObject)
    fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?)
    fun onSignalingError(code: String, message: String) {}
}

/**
 * Connects to the Cloudflare Worker Durable Object SignalingRoom over WSS for
 * hotspot-LAN WebRTC handshake & device readiness coordination (zero TURN / zero STUN).
 */
class EdgeSignalingClient(private val listener: SignalingListener) {

    // Dedicated WebSocket client: RFC 6455 ping every 15s detects half-open cellular links quickly.
    private val wsHttp = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // Dedicated bounded-timeout REST client for pairing approval.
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
    private var shouldReconnect: Boolean = false

    @Volatile
    private var connected: Boolean = false

    private val wsGen = AtomicLong(0)
    private var reconnectAttempt: Int = 0

    private val reconnectExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "signaling-reconnect").apply { isDaemon = true }
    }
    private var reconnectTask: ScheduledFuture<*>? = null

    fun isConnected(): Boolean = connected

    fun approvePairingCode(
        baseUrl: String,
        code: String,
        passcode: String = "",
    ): String? {
        val cleanBase = baseUrl.trimEnd('/')
        val body = JSONObject().apply {
            put("code", code.trim().uppercase())
            put("deviceName", "${Build.BRAND} ${Build.MODEL}")
            put("deviceModel", Build.MODEL)
        }.toString().toRequestBody("application/json".toMediaType())

        val req = Request.Builder()
            .url("$cleanBase/api/pairing/approve")
            .apply { if (passcode.isNotBlank()) header("X-Access-Passcode", passcode) }
            .post(body)
            .build()

        restHttp.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            val json = JSONObject(resp.body?.string() ?: return null)
            return if (json.optBoolean("ok")) json.optString("roomId") else null
        }
    }

    fun connect(baseUrl: String, roomId: String, passcode: String = "") {
        disconnect()
        this.serverBaseUrl = baseUrl.trimEnd('/')
        this.currentRoomId = roomId.trim()
        this.passcode = passcode.trim()
        this.shouldReconnect = true
        this.reconnectAttempt = 0
        openWebSocket()
    }

    private fun openWebSocket() {
        val wsScheme = if (serverBaseUrl.startsWith("https://")) "wss://" else "ws://"
        val hostPart = serverBaseUrl.removePrefix("https://").removePrefix("http://")
        val name = URLEncoder.encode("${Build.BRAND}-${Build.MODEL}", "UTF-8")
        val passQuery = if (this.passcode.isNotBlank()) {
            "&passcode=${URLEncoder.encode(this.passcode, "UTF-8")}"
        } else {
            ""
        }
        val wsUrl = "$wsScheme$hostPart/ws/room/${URLEncoder.encode(currentRoomId, "UTF-8")}?role=phone&name=$name$passQuery"

        val gen = wsGen.incrementAndGet()
        connected = false
        val req = Request.Builder().url(wsUrl).build()
        webSocket = wsHttp.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (wsGen.get() != gen) return
                connected = true
                reconnectAttempt = 0
                listener.onSignalingConnected(currentRoomId)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                if (wsGen.get() != gen) return
                try {
                    val msg = JSONObject(text)
                    when (val type = msg.optString("type")) {
                        "session.joined" -> listener.onSessionJoined(
                            msg.optString("roomId", currentRoomId),
                            msg.optString("peerId"),
                        )
                        "peer.online" -> listener.onPeerOnline(
                            msg.optString("role"),
                            msg.optString("name"),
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

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (wsGen.get() != gen) return
                connected = false
                webSocket = null
                val terminalClose = code == 1000 || code == 4002 || code == 4003 || code == 4004
                if (terminalClose) {
                    shouldReconnect = false
                }
                listener.onSignalingDisconnected(reason.ifBlank { "closed($code)" })
                if (shouldReconnect && !terminalClose) {
                    scheduleReconnect()
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                if (wsGen.get() != gen) return
                connected = false
                webSocket = null
                listener.onSignalingDisconnected(t.message ?: "network_failure")
                if (shouldReconnect) {
                    scheduleReconnect()
                }
            }
        })
    }

    private fun scheduleReconnect() {
        reconnectTask?.cancel(false)
        val delaysSec = longArrayOf(1L, 2L, 4L, 8L)
        val delaySec = delaysSec[minOf(reconnectAttempt, delaysSec.lastIndex)]
        reconnectAttempt++
        reconnectTask = reconnectExecutor.schedule({
            if (shouldReconnect) {
                openWebSocket()
            }
        }, delaySec, TimeUnit.SECONDS)
    }

    fun sendJson(obj: JSONObject): Boolean {
        return webSocket?.send(obj.toString()) == true
    }

    fun sendOffer(sdp: String, negotiationId: String? = null): Boolean {
        return sendJson(
            JSONObject().apply {
                put("type", "offer")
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

    fun disconnect() {
        shouldReconnect = false
        connected = false
        reconnectAttempt = 0
        wsGen.incrementAndGet()
        reconnectTask?.cancel(false)
        reconnectTask = null
        val oldWs = webSocket
        webSocket = null
        try {
            oldWs?.close(1000, "phone_disconnect")
        } catch (_: Throwable) {
        }
    }

    fun shutdown() {
        disconnect()
        reconnectExecutor.shutdownNow()
    }
}
