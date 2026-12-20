package org.castman.signaling

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.castman.protocol.CastmanProtocol
import org.json.JSONObject
import java.util.concurrent.TimeUnit

internal data class BrowserWake(val epoch: Int, val requested: Long, val expires: Long) {
    fun validFor(info: PairedCarInfo, lastHandled: Long, now: Long): Boolean =
        info.browserId.isNotBlank() && epoch > 0 && epoch == info.pairEpoch &&
            requested > lastHandled && requested <= now + 30_000 && expires > now &&
            expires - requested in 1L..120_000L
}

/** Main-thread owner. Each inactive browser has a read-only socket, never a phone peer. */
internal class BrowserWakeMonitor(
    private val scope: CoroutineScope,
    private val store: PairingStore,
    private val activate: (PairedCarInfo) -> Unit,
) {
    private val client = OkHttpClient.Builder()
        .pingInterval(35, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()
    private val watchers = mutableMapOf<PairedCarInfo, Job>()

    fun restart(info: PairedCarInfo) {
        watchers.remove(info)?.cancel()
    }

    fun refresh(enabled: Boolean) {
        val selected = store.loadPairing()
        val targets = if (!enabled) emptyList() else store.savedBrowsers().filter {
            it.pairEpoch > 0 && it.browserId.isNotBlank() && selected?.sameRoom(it) != true
        }
        for (old in watchers.keys - targets.toSet()) watchers.remove(old)?.cancel()
        for (info in targets) {
            if (watchers.containsKey(info)) continue
            if (!org.castman.Channel.accepts(info.serverUrl)) continue
            val base = info.serverUrl.toHttpUrlOrNull() ?: continue
            val url = base.newBuilder()
                .addPathSegments(CastmanProtocol.WAKE_SOCKET_PREFIX.trim('/'))
                .addPathSegment(info.roomId)
                .addQueryParameter("channel", org.castman.BuildConfig.CHANNEL)
                .addQueryParameter("phoneId", store.getOrCreatePhoneId())
                .addQueryParameter("browserId", info.browserId)
                .addQueryParameter("pairEpoch", info.pairEpoch.toString())
                .build()
            val request = runCatching { Request.Builder().url(url).apply {
                if (info.passcode.isNotBlank()) header("X-Access-Passcode", info.passcode)
            }.build() }.getOrNull() ?: continue
            watchers[info] = scope.launch(Dispatchers.Main) {
                var retry = 1_000L
                while (isActive) {
                    var terminal = false
                    callbackFlow<BrowserWake?> {
                        val socket = client.newWebSocket(request, object : WebSocketListener() {
                            override fun onMessage(webSocket: WebSocket, text: String) {
                                val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
                                if (msg.optString("type") != "pairing.state") return
                                val state = msg.optJSONObject("pairing") ?: return
                                if (state.optBoolean("paired") && state.optInt("pairEpoch") == info.pairEpoch &&
                                    info in store.savedBrowsers()) {
                                    store.reconcileLabel(info, state)?.let { payload ->
                                        webSocket.send(JSONObject().put("type", "command")
                                            .put("cmdType", "pairing.update_label").put("payload", payload).toString())
                                    }
                                }
                                trySend(if (state.optBoolean("paired")) BrowserWake(
                                    state.optInt("pairEpoch"), state.optLong("pendingCastRequestedAt"),
                                    state.optLong("pendingCastExpiresAt"),
                                ) else null)
                            }

                            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                                terminal = code == 4005
                                webSocket.close(1000, null)
                                trySend(null)
                                close()
                            }

                            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                                terminal = response?.code in listOf(200, 401, 403, 404, 426)
                                trySend(null)
                                close()
                            }
                        })
                        awaitClose { socket.cancel() }
                    }.collectLatest { wake ->
                        retry = 1_000L
                        if (wake == null || wake.requested == 0L) return@collectLatest
                        // A subsequent cancellation snapshot cancels this delay as well.
                        delay(350)
                        if (store.claimWake(info, wake)) activate(info)
                    }
                    if (terminal) break
                    delay(retry)
                    retry = (retry * 2).coerceAtMost(30_000L)
                }
            }
        }
    }
}
