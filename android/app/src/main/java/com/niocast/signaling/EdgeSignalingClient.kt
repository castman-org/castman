package com.niocast.signaling

import android.os.Build
import com.niocast.webrtc.WebRtcSessionPolicy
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
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

data class IceConfigResult(
    val iceServers: List<PeerConnection.IceServer>,
    val hasTurn: Boolean,
    val provider: String,
    val ttlSeconds: Long? = null,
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
 * and prefetches/caches short-lived TURN + Mainland China STUN ICE credentials.
 */
class EdgeSignalingClient(private val listener: SignalingListener) {

    private data class CachedIceEntry(
        val key: String,
        val result: IceConfigResult,
        val window: WebRtcSessionPolicy.IceCacheWindow,
    )

    // Dedicated WebSocket client: RFC 6455 ping every 15s detects half-open car NAT links quickly.
    private val wsHttp = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // Dedicated bounded-timeout REST client so cross-border packet drops NEVER hang HTTP calls.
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

    private val icePrefetchExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "ice-prefetch").apply { isDaemon = true }
    }
    private val iceCacheLock = Any()
    private val iceFetchGen = AtomicLong(0)
    private var cachedIce: CachedIceEntry? = null
    private var inflightIceGen: Long = 0L
    private var inflightIceKey: String? = null
    private var inflightIceFuture: Future<IceConfigResult>? = null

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

    /**
     * Triggers non-blocking background prefetch of ICE/TURN credentials so `startOffer`
     * can start ICE gathering immediately without waiting for a cross-border HTTP round trip.
     */
    fun prefetchIceServers() {
        val cleanBase = serverBaseUrl.trimEnd('/')
        val roomId = currentRoomId.trim()
        val pass = passcode.trim()
        if (cleanBase.isBlank() || roomId.isBlank()) return

        val key = buildIceCacheKey(cleanBase, roomId, pass)
        val now = System.currentTimeMillis()
        synchronized(iceCacheLock) {
            val cached = cachedIce
            if (cached != null && cached.key == key && cached.result.hasTurn && now < cached.window.softRefreshAtMs) {
                return
            }
            if (inflightIceKey == key && inflightIceFuture?.isDone == false) {
                return
            }
            submitIceFetchLocked(key, cleanBase, roomId, pass)
        }
    }

    /**
     * Returns cached ICE/TURN credentials immediately when warm (0ms), or awaits
     * the single-flight bounded-timeout fetch with graceful fallback to domestic STUN.
     */
    fun fetchIceServers(
        forceRefresh: Boolean = false,
        waitTimeoutMs: Long = 6_000L,
    ): IceConfigResult {
        val cleanBase = serverBaseUrl.trimEnd('/')
        val roomId = currentRoomId.trim()
        val pass = passcode.trim()
        if (cleanBase.isBlank()) return defaultStunFallback()

        val key = buildIceCacheKey(cleanBase, roomId, pass)
        val now = System.currentTimeMillis()
        var graceFallback: IceConfigResult? = null
        val future: Future<IceConfigResult>?

        synchronized(iceCacheLock) {
            val cached = cachedIce
            if (cached != null && cached.key == key) {
                if (!forceRefresh && now < cached.window.expiresAtMs) {
                    if (now >= cached.window.softRefreshAtMs) {
                        if (!(inflightIceKey == key && inflightIceFuture?.isDone == false)) {
                            submitIceFetchLocked(key, cleanBase, roomId, pass)
                        }
                    }
                    return cached.result
                }
                if (cached.result.hasTurn && now < cached.window.hardExpiresAtMs) {
                    graceFallback = cached.result
                }
            }

            future = if (!forceRefresh && inflightIceKey == key && inflightIceFuture?.isDone == false) {
                inflightIceFuture
            } else {
                submitIceFetchLocked(key, cleanBase, roomId, pass)
            }
        }

        val fallback = graceFallback
        if (future == null) {
            return fallback ?: defaultStunFallback()
        }

        return try {
            val result = future.get(waitTimeoutMs, TimeUnit.MILLISECONDS)
            if (!result.hasTurn && fallback != null) {
                fallback
            } else {
                result
            }
        } catch (_: Throwable) {
            fallback ?: defaultStunFallback()
        }
    }

    private fun buildIceCacheKey(baseUrl: String, roomId: String, passcode: String): String {
        return "$baseUrl|$roomId|$passcode"
    }

    private fun defaultStunFallback(): IceConfigResult {
        val servers = listOf(
            PeerConnection.IceServer.builder(WebRtcSessionPolicy.DEFAULT_STUN_URLS).createIceServer(),
        )
        return IceConfigResult(servers, false, "stun-only", null)
    }

    private fun submitIceFetchLocked(
        key: String,
        baseUrl: String,
        roomId: String,
        passcode: String,
    ): Future<IceConfigResult>? {
        val gen = iceFetchGen.incrementAndGet()
        val fut = try {
            icePrefetchExecutor.submit(Callable {
                val fetched = fetchIceServersRemote(baseUrl, roomId, passcode)
                val fetchedAt = System.currentTimeMillis()
                synchronized(iceCacheLock) {
                    val prev = cachedIce
                    val preserveValidTurn = !fetched.hasTurn &&
                        prev != null &&
                        prev.key == key &&
                        prev.result.hasTurn &&
                        fetchedAt < prev.window.hardExpiresAtMs
                    if (!preserveValidTurn) {
                        val window = WebRtcSessionPolicy.computeIceCacheWindow(
                            fetchedAtMs = fetchedAt,
                            hasTurn = fetched.hasTurn,
                            serverTtlSeconds = fetched.ttlSeconds,
                        )
                        cachedIce = CachedIceEntry(key, fetched, window)
                    }
                    if (inflightIceGen == gen) {
                        inflightIceKey = null
                        inflightIceFuture = null
                    }
                }
                fetched
            })
        } catch (_: Throwable) {
            return null
        }
        inflightIceGen = gen
        inflightIceKey = key
        inflightIceFuture = fut
        return fut
    }

    private fun fetchIceServersRemote(
        cleanBase: String,
        roomId: String,
        pass: String,
    ): IceConfigResult {
        val fallback = defaultStunFallback()
        return try {
            val req = Request.Builder()
                .url("$cleanBase/api/ice-servers?roomId=${URLEncoder.encode(roomId, "UTF-8")}")
                .apply { if (pass.isNotBlank()) header("X-Access-Passcode", pass) }
                .post("{}".toRequestBody("application/json".toMediaType()))
                .build()

            restHttp.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return fallback
                val json = JSONObject(resp.body?.string() ?: return fallback)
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
                val ttl = if (json.has("ttl")) json.optLong("ttl", -1L).takeIf { it > 0L } else null
                IceConfigResult(
                    iceServers = if (parsed.isNotEmpty()) parsed else fallback.iceServers,
                    hasTurn = json.optBoolean("hasTurn", false),
                    provider = json.optString("provider", "stun-only"),
                    ttlSeconds = ttl,
                )
            }
        } catch (_: Throwable) {
            fallback
        }
    }

    fun connect(baseUrl: String, roomId: String, passcode: String = "") {
        disconnect()
        this.serverBaseUrl = baseUrl.trimEnd('/')
        this.currentRoomId = roomId.trim()
        this.passcode = passcode.trim()
        this.shouldReconnect = true
        this.reconnectAttempt = 0
        prefetchIceServers()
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
        webSocket = wsHttp.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (wsGen.get() != gen) return
                connected = true
                reconnectAttempt = 0
                prefetchIceServers()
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
        icePrefetchExecutor.shutdownNow()
    }
}
