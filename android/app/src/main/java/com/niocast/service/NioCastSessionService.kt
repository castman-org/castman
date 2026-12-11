package com.niocast.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.wifi.WifiManager
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.service.quicksettings.TileService
import android.util.Log
import androidx.core.app.NotificationCompat
import com.niocast.apps.AppCatalogManager
import com.niocast.network.DiagnosticLogStore
import com.niocast.network.HotspotNetworkGuard
import com.niocast.network.HotspotWifiSnapshot
import com.niocast.network.NetworkMismatchDiagnosis
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.protocol.LoopbackStreamType
import com.niocast.protocol.NcCmd
import com.niocast.protocol.NioCastProtocol
import com.niocast.signaling.EdgeSignalingClient
import com.niocast.signaling.SignalingListener
import com.niocast.webrtc.WebRtcCastListener
import com.niocast.webrtc.WebRtcCastManager
import com.niocast.webrtc.WebRtcSessionPolicy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.net.Socket
import java.util.concurrent.Executors

data class CastServiceState(
    val running: Boolean = false,
    val roomId: String = "",
    val signalingStatus: String = "未连接",
    val webrtcState: String = "IDLE",
    val transportPath: String = "unknown",
    val audioToCar: Boolean = false,
    val activation: ActivationSnapshot? = null,
    val wifi: HotspotWifiSnapshot = HotspotWifiSnapshot(),
    val thermalStatus: Int = 0,
    val networkMismatch: NetworkMismatchDiagnosis? = null,
    val lastError: String? = null,
)

/**
 * Foreground session service keeping Cloudflare signaling, DisplayHostDaemon loopback IPC,
 * car-hotspot Wi-Fi hold (`HotspotNetworkGuard`), and host-only WebRTC media streaming alive
 * even when the phone screen is turned off (`device.screenPower`).
 */
class NioCastSessionService : Service(), SignalingListener, WebRtcCastListener {

