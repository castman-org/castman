package com.niocast.signaling

import android.os.Build
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

data class IceConfigResult(
    val iceServers: List<PeerConnection.IceServer>,
    val hasTurn: Boolean,
    val provider: String,
)

interface SignalingListener {
    fun onSignalingConnected(roomId: String)
    fun onSignalingDisconnected(reason: String)
    fun onPeerJoined(role: String, name: String)
    fun onPeerLeft(role: String, name: String)
    fun onSignalMessage(signalType: String, msg: JSONObject)
    fun onCommandMessage(cmdType: String, payload: JSONObject?)
}

/**
 * Connects to the Cloudflare Worker Durable Object SignalingRoom over WSS
 * and fetches short-lived Cloudflare Realtime TURN ICE credentials.
 */
class EdgeSignalingClient(private val listener: SignalingListener) {

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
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

    private val reconnectExecutor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor()
    private var reconnectTask: java.util.concurrent.ScheduledFuture<*>? = null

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

        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            val json = JSONObject(resp.body?.string() ?: return null)
            return if (json.optBoolean("ok")) json.optString("roomId") else null
        }
    }

    fun fetchIceServers(): IceConfigResult {
        val fallback = listOf(
            PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
        )
        val cleanBase = serverBaseUrl.trimEnd('/')
        if (cleanBase.isBlank()) return IceConfigResult(fallback, false, "stun-only")

        return try {
            val req = Request.Builder()
                .url("$cleanBase/api/ice-servers?roomId=${URLEncoder.encode(currentRoomId, "UTF-8")}")
                .apply { if (passcode.isNotBlank()) header("X-Access-Passcode", passcode) }
                .post("{}".toRequestBody("application/json".toMediaType()))
                .build()

            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return IceConfigResult(fallback, false, "stun-only")
                val json = JSONObject(resp.body?.string() ?: return IceConfigResult(fallback, false, "stun-only"))
                val arr = json.optJSONArray("iceServers") ?: JSONArray()
                val parsed = mutableListOf<PeerConnection.IceServer>()
                for (i in 0 until arr.length()) {
                    val item = arr.getJSONObject(i)
                    val urlsList = mutableListOf<String>()
                    val rawUrls = item.opt("urls")
                    if (rawUrls is String) {
                        urlsList.add(rawUrls)
                    } else if (rawUrls is JSONArray) {
                        for (j in 0 until rawUrls.length()) {
                            urlsList.add(rawUrls.getString(j))
                        }
                    }
                    if (urlsList.isEmpty()) continue
                    val builder = PeerConnection.IceServer.builder(urlsList)
                    val user = item.optString("username", "")
                    val cred = item.optString("credential", "")
                    if (user.isNotBlank()) builder.setUsername(user)
                    if (cred.isNotBlank()) builder.setPassword(cred)
                    parsed.add(builder.createIceServer())
                }
                IceConfigResult(
                    iceServers = if (parsed.isNotEmpty()) parsed else fallback,
                    hasTurn = json.optBoolean("hasTurn", false),
                    provider = json.optString("provider", "stun-only"),
                )
            }
        } catch (_: Throwable) {
            IceConfigResult(fallback, false, "stun-only")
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
        val passQuery = if (this.passcode.isNotBlank()) "&passcode=${URLEncoder.encode(this.passcode, "UTF-8")}" else ""
        val wsUrl = "$wsScheme$hostPart/ws/room/${URLEncoder.encode(currentRoomId, "UTF-8")}?role=phone&name=$name$passQuery"

        val gen = wsGen.incrementAndGet()
        connected = false
        val req = Request.Builder().url(wsUrl).build()
        webSocket = http.newWebSocket(req, object : WebSocketListener() {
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
                    when (msg.optString("type")) {
                        "peerJoined" -> listener.onPeerJoined(
                            msg.optString("role"),
                            msg.optString("name"),
                        )
                        "peerLeft" -> listener.onPeerLeft(
                            msg.optString("role"),
                            msg.optString("name"),
                        )
                        "signal" -> listener.onSignalMessage(
                            msg.optString("signalType"),
                            msg,
                        )
                        "cmd" -> listener.onCommandMessage(
                            msg.optString("cmdType"),
                            msg.optJSONObject("payload"),
                        )
                    }
                } catch (_: Throwable) {
                }
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (wsGen.get() != gen) return
                connected = false
                webSocket = null
                listener.onSignalingDisconnected(reason.ifBlank { "closed($code)" })
                if (shouldReconnect && code != 1000 && code != 4002 && code != 4003) {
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
        val delaysSec = longArrayOf(2L, 4L, 8L, 10L)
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

    fun sendSignal(signalType: String, extra: JSONObject.() -> Unit) {
        sendJson(
            JSONObject().apply {
                put("type", "signal")
                put("signalType", signalType)
                extra()
            },
        )
    }

    fun sendCmd(cmdType: String, payload: JSONObject? = null) {
        sendJson(
            JSONObject().apply {
                put("type", "cmd")
                put("cmdType", cmdType)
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
