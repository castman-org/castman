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
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.service.quicksettings.TileService
import android.util.Log
import java.net.Socket
import androidx.core.app.NotificationCompat
import com.niocast.apps.AppCatalogManager
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.protocol.CtrlCmd
import com.niocast.protocol.PacketProtocol
import com.niocast.protocol.PacketType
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
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder

data class CastServiceState(
    val running: Boolean = false,
    val roomId: String = "",
    val signalingStatus: String = "未连接",
    val webrtcState: String = "IDLE",
    val transportPath: String = "unknown",
    val turnProvider: String = "-",
    val audioToWeb: Boolean = true,
    val activation: ActivationSnapshot? = null,
    val lastError: String? = null,
)

/**
 * Foreground service keeping signaling, CastDaemon Unix socket, and public WebRTC/TURN
 * streaming alive even when the phone screen is turned off (`scrcpy_screen_switch`).
 */
class CastForegroundService : Service(), SignalingListener, WebRtcCastListener {

    companion object {
        const val ACTION_CONNECT = "com.niocast.ACTION_CONNECT"
        const val ACTION_STOP = "com.niocast.ACTION_STOP"
        const val ACTION_TOGGLE_AUDIO_ROUTE = "com.niocast.ACTION_TOGGLE_AUDIO_ROUTE"
        const val ACTION_SET_AUDIO_ROUTE = "com.niocast.ACTION_SET_AUDIO_ROUTE"
        const val EXTRA_SERVER_URL = "server_url"
        const val EXTRA_ROOM_ID = "room_id"
        const val EXTRA_PASSCODE = "passcode"
        const val EXTRA_AUDIO_TO_WEB = "audio_to_web"
        private const val CHANNEL_ID = "cast_vehicle_cloud"
        private const val NOTIF_ID = 1001

        private val _state = MutableStateFlow(CastServiceState())
        val state: StateFlow<CastServiceState> = _state
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var privilege: PrivilegeManager
    private lateinit var appCatalog: AppCatalogManager
    private lateinit var signaling: EdgeSignalingClient
    private lateinit var webrtc: WebRtcCastManager

    @Volatile
    private var daemonSocket: Socket? = null
    @Volatile
    private var stopping: Boolean = false
    private var pendingStopJob: Job? = null
    private val daemonWriteExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var mediaSession: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        privilege = PrivilegeManager(this)
        appCatalog = AppCatalogManager(this)
        signaling = EdgeSignalingClient(this)
        webrtc = WebRtcCastManager(this, signaling, this)
        ensureNotificationChannel()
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
                setAudioRoute(audioToWeb = !_state.value.audioToWeb, notifyWeb = true)
            }
            ACTION_SET_AUDIO_ROUTE -> {
                val toWeb = intent.getBooleanExtra(EXTRA_AUDIO_TO_WEB, true)
                setAudioRoute(audioToWeb = toWeb, notifyWeb = true)
            }
            ACTION_CONNECT -> {
                val serverUrl = intent.getStringExtra(EXTRA_SERVER_URL).orEmpty()
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID).orEmpty()
                val passcode = intent.getStringExtra(EXTRA_PASSCODE).orEmpty()
                acquireKeepAliveLocks()
                val notif = buildNotification("正在连接公网信令 ($roomId)…")
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIF_ID,
                        notif,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    )
                } else {
                    startForeground(NOTIF_ID, notif)
                }
                connectRoom(serverUrl, roomId, passcode)
            }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        stopCastingInternal(notifyRemote = !stopping)
        webrtc.shutdown()
        signaling.shutdown()
        daemonWriteExecutor.shutdownNow()
        scope.cancel()
        super.onDestroy()
    }

    private fun connectRoom(serverUrl: String, roomId: String, passcode: String) {
        stopping = false
        pendingStopJob?.cancel()
        pendingStopJob = null
        scope.launch {
            val act = privilege.probeActivation()
            _state.value = _state.value.copy(
                running = true,
                roomId = roomId,
                signalingStatus = "正在连接信令…",
                audioToWeb = true,
                activation = act,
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
                    put("type", CtrlCmd.STOP_CASTING)
                    put("reason", reason)
                },
            )
        } catch (_: Throwable) {
            false
        }
        try {
            signaling.sendCmd("stopCasting", JSONObject().put("reason", reason))
        } catch (_: Throwable) {
        }
        return sentOverDc
    }

    private fun stopCastingInternal(notifyRemote: Boolean = true) {
        if (notifyRemote) {
            notifyRemoteStopCasting("phone_user_stop")
        }
        webrtc.close()
        closeDaemonSocket()
        signaling.disconnect()
        releaseKeepAliveLocks()
        _state.value = CastServiceState(running = false, activation = privilege.probeActivation())
        requestTileRefresh()
    }

    private fun setAudioRoute(audioToWeb: Boolean, notifyWeb: Boolean) {
        val target = if (audioToWeb) "web" else "phone"
        _state.value = _state.value.copy(audioToWeb = audioToWeb)
        val cmd = JSONObject().apply {
            put("type", CtrlCmd.AUDIO_ROUTE)
            put("target", target)
        }
        forwardControlToDaemon(cmd)
        if (notifyWeb) {
            webrtc.sendControlJson(cmd)
        }
        refreshNotification()
        requestTileRefresh()
        Log.i("NioCastSvc", "Audio route switched -> $target")
    }

    private fun refreshNotification() {
        if (!_state.value.running) return
        try {
            val mgr = getSystemService(NotificationManager::class.java)
            val routeText = if (_state.value.audioToWeb) "声音：车机/网页播放" else "声音：手机扬声器/蓝牙"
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

    private fun acquireKeepAliveLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "niocast:cast_wakelock")
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(12 * 60 * 60 * 1000L)
            }
        } catch (t: Throwable) {
            Log.w("NioCastSvc", "wakeLock acquire failed: ${t.message}")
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
            Log.w("NioCastSvc", "wifiLock acquire failed: ${t.message}")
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
            Log.w("NioCastSvc", "mediaSession init failed: ${t.message}")
        }
    }

    private fun releaseKeepAliveLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {
        }
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Throwable) {
        }
        try {
            mediaSession?.isActive = false
            mediaSession?.release()
        } catch (_: Throwable) {
        }
        mediaSession = null
    }

    // --- SignalingListener ---

    override fun onSignalingConnected(roomId: String) {
        Log.i("NioCastSvc", "Signaling connected: room=$roomId")
        scope.launch {
            val act = privilege.probeActivation()
            _state.value = _state.value.copy(
                signalingStatus = "已连接房间 $roomId",
                webrtcState = webrtc.currentDisplayState(),
                transportPath = webrtc.getTransportPath(),
                activation = act,
            )
            signaling.sendCmd("activationStatus", act.toJson())
        }
    }

    override fun onSignalingDisconnected(reason: String) {
        Log.w("NioCastSvc", "Signaling disconnected: $reason (dataPlaneActive=${webrtc.isDataPlaneActive()}, path=${webrtc.getTransportPath()})")
        // NEVER overwrite `webrtcState` on signaling drops — WebRTC LAN/P2P data plane is independent!
        val statusText = when {
            webrtc.isDataPlaneActive() && webrtc.isLanDirect() ->
                "公网信令断开（LAN 直连运行中，后台重连…）"
            webrtc.isDataPlaneActive() ->
                "公网信令断开（投屏运行中，后台重连…）"
            else ->
                "信令断开（重连中）: $reason"
        }
        _state.value = _state.value.copy(
            signalingStatus = statusText,
        )
    }

    override fun onPeerJoined(role: String, name: String) {
        Log.i("NioCastSvc", "Peer joined: role=$role name=$name")
        if (role == "web") {
            scope.launch {
                val act = privilege.probeActivation()
                _state.value = _state.value.copy(
                    signalingStatus = "已连接房间 ${_state.value.roomId}",
                    activation = act,
                )
                signaling.sendCmd("activationStatus", act.toJson())
            }
        }
    }

    override fun onPeerLeft(role: String, name: String) {
        Log.w("NioCastSvc", "Peer left: role=$role name=$name")
        if (role == "web") {
            if (WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(
                    hasPeerConnection = webrtc.hasPeerConnection(),
                    effectiveWebRtcState = webrtc.currentDisplayState(),
                )
            ) {
                Log.i(
                    "NioCastSvc",
                    "Ignoring signaling peerLeft(web): WebRTC data plane still active (state=${webrtc.currentDisplayState()}, path=${webrtc.getTransportPath()})",
                )
                val statusText = if (webrtc.isLanDirect()) {
                    "对端信令离线（LAN 直连不受影响）"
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
        when (signalType) {
            "answer" -> webrtc.handleRemoteAnswer(msg.optString("sdp"))
            "candidate" -> webrtc.addRemoteCandidate(
                msg.optString("sdpMid").ifEmpty { null },
                msg.optInt("sdpMLineIndex", 0),
                msg.optString("candidate"),
            )
        }
    }

    override fun onCommandMessage(cmdType: String, payload: JSONObject?) {
        when (cmdType) {
            "activationProbe" -> scope.launch {
                val act = privilege.probeActivation()
                _state.value = _state.value.copy(activation = act)
                signaling.sendCmd("activationStatus", act.toJson())
            }
            "startOffer" -> scope.launch {
                val iceRestart = payload?.optBoolean("iceRestart", false) == true
                if (!ensureDaemonConnected()) {
                    _state.value = _state.value.copy(
                        lastError = "未激活无线调试或 ADB 5555，请先在 App 首页完成激活",
                    )
                    return@launch
                }
                webrtc.startOffer(iceRestart)
            }
            "stopCasting" -> {
                webrtc.close()
                closeDaemonSocket()
                _state.value = _state.value.copy(
                    webrtcState = "IDLE",
                    transportPath = "unknown",
                    lastError = null,
                )
            }
        }
    }

    // --- WebRtcCastListener ---

    override fun onConnectionState(state: String) {
        _state.value = _state.value.copy(
            webrtcState = state,
            lastError = if (state == "CONNECTED") null else _state.value.lastError,
        )
    }

    override fun onTransportPathChanged(path: String) {
        _state.value = _state.value.copy(transportPath = path)
    }

    override fun onDataPlaneFailed(reason: String) {
        Log.w("NioCastSvc", "WebRTC data plane unrecoverable: $reason")
        webrtc.close()
        closeDaemonSocket()
        _state.value = _state.value.copy(
            webrtcState = "IDLE",
            transportPath = "unknown",
            lastError = reason,
        )
    }

    override fun onTurnProviderResolved(provider: String, hasTurn: Boolean) {
        _state.value = _state.value.copy(
            turnProvider = if (hasTurn) provider else "$provider (仅STUN)",
        )
    }

    override fun onControlMessage(json: JSONObject) {
        when (json.optString("type")) {
            CtrlCmd.REQUEST_ALL_APPS -> scope.launch {
                val resp = JSONObject().apply {
                    put("type", CtrlCmd.RESPONSE_ALL_APPS)
                    put("listapp", appCatalog.listLaunchableApps())
                }
                webrtc.sendControlJson(resp)
            }
            CtrlCmd.GET_APP_ICON -> scope.launch {
                val pkg = json.optString("packageName")
                val icon = appCatalog.getAppIconDataUrl(pkg)
                if (icon != null) {
                    webrtc.sendControlJson(
                        JSONObject().apply {
                            put("type", CtrlCmd.RESPONSE_APP_ICON)
                            put("packageName", pkg)
                            put("icon", icon)
                        },
                    )
                }
            }
            CtrlCmd.AUDIO_ROUTE -> {
                val toWeb = json.optString("target", "web") != "phone"
                setAudioRoute(audioToWeb = toWeb, notifyWeb = false)
            }
            CtrlCmd.STOP_CASTING -> {
                Log.i("NioCastSvc", "Received STOP_CASTING over WebRTC DataChannel")
                // Close WebRTC off the native signaling_thread callback to avoid re-entrant close races
                scope.launch {
                    webrtc.close()
                    closeDaemonSocket()
                    _state.value = _state.value.copy(
                        webrtcState = "IDLE",
                        transportPath = "unknown",
                        lastError = null,
                    )
                }
            }
            CtrlCmd.BITRATE_CONTROL -> {
                val tp = json.optString("transportPath", "")
                if (tp.isNotBlank()) {
                    webrtc.updateTransportPath(tp)
                }
                forwardControlToDaemon(json)
            }
            else -> forwardControlToDaemon(json)
        }
    }

    // --- Daemon LocalSocket Bridge ---

    private fun ensureDaemonConnected(): Boolean {
        if (daemonSocket != null) return true
        val sock = privilege.ensureDaemonAndConnect() ?: return false
        daemonSocket = sock
        scope.launch { readDaemonLoop(sock) }
        return true
    }

    private fun forwardControlToDaemon(json: JSONObject) {
        // NEVER block WebRTC's signaling_thread on socket I/O!
        daemonWriteExecutor.execute {
            val sock = daemonSocket ?: return@execute
            try {
                val packet = PacketProtocol.encodeInnerPacket(
                    PacketType.CONTROL,
                    json.toString().toByteArray(Charsets.UTF_8),
                )
                sock.outputStream.write(packet)
                sock.outputStream.flush()
            } catch (_: Throwable) {
                closeDaemonSocket()
            }
        }
    }

    private fun readDaemonLoop(sock: Socket) {
        val parser = PacketProtocol.StreamParser()
        val buf = ByteArray(65_536)
        try {
            val input = sock.inputStream
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                val packets = parser.push(buf.copyOf(n))
                for (pkt in packets) {
                    if (pkt.type == PacketType.VIDEO_0 ||
                        pkt.type == PacketType.VIDEO_1 ||
                        pkt.type == PacketType.VIDEO_2
                    ) {
                        if (pkt.data.size > 8) {
                            val ptsUs = ByteBuffer.wrap(pkt.data, 0, 8)
                                .order(ByteOrder.BIG_ENDIAN).long
                            val h264 = pkt.data.copyOfRange(8, pkt.data.size)
                            webrtc.sendVideoFrame(pkt.type, h264, ptsUs)
                        }
                    } else if (pkt.type == PacketType.AUDIO_OPUS) {
                        if (pkt.data.size > 8) {
                            webrtc.sendAudioOpusPacket(pkt.data)
                        }
                    }
                }
            }
        } catch (t: Throwable) {
            Log.w("NioCastSvc", "readDaemonLoop ended with error: ${t.message}")
        } finally {
            Log.i("NioCastSvc", "readDaemonLoop exited, closing daemonSocket")
            closeDaemonSocket()
        }
    }

    private fun closeDaemonSocket() {
        try {
            daemonSocket?.close()
        } catch (_: Throwable) {
        }
        daemonSocket = null
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            mgr.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "NIO Cast 公网投屏服务",
                    NotificationManager.IMPORTANCE_LOW,
                ),
            )
        }
    }

    private fun buildNotification(text: String): Notification {
        val toggleIntent = Intent(this, CastForegroundService::class.java).apply {
            action = ACTION_TOGGLE_AUDIO_ROUTE
        }
        val togglePi = PendingIntent.getService(
            this,
            2001,
            toggleIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val actionLabel = if (_state.value.audioToWeb) "切回手机扬声器" else "切到网页播放"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("NIO Cast 投屏中")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_lock_silent_mode_off, actionLabel, togglePi)
            .build()
    }
}