    companion object {
        private const val TAG = "NioCastSvc"
        const val ACTION_CONNECT = "com.niocast.ACTION_CONNECT"
        const val ACTION_STOP = "com.niocast.ACTION_STOP"
        const val ACTION_TOGGLE_AUDIO_ROUTE = "com.niocast.ACTION_TOGGLE_AUDIO_ROUTE"
        const val ACTION_SET_AUDIO_ROUTE = "com.niocast.ACTION_SET_AUDIO_ROUTE"
        const val EXTRA_SERVER_URL = "server_url"
        const val EXTRA_ROOM_ID = "room_id"
        const val EXTRA_PASSCODE = "passcode"
        const val EXTRA_AUDIO_TO_CAR = "audio_to_car"
        private const val CHANNEL_ID = "niocast_session"
        private const val NOTIF_ID = 1001

        private val _state = MutableStateFlow(CastServiceState())
        val state: StateFlow<CastServiceState> = _state

        @Volatile
        private var activeInstance: NioCastSessionService? = null

        fun captureIceStatsForUpload() {
            activeInstance?.webrtc?.captureIceStatsSnapshot("manual_upload")
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val sessionCommands = Dispatchers.IO.limitedParallelism(1)
    private lateinit var privilege: PrivilegeManager
    private lateinit var appCatalog: AppCatalogManager
    private lateinit var networkGuard: HotspotNetworkGuard
    private lateinit var signaling: EdgeSignalingClient
    private lateinit var webrtc: WebRtcCastManager

    @Volatile
    private var daemonSocket: Socket? = null
    @Volatile
    private var stopping: Boolean = false
    @Volatile
    private var thermalStatus: Int = 0
    @Volatile
    private var signalingTerminatedStatus: String? = null

    private var pendingStopJob: Job? = null
    private val daemonWriteExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-ctrl-write").apply { isDaemon = true }
    }
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var mediaSession: MediaSession? = null
    private var thermalListener: Any? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        privilege = PrivilegeManager(this)
        appCatalog = AppCatalogManager(this)
        networkGuard = HotspotNetworkGuard(this)
        signaling = EdgeSignalingClient(this)
        webrtc = WebRtcCastManager(this, signaling, networkGuard, this)
        ensureNotificationChannel()
        registerThermalListener()
        scope.launch {
            networkGuard.snapshot.collect { wifiSnap ->
                _state.value = _state.value.copy(wifi = wifiSnap)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                if (!stopping) {
                    stopping = true
                    val sentOverDc = notifyRemoteStopCasting("phone_user_stop")
                    if (sentOverDc) {
                        pendingStopJob?.cancel()
                        pendingStopJob = scope.launch {
                            delay(80)
                            if (stopping) {
                                stopCastingInternal(notifyRemote = false)
                                stopSelf()
                            }
                        }
                    } else {
                        stopCastingInternal(notifyRemote = false)
                        stopSelf()
                    }
                }
                return START_NOT_STICKY
            }
            ACTION_TOGGLE_AUDIO_ROUTE -> {
                setAudioRoute(audioToCar = !_state.value.audioToCar, notifyWeb = true)
            }
            ACTION_SET_AUDIO_ROUTE -> {
                val toCar = intent.getBooleanExtra(EXTRA_AUDIO_TO_CAR, false)
                setAudioRoute(audioToCar = toCar, notifyWeb = true)
            }
            ACTION_CONNECT -> {
                val serverUrl = intent.getStringExtra(EXTRA_SERVER_URL).orEmpty()
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID).orEmpty()
                val passcode = intent.getStringExtra(EXTRA_PASSCODE).orEmpty()
                acquireKeepAliveLocks()
                networkGuard.acquireWifiHold()
                val notif = buildNotification("正在连接房间 ($roomId)…")
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIF_ID,
                        notif,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                    )
                } else {
                    startForeground(NOTIF_ID, notif)
                }
                connectRoom(serverUrl, roomId, passcode)
            }
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service timeout triggered (startId=$startId, fgsType=$fgsType); stopping cleanly")
        stopping = true
        stopCastingInternal(notifyRemote = false)
        stopSelf()
    }

    private val localBinder = Binder()

    override fun onBind(intent: Intent?): IBinder = localBinder

    override fun onTaskRemoved(rootIntent: Intent?) {
        Log.i(TAG, "App task removed from recents; shutting down DisplayHostDaemon and stopping session")
        stopping = true
        notifyRemoteStopCasting("phone_task_removed")
        val currentSock = daemonSocket
        val shutdownThread = Thread({
            privilege.shutdownDaemon(existingSocket = currentSock)
        }, "daemon-shutdown-on-swipe").apply {
            isDaemon = true
            start()
        }
        runCatching { shutdownThread.join(500) }
        stopCastingInternal(notifyRemote = false)
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        unregisterThermalListener()
        stopCastingInternal(notifyRemote = !stopping)
        webrtc.shutdown()
        signaling.shutdown()
        daemonWriteExecutor.shutdownNow()
        scope.cancel()
        super.onDestroy()
    }

    private fun connectRoom(serverUrl: String, roomId: String, passcode: String) {
        stopping = false
        signalingTerminatedStatus = null
        pendingStopJob?.cancel()
        pendingStopJob = null
        scope.launch {
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            _state.value = _state.value.copy(
                running = true,
                roomId = roomId,
                signalingStatus = "正在连接信令…",
                audioToCar = false,
                activation = act,
                wifi = wifi,
                thermalStatus = thermalStatus,
                networkMismatch = null,
                lastError = null,
            )
            requestTileRefresh()
            signaling.connect(serverUrl, roomId, passcode)
        }
    }

    private fun notifyRemoteStopCasting(reason: String): Boolean {
        val sentOverDc = try {
            webrtc.sendControlJson(
                JSONObject().apply {
                    put("cmd", NcCmd.SESSION_TERMINATE)
                    put("reason", reason)
                },
            )
        } catch (_: Throwable) {
            false
        }
        if (!sentOverDc) signaling.sendCommand("session.end", JSONObject().put("reason", reason))
        return sentOverDc
    }

    private fun stopCastingInternal(notifyRemote: Boolean = true) {
        if (notifyRemote) {
            notifyRemoteStopCasting("phone_user_stop")
        }
        webrtc.close()
        closeDaemonSocket()
        signaling.disconnect()
        networkGuard.releaseWifiHold()
        releaseKeepAliveLocks()
        _state.value = CastServiceState(
            running = false,
            activation = privilege.probeActivation(),
            wifi = networkGuard.refresh(),
            thermalStatus = thermalStatus,
        )
        requestTileRefresh()
    }

    private fun setAudioRoute(audioToCar: Boolean, notifyWeb: Boolean) {
        val route = if (audioToCar) "car" else "device"
        _state.value = _state.value.copy(audioToCar = audioToCar)
        val cmd = JSONObject().apply {
            put("cmd", NcCmd.AUDIO_OUTPUT)
            put("route", route)
        }
        forwardControlToDaemon(cmd)
        if (notifyWeb) {
            webrtc.sendControlJson(cmd)
        }
        refreshNotification()
        requestTileRefresh()
        Log.i(TAG, "Audio output switched -> $route")
    }

    private fun refreshNotification() {
        if (!_state.value.running) return
        try {
            val mgr = getSystemService(NotificationManager::class.java)
            val routeText = if (_state.value.audioToCar) "声音：车机/网页播放" else "声音：手机扬声器/蓝牙"
            mgr.notify(NOTIF_ID, buildNotification("房间 ${_state.value.roomId} · $routeText"))
        } catch (_: Throwable) {
        }
    }

    private fun requestTileRefresh() {
        try {
            TileService.requestListeningState(
                this,
                ComponentName(this, AudioRouteTileService::class.java),
            )
        } catch (_: Throwable) {
        }
    }

    private fun registerThermalListener() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            thermalStatus = pm.currentThermalStatus
            val l = PowerManager.OnThermalStatusChangedListener { status ->
                thermalStatus = status
                _state.value = _state.value.copy(thermalStatus = status)
            }
            pm.addThermalStatusListener(l)
            thermalListener = l
        } catch (t: Throwable) {
            Log.w(TAG, "Thermal listener registration failed: ${t.message}")
        }
    }

    private fun unregisterThermalListener() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val l = thermalListener as? PowerManager.OnThermalStatusChangedListener ?: return
        thermalListener = null
        runCatching {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.removeThermalStatusListener(l)
        }
    }

    private fun acquireKeepAliveLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "niocast:session_wakelock")
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(12 * 60 * 60 * 1000L)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "wakeLock acquire failed: ${t.message}")
        }
        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "niocast:wifi_low_latency")
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (t: Throwable) {
            Log.w(TAG, "wifiLock acquire failed: ${t.message}")
        }
        try {
            if (mediaSession == null) {
                mediaSession = MediaSession(this, "NioCastSession").apply {
                    setPlaybackState(
                        PlaybackState.Builder()
                            .setState(PlaybackState.STATE_PLAYING, 0L, 1f)
                            .build(),
                    )
                    isActive = true
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "mediaSession init failed: ${t.message}")
        }
    }

    private fun releaseKeepAliveLocks() {
        runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
        runCatching { if (wifiLock?.isHeld == true) wifiLock?.release() }
        runCatching {
            mediaSession?.isActive = false
            mediaSession?.release()
        }
        mediaSession = null
    }

    private fun publishReadiness() {
        scope.launch {
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            _state.value = _state.value.copy(
                activation = act,
                wifi = wifi,
            )
            signaling.sendCommand("device.readiness", act.toDeviceReadinessJson(wifi))
        }
    }

    // --- SignalingListener ---

    override fun onSignalingConnected(roomId: String) {
        Log.i(TAG, "Signaling connected: room=$roomId")
        DiagnosticLogStore.info("SIG", "connected room=$roomId")
        signalingTerminatedStatus = null
        scope.launch {
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            _state.value = _state.value.copy(
                signalingStatus = "已连接房间 $roomId",
                webrtcState = webrtc.currentDisplayState(),
                transportPath = webrtc.getTransportPath(),
                activation = act,
                wifi = wifi,
            )
            signaling.sendCommand("device.readiness", act.toDeviceReadinessJson(wifi))
        }
    }

    override fun onSignalingDisconnected(reason: String) {
        Log.w(
            TAG,
            "Signaling disconnected: $reason (dataPlaneActive=${webrtc.isDataPlaneActive()}, path=${webrtc.getTransportPath()})",
        )
        DiagnosticLogStore.warn("SIG", "disconnected: $reason")
        val terminated = signalingTerminatedStatus
        val statusText = when {
            terminated != null -> terminated
            reason.contains("superseded", ignoreCase = true) || reason.contains("4002") ->
                "已被其他设备接管（已停止重连）"
            reason.contains("room_unrecoverable", ignoreCase = true) || reason.contains("4004") ->
                "房间存储异常不可恢复（请更换房间号重连）"
            reason.contains("replaced_by_self", ignoreCase = true) || reason.contains("4003") ->
                "信令连接已切换到新会话"
            webrtc.isDataPlaneActive() && webrtc.isLanDirect() ->
                "信令断开（热点 LAN 直连运行中，后台重连…）"
            webrtc.isDataPlaneActive() ->
                "信令断开（投屏运行中，后台重连…）"
            else ->
                "信令断开（重连中）: $reason"
        }
        _state.value = _state.value.copy(signalingStatus = statusText)
    }

    override fun onHostSuperseded(reason: String) {
        Log.w(TAG, "Host superseded by another connection: reason=$reason")
        val status = "已被其他设备接管（已停止重连）"
        signalingTerminatedStatus = status
        if (!webrtc.isDataPlaneActive()) {
            webrtc.close()
            closeDaemonSocket()
        }
        _state.value = _state.value.copy(
            signalingStatus = status,
            webrtcState = if (webrtc.isDataPlaneActive()) webrtc.currentDisplayState() else "IDLE",
            transportPath = if (webrtc.isDataPlaneActive()) webrtc.getTransportPath() else "unknown",
            lastError = "当前房间已被其他连接接管（$reason），请重新扫码或重新加入房间",
        )
    }

    override fun onSignalingError(code: String, message: String) {
        Log.w(TAG, "Signaling error: code=$code message=$message")
        if (code == "ROOM_UNRECOVERABLE") {
            val status = "房间存储异常不可恢复（请更换房间号重连）"
            signalingTerminatedStatus = status
            if (!webrtc.isDataPlaneActive()) {
                webrtc.close()
                closeDaemonSocket()
            }
            _state.value = _state.value.copy(
                signalingStatus = status,
                webrtcState = if (webrtc.isDataPlaneActive()) webrtc.currentDisplayState() else "IDLE",
                transportPath = if (webrtc.isDataPlaneActive()) webrtc.getTransportPath() else "unknown",
                lastError = message.ifBlank { "房间存储发生不可恢复错误，请使用新房间号重试" },
            )
        }
    }

    override fun onPeerOnline(role: String, name: String) {
        Log.i(TAG, "Peer online: role=$role name=$name")
        DiagnosticLogStore.info("SIG", "peer online role=$role name=$name")
        if (role == "web") {
            scope.launch {
                val act = privilege.probeActivation()
                val wifi = networkGuard.refresh()
                _state.value = _state.value.copy(
                    signalingStatus = "已连接房间 ${_state.value.roomId}",
                    activation = act,
                    wifi = wifi,
                )
                signaling.sendCommand("device.readiness", act.toDeviceReadinessJson(wifi))
            }
        }
    }

    override fun onPeerOffline(role: String, name: String) {
        Log.w(TAG, "Peer offline: role=$role name=$name")
        DiagnosticLogStore.warn("SIG", "peer offline role=$role name=$name")
        if (role == "web") {
            if (WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(
                    hasPeerConnection = webrtc.hasPeerConnection(),
                    effectiveWebRtcState = webrtc.currentDisplayState(),
                )
            ) {
                Log.i(
                    TAG,
                    "Ignoring signaling peer.offline(web): WebRTC LAN data plane active (state=${webrtc.currentDisplayState()}, path=${webrtc.getTransportPath()})",
                )
                val statusText = if (webrtc.isLanDirect()) {
                    "对端信令离线（热点 LAN 直连不受影响）"
                } else {
                    "对端信令离线（投屏保持运行）"
                }
                _state.value = _state.value.copy(signalingStatus = statusText)
                return
            }
            webrtc.close()
            closeDaemonSocket()
            _state.value = _state.value.copy(
                webrtcState = "IDLE",
                transportPath = "unknown",
            )
        }
    }

    override fun onSignalMessage(signalType: String, msg: JSONObject) {
        val negotiationId = msg.optString("negotiationId").ifEmpty { null }
        when (signalType) {
            "answer" -> webrtc.handleRemoteAnswer(msg.optString("sdp"), negotiationId)
            "candidate" -> webrtc.addRemoteCandidate(
                msg.optString("sdpMid").ifEmpty { null },
                msg.optInt("sdpMLineIndex", 0),
                msg.optString("candidate"),
                negotiationId,
            )
        }
    }

    override fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?) {
        when (cmdType) {
            "device.probe" -> publishReadiness()
            "session.negotiate" -> scope.launch(sessionCommands) {
                if (stopping) return@launch
                if (negotiationId != null && webrtc.hasNegotiation(negotiationId)) return@launch
                val iceRestart = payload?.optBoolean("iceRestart", false) == true
                DiagnosticLogStore.info("SIG", "recv session.negotiate", mapOf("negId" to (negotiationId?.take(8) ?: "-"), "iceRestart" to iceRestart))
                val wifi = networkGuard.refresh()
                if (!wifi.wifiConnected || wifi.links.isEmpty()) {
                    val diagnosis = HotspotNetworkGuard.diagnoseNetworkMismatch(wifi, emptyList(), false)
                    _state.value = _state.value.copy(wifi = wifi)
                    onNetworkMismatch(diagnosis)
                    signaling.sendCommand("network.mismatch", JSONObject().apply {
                        put("reason", diagnosis.reason)
                        put("detail", diagnosis.detail)
                    }, negotiationId)
                    return@launch
                }
                _state.value = _state.value.copy(
                    wifi = wifi,
                    networkMismatch = null,
                    lastError = null,
                )
                if (!ensureDaemonConnected()) {
                    val detail = "手机投屏服务未启动。请在手机 App 内重新激活无线调试或 ADB 后重试。"
                    _state.value = _state.value.copy(lastError = detail)
                    signaling.sendCommand("session.unavailable", JSONObject().put("detail", detail), negotiationId)
                    return@launch
                }
                webrtc.startOffer(iceRestart, negotiationId)
            }
            "network.mismatch" -> scope.launch(sessionCommands) {
                if (stopping || webrtc.isDataPlaneActive()) return@launch
                val reason = payload?.optString("reason").orEmpty()
                val detail = payload?.optString("detail").orEmpty()
                    .ifBlank { "对端报告局域网直连失败，已停止本次协商" }
                Log.w(TAG, "Received remote network.mismatch (reason=$reason): closing PeerConnection")
                webrtc.close()
                closeDaemonSocket()
                val wifi = networkGuard.refresh()
                val currentMismatch = _state.value.networkMismatch
                _state.value = _state.value.copy(
                    webrtcState = "IDLE",
                    transportPath = "unknown",
                    wifi = wifi,
                    networkMismatch = currentMismatch ?: NetworkMismatchDiagnosis(
                        reason = reason.ifBlank { "remote_mismatch" },
                        phoneWifiIp = wifi.wifiIp,
                        detail = detail,
                    ),
                    lastError = _state.value.lastError ?: detail,
                )
            }
            "session.end" -> scope.launch(sessionCommands) {
                webrtc.close()
                closeDaemonSocket()
                _state.value = _state.value.copy(
                    webrtcState = "IDLE",
                    transportPath = "unknown",
                    networkMismatch = null,
                    lastError = null,
                )
            }
        }
    }

    // --- WebRtcCastListener ---

    override fun onConnectionState(state: String) {
        _state.value = _state.value.copy(
            webrtcState = state,
            networkMismatch = if (state == "CONNECTED") null else _state.value.networkMismatch,
            lastError = if (state == "CONNECTED") null else _state.value.lastError,
        )
    }

    override fun onTransportPathChanged(path: String) {
        _state.value = _state.value.copy(transportPath = path)
    }

    override fun onDataPlaneFailed(reason: String) {
        Log.w(TAG, "WebRTC data plane unrecoverable: $reason")
        webrtc.close()
        closeDaemonSocket()
        _state.value = _state.value.copy(
            webrtcState = "IDLE",
            transportPath = "unknown",
            lastError = reason,
        )
    }

    override fun onNetworkMismatch(diagnosis: NetworkMismatchDiagnosis) {
        _state.value = _state.value.copy(
            networkMismatch = diagnosis,
            lastError = diagnosis.detail,
        )
    }

    override fun onNegotiationFailed(reason: String) {
        _state.value = _state.value.copy(webrtcState = "FAILED", lastError = reason)
    }

    override fun onRequestKeyFrame(slotIndex: Int) {
        val stageId = NioCastProtocol.slotIndexToStageId(slotIndex)
        forwardControlToDaemon(
            JSONObject().apply {
                put("cmd", NcCmd.STREAM_QUALITY)
                put("stageId", stageId)
                put("requestKeyFrame", true)
            },
        )
    }

    override fun onControlMessage(json: JSONObject) {
        when (json.optString("cmd")) {
            NcCmd.APPS_LIST_REQ -> scope.launch {
                val resp = JSONObject().apply {
                    put("cmd", NcCmd.APPS_LIST_RES)
                    put("apps", appCatalog.listLaunchableApps())
                }
                webrtc.sendControlJson(resp)
            }
            NcCmd.APPS_ICON_REQ -> scope.launch {
                val pkg = json.optString("packageName")
                val icon = appCatalog.getAppIconDataUrl(pkg)
                if (icon != null) {
                    webrtc.sendControlJson(
                        JSONObject().apply {
                            put("cmd", NcCmd.APPS_ICON_RES)
                            put("packageName", pkg)
                            put("dataUrl", icon)
                        },
                    )
                }
            }
            NcCmd.AUDIO_OUTPUT -> {
                val toCar = json.optString("route", "device") == "car"
                setAudioRoute(audioToCar = toCar, notifyWeb = false)
            }
            NcCmd.SESSION_TERMINATE -> {
                Log.i(TAG, "Received session.terminate over nc.control")
                scope.launch(sessionCommands) {
                    webrtc.close()
                    closeDaemonSocket()
                    _state.value = _state.value.copy(
                        webrtcState = "IDLE",
                        transportPath = "unknown",
                        networkMismatch = null,
                        lastError = null,
                    )
                }
            }
            NcCmd.STREAM_QUALITY -> {
                val tp = json.optString("transportPath", "")
                if (tp.isNotBlank()) {
                    webrtc.updateTransportPath(tp)
                }
                forwardControlToDaemon(json)
            }
            else -> forwardControlToDaemon(json)
        }
    }

    // --- DisplayHostDaemon Loopback IPC ("NC" 20 B Fixed Header) ---

    @Synchronized
    private fun ensureDaemonConnected(): Boolean {
        if (daemonSocket != null) return true
        val sock = privilege.ensureDaemonAndConnect() ?: return false
        runCatching { sock.receiveBufferSize = 512 * 1024 }
        daemonSocket = sock
        scope.launch { readDaemonLoop(sock) }
        if (_state.value.audioToCar) {
            forwardControlToDaemon(
                JSONObject().apply {
                    put("cmd", NcCmd.AUDIO_OUTPUT)
                    put("route", "car")
                },
            )
        }
        return true
    }

    private fun forwardControlToDaemon(json: JSONObject) {
        val sock = daemonSocket ?: return
        daemonWriteExecutor.execute {
            if (daemonSocket !== sock) return@execute
            try {
                val payload = json.toString().toByteArray(Charsets.UTF_8)
                val packet = NioCastProtocol.encodeLoopbackFrame(
                    streamType = LoopbackStreamType.CONTROL_JSON,
                    payload = payload,
                )
                sock.outputStream.write(packet)
                sock.outputStream.flush()
            } catch (t: Throwable) {
                Log.w(TAG, "forwardControlToDaemon failed: ${t.message}")
                closeDaemonSocket(sock)
            }
        }
    }

    private fun readDaemonLoop(sock: Socket) {
        val headerBuf = ByteArray(NioCastProtocol.LOOPBACK_HEADER_SIZE)
        var disconnectError: String? = null
        try {
            val dataIn = DataInputStream(BufferedInputStream(sock.inputStream, 65_536))
            while (true) {
                val frame = NioCastProtocol.readLoopbackFrame(dataIn, headerBuf) ?: break
                if (daemonSocket !== sock) break
                val h = frame.header
                when (h.streamType) {
                    LoopbackStreamType.VIDEO_0,
                    LoopbackStreamType.VIDEO_1,
                    LoopbackStreamType.VIDEO_2,
                    -> {
                        val slot = h.slotId.coerceIn(0, 2)
                        val vFlags = NioCastProtocol.loopbackToVideoFlags(h.flags)
                        webrtc.sendVideoFrame(slot, h.seq, h.ptsUs, vFlags, frame.payload)
                    }
                    LoopbackStreamType.AUDIO_OPUS -> {
                        val aFlags = NioCastProtocol.loopbackToAudioFlags(h.flags)
                        webrtc.sendAudioPacket(h.seq, h.ptsUs, aFlags, frame.payload)
                    }
                    LoopbackStreamType.CONTROL_JSON -> {
                        runCatching {
                            val json = JSONObject(String(frame.payload, Charsets.UTF_8))
                            webrtc.sendControlJson(json)
                        }
                    }
                    LoopbackStreamType.DAEMON_TELEMETRY -> {
                        emitMergedTelemetry(frame.payload)
                    }
                }
            }
        } catch (t: Throwable) {
            disconnectError = t.message
            Log.w(TAG, "readDaemonLoop ended with error: ${t.message}")
        } finally {
            Log.i(TAG, "readDaemonLoop exited, closing daemonSocket")
            val unexpected = !stopping && webrtc.isDataPlaneActive()
            val wasCurrent = closeDaemonSocket(sock)
            if (wasCurrent && unexpected) {
                val detail = disconnectError?.takeIf { it.isNotBlank() }?.let { " ($it)" }.orEmpty()
                _state.value = _state.value.copy(
                    lastError = "后台显示守护进程已断开$detail，请重新开始投屏或重新激活",
                )
            }
        }
    }

    private fun emitMergedTelemetry(daemonPayload: ByteArray) {
        try {
            val daemonJson = JSONObject(String(daemonPayload, Charsets.UTF_8))
            val dcStats = webrtc.collectChannelStats()
            val wifi = networkGuard.refresh()

            val inSlots = daemonJson.optJSONArray("slots") ?: JSONArray()
            val outSlots = JSONArray()
            for (i in 0 until inSlots.length()) {
                val s = inSlots.optJSONObject(i) ?: continue
                val slotIdx = s.optInt("slot", i).coerceIn(0, 2)
                outSlots.put(
                    JSONObject().apply {
                        put("slot", slotIdx)
                        put("encodeFps", s.optDouble("encodeFps", 0.0))
                        put("encodeBitrateBps", s.optLong("encodeBitrateBps", 0L))
                        put("dcBufferedBytes", dcStats.videoBufferedBytes[slotIdx])
                        put("daemonDrops", s.optLong("daemonDrops", 0L))
                        put("sendDrops", dcStats.videoSendDrops[slotIdx])
                    },
                )
            }

            val inAudio = daemonJson.optJSONObject("audio") ?: JSONObject()
            val outAudio = JSONObject().apply {
                put("captured", inAudio.optLong("captured", 0L))
                put("silenceSkipped", inAudio.optLong("silenceSkipped", 0L))
                put("dropped", inAudio.optLong("dropped", 0L) + dcStats.audioSendDrops)
                put("dcBufferedBytes", dcStats.audioBufferedBytes)
                val reason = inAudio.optString("unsupportedReason", "")
                if (reason.isNotBlank()) {
                    put("unsupportedReason", reason)
                }
            }

            val outDevice = JSONObject().apply {
                put("thermalStatus", thermalStatus)
                wifi.wifiFreqMhz?.let { put("wifiFreqMhz", it) }
                put("wifiBand", wifi.wifiBand)
                wifi.wifiRssiDbm?.let { put("wifiRssiDbm", it) }
                wifi.wifiLinkMbps?.let { put("wifiLinkMbps", it) }
            }

            val telemetry = JSONObject().apply {
                put("cmd", NcCmd.STREAM_TELEMETRY)
                put("slots", outSlots)
                put("audio", outAudio)
                put("device", outDevice)
            }
            webrtc.sendControlJson(telemetry)
        } catch (t: Throwable) {
            Log.w(TAG, "emitMergedTelemetry failed: ${t.message}")
        }
    }

    @Synchronized
    private fun closeDaemonSocket(expected: Socket? = null): Boolean {
        val current = daemonSocket ?: return false
        if (expected != null && current !== expected) return false
        daemonSocket = null
        runCatching { current.close() }
        return true
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            mgr.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "NIO Cast 车机投屏服务",
                    NotificationManager.IMPORTANCE_LOW,
                ),
            )
        }
    }

    private fun buildNotification(text: String): Notification {
        val toggleIntent = Intent(this, NioCastSessionService::class.java).apply {
            action = ACTION_TOGGLE_AUDIO_ROUTE
        }
        val togglePi = PendingIntent.getService(
            this,
            2001,
            toggleIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val actionLabel = if (_state.value.audioToCar) "切回手机扬声器" else "切到车机播放"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("NIO Cast 热点投屏中")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_lock_silent_mode_off, actionLabel, togglePi)
            .build()
    }
}
