package org.castman.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.service.quicksettings.TileService
import android.util.Log
import androidx.core.app.NotificationCompat
import java.util.concurrent.ConcurrentHashMap
import org.castman.BuildConfig
import org.castman.R
import org.castman.apps.AppCatalogManager
import org.castman.dlna.DlnaCastBridge
import org.castman.network.DiagnosticLogStore
import org.castman.network.HotspotNetworkGuard
import org.castman.network.HotspotWifiSnapshot
import org.castman.network.NetworkMismatchDiagnosis
import org.castman.privilege.ActivationSnapshot
import org.castman.privilege.PrivilegeManager
import org.castman.protocol.LoopbackStreamType
import org.castman.protocol.NcCmd
import org.castman.protocol.WireNegotiation
import org.castman.protocol.CastmanProtocol
import org.castman.signaling.BrowserWakeMonitor
import org.castman.signaling.EdgeSignalingClient
import org.castman.signaling.PairingStore
import org.castman.signaling.SignalingListener
import org.castman.signaling.WebPresenceState
import org.castman.signaling.WebPresenceTracker
import org.castman.webrtc.WebRtcCastListener
import org.castman.webrtc.WebRtcCastManager
import org.castman.webrtc.WebRtcSessionPolicy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

enum class SignalingConnectionState {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
    RECONNECTING,
    STANDBY,
    ERROR,
}

data class CastLiveMetrics(
    val touchAccepted: Boolean? = null,
    val activeSlots: Int = 0,
    val encodeFps: Double = 0.0,
    val bitrateMbps: Double = 0.0,
    val rttMs: Int? = null,
)

data class CastServiceState(
    val running: Boolean = false,
    val paired: Boolean = false,
    val roomId: String = "",
    val browserLabel: String = "",
    val pairEpoch: Int = 0,
    val webOnline: Boolean = false,
    val webChecking: Boolean = false,
    val casting: Boolean = false,
    val castPaused: Boolean = false,
    val backgroundStandby: Boolean = false,
    val pendingRemoteCast: Boolean = false,
    val castRequestPending: Boolean = false,
    val notificationAccessGranted: Boolean = false,
    val signalingState: SignalingConnectionState = SignalingConnectionState.DISCONNECTED,
    val signalingStatus: String = "未连接",
    val signalingError: String? = null,
    val webrtcState: String = "IDLE",
    val transportPath: String = "unknown",
    val audioToCar: Boolean = false,
    val activation: ActivationSnapshot? = null,
    val wifi: HotspotWifiSnapshot = HotspotWifiSnapshot(),
    val thermalStatus: Int = 0,
    val liveMetrics: CastLiveMetrics = CastLiveMetrics(),
    val networkMismatch: NetworkMismatchDiagnosis? = null,
    val lastError: String? = null,
    val carBluetoothConnected: Boolean = false,
    val carBluetoothDeviceName: String = "",
    val carBluetoothKeepAliveActive: Boolean = false,
)

/**
 * Foreground session service maintaining lightweight Cloudflare signaling standby when paired,
 * bidirectional unpair synchronization, notification forwarding, DisplayHostDaemon loopback IPC,
 * car-hotspot Wi-Fi hold, and host-only WebRTC streaming when casting is active.
 */
class CastmanSessionService : Service(), SignalingListener, WebRtcCastListener {

    enum class ScreenReceiverDecision {
        NONE,
        RESTORE_POWER_ON,
    }

    companion object {
        private const val TAG = "CastmanSvc"
        const val ACTION_CONNECT = "org.castman.ACTION_CONNECT"
        const val ACTION_APP_FOREGROUND = "org.castman.ACTION_APP_FOREGROUND"
        private const val ACTION_OFFLINE_NOW = "org.castman.ACTION_OFFLINE_NOW"
        const val ACTION_APP_BACKGROUND = "org.castman.ACTION_APP_BACKGROUND"
        const val ACTION_REQUEST_START_CAST = "org.castman.ACTION_REQUEST_START_CAST"
        const val ACTION_TOGGLE_PAUSE_CAST = "org.castman.ACTION_TOGGLE_PAUSE_CAST"
        const val ACTION_REPOST_CAST_NOTIFICATION = "org.castman.ACTION_REPOST_CAST_NOTIFICATION"
        const val ACTION_STOP_CAST = "org.castman.ACTION_STOP_CAST"
        const val ACTION_UNPAIR = "org.castman.ACTION_UNPAIR"
        const val ACTION_STOP = "org.castman.ACTION_STOP"
        const val ACTION_TOGGLE_AUDIO_ROUTE = "org.castman.ACTION_TOGGLE_AUDIO_ROUTE"
        const val ACTION_SET_AUDIO_ROUTE = "org.castman.ACTION_SET_AUDIO_ROUTE"
        const val ACTION_CAR_BLUETOOTH_CONNECTED = "org.castman.ACTION_CAR_BLUETOOTH_CONNECTED"
        const val ACTION_REFRESH_CAR_BLUETOOTH = "org.castman.ACTION_REFRESH_CAR_BLUETOOTH"
        const val EXTRA_SERVER_URL = "server_url"
        const val EXTRA_ROOM_ID = "room_id"
        const val EXTRA_PASSCODE = "passcode"
        const val EXTRA_PAIR_EPOCH = "pair_epoch"
        const val EXTRA_BROWSER_LABEL = "browser_label"
        const val EXTRA_AUDIO_TO_CAR = "audio_to_car"
        const val EXTRA_STARTED_AS_FOREGROUND = "started_as_foreground"
        const val EXTRA_BT_ADDRESS = "bt_address"
        const val EXTRA_BT_NAME = "bt_name"
        const val EXTRA_BT_DEVICE_CLASS = "bt_device_class"
        const val EXTRA_BT_MAJOR_CLASS = "bt_major_class"
        private const val CHANNEL_ID = "castman_session"
        private const val LIVE_CHANNEL_ID = "castman_session_live"
        private const val NOTIF_ID = 1001
        private const val WAKEUP_NOTIF_ID = 1002
        private const val CAST_REQUEST_TIMEOUT_MS = 12_000L
        private const val STANDBY_STATUS_TEXT = "后台休眠（零网络开销）"
        private const val CAR_BT_OFFLINE_URI_STRING = "castman://offline/car-bt"

        private val _state = MutableStateFlow(CastServiceState())
        val state: StateFlow<CastServiceState> = _state

        @Volatile
        private var activeInstance: CastmanSessionService? = null

        fun protocolSummary() = activeInstance?.webrtc?.sessionProtocol()?.diagnostics()

        fun captureIceStatsForUpload() {
            activeInstance?.webrtc?.captureIceStatsSnapshot("manual_upload")
        }

        fun probeWebPresence() {
            activeInstance?.requestImmediateWebProbe()
        }

        fun reconnectOrProbeSignaling() {
            activeInstance?.requestReconnectOrProbeSignaling()
        }

        fun refreshWifi() {
            activeInstance?.requestWifiRefresh()
        }

        fun handleExternalBluetoothBroadcast(intent: Intent): Boolean {
            val instance = activeInstance ?: return false
            return instance.handleExternalBluetoothBroadcastInternal(intent)
        }

        fun connectedBluetoothAddresses(): Set<String> {
            return activeInstance?.carBluetoothMonitor?.currentConnectedAddresses().orEmpty()
        }

        fun postCarBluetoothWakeupNotification(
            context: Context,
            deviceName: String,
            onlineIntent: Intent,
        ) {
            runCatching {
                val mgr = context.getSystemService(NotificationManager::class.java) ?: return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    mgr.createNotificationChannel(
                        NotificationChannel(
                            LIVE_CHANNEL_ID,
                            "castman 实时投屏状态",
                            NotificationManager.IMPORTANCE_DEFAULT,
                        ).apply {
                            description = "投屏中或暂停时常驻通知与灵动岛实时展示"
                            setSound(null, null)
                            enableVibration(false)
                            setShowBadge(false)
                            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                        },
                    )
                }
                val openAppIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
                val contentPi = if (openAppIntent != null) {
                    PendingIntent.getActivity(
                        context,
                        2010,
                        openAppIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                } else {
                    null
                }
                val onlinePi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    PendingIntent.getForegroundService(
                        context,
                        2011,
                        onlineIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                } else {
                    PendingIntent.getService(
                        context,
                        2011,
                        onlineIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                }
                val label = deviceName.trim().ifBlank { "车载蓝牙" }
                val body = "已连接「$label」，点击立即上线（在设置中开启省电策略「无限制」可自动上线）"
                val notif = NotificationCompat.Builder(context, LIVE_CHANNEL_ID)
                    .setContentTitle("castman · 检测到车载蓝牙")
                    .setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                    .setSmallIcon(R.drawable.ic_stat_castman)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .apply {
                        if (contentPi != null) setContentIntent(contentPi)
                    }
                    .addAction(android.R.drawable.ic_media_play, "立即上线", onlinePi)
                    .build()
                mgr.notify(WAKEUP_NOTIF_ID, notif)
            }
        }

        internal fun decideScreenReceiverAction(
            action: String,
            stopping: Boolean,
            daemonScreenPoweredOff: Boolean,
            sinceScreenOffMs: Long,
        ): ScreenReceiverDecision {
            if (stopping || !daemonScreenPoweredOff) return ScreenReceiverDecision.NONE
            // System broadcasts can relinquish our panel, never acquire it.
            val restore = when (action) {
                Intent.ACTION_SCREEN_ON -> sinceScreenOffMs >= 2_500L
                Intent.ACTION_SCREEN_OFF -> sinceScreenOffMs >= 1_200L
                else -> false
            }
            return if (restore) ScreenReceiverDecision.RESTORE_POWER_ON else ScreenReceiverDecision.NONE
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val sessionCommands = Dispatchers.IO.limitedParallelism(1)
    private lateinit var privilege: PrivilegeManager
    private lateinit var pairingStore: PairingStore
    private val wakeMonitor by lazy {
        BrowserWakeMonitor(scope, pairingStore) { target ->
            if (!stopping && !_state.value.backgroundStandby && isSelectedRoom()) {
                val saved = pairingStore.select(target)
                connectStandbyRoom(saved.serverUrl, saved.roomId, saved.passcode, saved.pairEpoch, saved.browserLabel)
                if (!appInForeground) handleAppBackground()
            }
        }
    }

    private val browserListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == PairingStore.KEY_INACTIVE_BROWSERS) refreshWakeMonitor()
        if (key?.startsWith("edit:alias:") == true) {
            val info = pairingStore.savedBrowsers().firstOrNull { pairingStore.editKey(it) == key }
                ?: return@OnSharedPreferenceChangeListener
            if (info.roomId == activeRoomId && info.serverUrl == activeServerUrl && isSelectedRoom()) {
                val label = pairingStore.alias(info)
                _state.update { it.copy(browserLabel = label) }
                if (signaling.isConnected()) signaling.sendCommand("pairing.update_label",
                    JSONObject().put("label", label).put("browserLabelAt", PairingStore.openPrefs(this).getLong(key, 0L)))
            } else {
                wakeMonitor.restart(info)
                refreshWakeMonitor()
            }
        }
    }

    private fun refreshWakeMonitor() {
        scope.launch(Dispatchers.Main) {
            wakeMonitor.refresh(!stopping && _state.value.running && !_state.value.backgroundStandby)
        }
    }
    private lateinit var appCatalog: AppCatalogManager
    private lateinit var networkGuard: HotspotNetworkGuard
    private lateinit var signaling: EdgeSignalingClient
    private val dlnaProbe = org.castman.poc.DlnaProbe()
    @Volatile
    private var dlnaBridge: DlnaCastBridge? = null
    private lateinit var webrtc: WebRtcCastManager
    private lateinit var carBluetoothMonitor: CarBluetoothMonitor

    @Volatile
    private var carBluetoothState: CarBluetoothState = CarBluetoothState()

    @Volatile
    private var carBluetoothStandbySuppressed: Boolean = false

    @Volatile
    private var daemonSocket: Socket? = null
    @Volatile
    private var stopping: Boolean = false
    @Volatile
    private var thermalStatus: Int = 0
    @Volatile
    private var signalingTerminatedStatus: String? = null
    @Volatile
    private var activeServerUrl: String = ""
    @Volatile
    private var activePasscode: String = ""
    @Volatile
    private var activeRoomId: String = ""
    @Volatile
    private var activePairEpoch: Int = 0
    private val sessionGen = AtomicLong(0)
    private val castRequestGen = AtomicLong(0)
    @Volatile private var pendingStartId: String? = null
    private val standbyGen = AtomicLong(0)

    @Volatile
    private var appInForeground: Boolean = false

    @Volatile
    private var castStartWallClockMs: Long = 0L

    @Volatile
    private var manualCastPaused: Boolean = false
    private val slotVisibilityMap = ConcurrentHashMap<String, Boolean>()

    private var pendingStopJob: Job? = null
    private var connectRoomJob: Job? = null
    @Volatile
    private var castRequestTimeoutJob: Job? = null
    private val webPresence = WebPresenceTracker()
    private val webProbeLock = Any()
    private val webProbeGen = AtomicLong(0)
    private var webProbeJob: Job? = null
    @Volatile
    private var lastLoggedWebPresence: WebPresenceState = WebPresenceState.OFFLINE
    private val daemonWriteExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-ctrl-write").apply { isDaemon = true }
    }
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var highPerfWifiLock: WifiManager.WifiLock? = null
    private var mediaSession: MediaSession? = null
    private var thermalListener: Any? = null

    @Volatile
    private var daemonScreenPoweredOff: Boolean = false

    @Volatile
    private var daemonScreenOffAtMs: Long = 0L

    @Volatile
    private var lastPanelRenewMs = 0L
    private var screenReceiverRegistered: Boolean = false

    private val screenStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val action = intent?.action ?: return
            val now = SystemClock.elapsedRealtime()
            if (action == Intent.ACTION_SCREEN_ON) countdown?.let { updateCountdown(it) }
            val sinceOff = if (daemonScreenOffAtMs == 0L) Long.MAX_VALUE else now - daemonScreenOffAtMs
            val decision = decideScreenReceiverAction(
                action = action,
                stopping = stopping,
                daemonScreenPoweredOff = daemonScreenPoweredOff,
                sinceScreenOffMs = sinceOff,
            )
            when (decision) {
                ScreenReceiverDecision.NONE -> return
                ScreenReceiverDecision.RESTORE_POWER_ON -> {
                    Log.i(TAG, "System $action while daemonScreenPoweredOff=true; restoring physical screen power")
                    forwardControlToDaemon(
                        JSONObject().apply {
                            put("cmd", NcCmd.DEVICE_SCREEN_POWER)
                            put("poweredOn", true)
                        },
                    )
                }
            }
        }
    }

    private val notificationObserver = object : CastNotificationObserver {
        override fun onNotificationPosted(item: CastNotificationPayload) {
            if (!webrtc.isDataPlaneActive() || webrtc.sessionProtocol()?.supports("notification_sync") != true) return
            webrtc.sendControlJson(
                JSONObject().apply {
                    put("cmd", NcCmd.NOTIFICATION_POST)
                    put("notification", item.toJson())
                },
            )
        }

        override fun onNotificationRemoved(key: String) {
            if (!webrtc.isDataPlaneActive() || webrtc.sessionProtocol()?.supports("notification_sync") != true) return
            webrtc.sendControlJson(
                JSONObject().apply {
                    put("cmd", NcCmd.NOTIFICATION_REMOVE)
                    put("key", key)
                },
            )
        }
    }

    private val connectivity by lazy { getSystemService(android.net.ConnectivityManager::class.java) }
    private val defaultNetwork = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: android.net.Network) {
            DiagnosticLogStore.info("NET", "default network available")
            if (pairingStore.loadPairing() != null &&
                !stopping &&
                !_state.value.backgroundStandby &&
                signalingTerminatedStatus == null &&
                !signaling.isConnected()
            ) {
                _state.update {
                    it.copy(
                        signalingState = SignalingConnectionState.CONNECTING,
                        signalingStatus = "正在连接信令…",
                        signalingError = null,
                    )
                }
            }
            signaling.onNetworkAvailable()
            refreshWakeMonitor()
            networkGuard.refresh()
        }
        override fun onLost(network: android.net.Network) {
            DiagnosticLogStore.warn("NET", "default network lost")
            val hasActive = connectivity?.activeNetwork != null
            signaling.setOffline(!hasActive)
            if (!hasActive) scope.launch(Dispatchers.Main) { wakeMonitor.refresh(false) }
            if (!hasActive &&
                !signaling.isConnected() &&
                signalingTerminatedStatus == null &&
                !_state.value.backgroundStandby
            ) {
                _state.update {
                    it.copy(
                        signalingState = SignalingConnectionState.DISCONNECTED,
                        signalingStatus = "无可用网络",
                        signalingError = "no_network",
                    )
                }
            }
            networkGuard.refresh()
        }
    }

    override fun onCreate() {
        super.onCreate()
        DiagnosticLogStore.initialize(this)
        DiagnosticLogStore.info("APP", "service created", org.castman.AndroidBuild.details)
        scope.launch { recordSystemState() }
        activeInstance = this
        privilege = PrivilegeManager(this)
        pairingStore = PairingStore(this)
        PairingStore.openPrefs(this).registerOnSharedPreferenceChangeListener(browserListener)
        appCatalog = AppCatalogManager(this)
        networkGuard = HotspotNetworkGuard(this)
        networkGuard.startObserving()
        signaling = EdgeSignalingClient(this)
        runCatching {
            connectivity?.registerDefaultNetworkCallback(defaultNetwork)
            signaling.setOffline(connectivity?.activeNetwork == null)
        }.onFailure { Log.w(TAG, "Default network monitoring unavailable", it) }
        webrtc = WebRtcCastManager(this, signaling, networkGuard, this)
        ensureNotificationChannel()
        registerThermalListener()
        registerScreenStateReceiver()
        CastNotificationListenerService.addObserver(notificationObserver)
        carBluetoothMonitor = CarBluetoothMonitor(this, pairingStore) { btState ->
            handleCarBluetoothStateChanged(btState)
        }
        carBluetoothMonitor.start()
        carBluetoothState = carBluetoothMonitor.currentState()

        val pairedInfo = pairingStore.loadPairing()
        _state.update {
            it.copy(
                paired = pairedInfo != null,
                roomId = pairedInfo?.roomId.orEmpty(),
                browserLabel = pairedInfo?.browserLabel.orEmpty(),
                pairEpoch = pairedInfo?.pairEpoch ?: 0,
                notificationAccessGranted = CastNotificationListenerService.isNotificationAccessGranted(this),
                activation = privilege.probeActivation(),
                wifi = networkGuard.refresh(),
                thermalStatus = thermalStatus,
                carBluetoothConnected = carBluetoothState.connected,
                carBluetoothDeviceName = carBluetoothState.deviceName,
                carBluetoothKeepAliveActive = isCarBluetoothKeepAliveActive(),
            )
        }

        scope.launch {
            var previous: Map<String, Any?>? = null
            networkGuard.snapshot.collect { wifiSnap ->
                val link = mapOf("connected" to wifiSnap.wifiConnected, "ip" to wifiSnap.wifiIp,
                    "interface" to wifiSnap.interfaceName, "band" to wifiSnap.wifiBand,
                    "vpn" to wifiSnap.vpnActive, "blocked" to wifiSnap.vpnBlocksWifiBind)
                if (link != previous) {
                    DiagnosticLogStore.info("NET", "wifi changed", link + ("rssi" to wifiSnap.wifiRssiDbm))
                    previous = link
                }
                _state.update { cur ->
                    val clearNoWifiError = wifiSnap.wifiConnected &&
                        wifiSnap.links.isNotEmpty() &&
                        cur.networkMismatch?.reason == "no_wifi"
                    cur.copy(
                        wifi = wifiSnap,
                        networkMismatch = if (clearNoWifiError) null else cur.networkMismatch,
                        lastError = if (clearNoWifiError && cur.lastError == cur.networkMismatch?.detail) null else cur.lastError,
                    )
                }
            }
        }
    }

    private fun recordSystemState() {
        runCatching {
            val activity = getSystemService(android.app.ActivityManager::class.java)
            val power = getSystemService(PowerManager::class.java)
            val memory = android.app.ActivityManager.MemoryInfo().also { activity.getMemoryInfo(it) }
            DiagnosticLogStore.info("SYSTEM", "runtime", mapOf(
                "sdk" to Build.VERSION.SDK_INT, "lowMemory" to memory.lowMemory,
                "availableMiB" to (memory.availMem / 1048576), "powerSave" to power.isPowerSaveMode,
                "idle" to power.isDeviceIdleMode, "batteryExempt" to power.isIgnoringBatteryOptimizations(packageName),
                "thermal" to thermalStatus,
            ))
            if (Build.VERSION.SDK_INT >= 30) {
                val now = System.currentTimeMillis()
                for (exit in activity.getHistoricalProcessExitReasons(packageName, 0, 5)) {
                    if (now - exit.timestamp !in 0L until 86_400_000L) continue
                    DiagnosticLogStore.info("SYSTEM", "previous process exit",
                        mapOf("timestamp" to exit.timestamp, "reason" to exit.reason, "status" to exit.status,
                            "process" to exit.processName, "importance" to exit.importance,
                            "pssKb" to exit.pss, "rssKb" to exit.rss,
                            "description" to exit.description?.take(240)?.replace(Regex("""https?://\S+|/\S+|[\w.-]+@[\w.-]+"""), "[redacted]")))
                }
            }
        }.onFailure { DiagnosticLogStore.warn("SYSTEM", "runtime info unavailable") }
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        DiagnosticLogStore.warn("SYSTEM", "trim memory", mapOf("level" to level))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        DiagnosticLogStore.info("APP", "service command", mapOf("action" to intent?.action))
        if (intent == null) {
            carBluetoothMonitor.refresh()
            if (!stopping && isCarBluetoothKeepAliveActive()) {
                ensureOnlineForCarBluetooth()
                return START_STICKY
            }
            if (!_state.value.casting && !webrtc.isDataPlaneActive()) {
                stopSelf()
                return START_NOT_STICKY
            }
            return START_STICKY
        }
        when (intent.action) {
            ACTION_STOP -> {
                if (!stopping) {
                    stopping = true
                    sessionGen.incrementAndGet()
                    clearPendingCastRequest()
                    clearForegroundNotification()
                    val sentOverDc = notifyRemoteStopCasting("phone_user_stop")
                    if (sentOverDc) {
                        pendingStopJob?.cancel()
                        pendingStopJob = scope.launch {
                            delay(80)
                            if (stopping) {
                                stopAllInternal(notifyRemote = false)
                                stopSelf()
                            }
                        }
                    } else {
                        stopAllInternal(notifyRemote = false)
                        stopSelf()
                    }
                }
                return START_NOT_STICKY
            }
            ACTION_STOP_CAST -> {
                stopActiveCastKeepStandby(notifyRemote = true)
            }
            ACTION_TOGGLE_PAUSE_CAST -> {
                toggleManualPauseCast()
            }
            ACTION_OFFLINE_NOW -> {
                if (intent.data?.toString() == CAR_BT_OFFLINE_URI_STRING) {
                    carBluetoothStandbySuppressed = true
                    _state.update { it.copy(carBluetoothKeepAliveActive = false) }
                    enterBackgroundStandby(standbyGen.incrementAndGet())
                } else {
                    val timer = countdown
                    if (timer != null && intent.data == offlineUri(timer) && canGoOffline(timer)) {
                        enterBackgroundStandby(timer.generation)
                    }
                }
            }
            ACTION_REPOST_CAST_NOTIFICATION -> {
                if (!stopping && (_state.value.casting || webrtc.isDataPlaneActive())) {
                    startForegroundSafe()
                } else if (countdown != null) {
                    countdown?.let { updateCountdown(it) }
                } else if (!stopping && !appInForeground && isCarBluetoothKeepAliveActive()) {
                    runCatching { startForegroundSafe(carBluetoothOnline = true) }
                } else if (!_state.value.castRequestPending) {
                    clearForegroundNotification()
                }
            }
            ACTION_CAR_BLUETOOTH_CONNECTED -> {
                cancelCarBluetoothWakeupNotification()
                val startedAsFg = intent.getBooleanExtra(EXTRA_STARTED_AS_FOREGROUND, false)
                if (startedAsFg) {
                    runCatching { startForegroundSafe(carBluetoothOnline = true) }
                }
                val btAddress = intent.getStringExtra(EXTRA_BT_ADDRESS).orEmpty()
                if (btAddress.isNotBlank()) {
                    carBluetoothMonitor.seedConnectedDevice(
                        BluetoothDeviceSnapshot(
                            address = btAddress,
                            name = intent.getStringExtra(EXTRA_BT_NAME).orEmpty(),
                            deviceClass = intent.getIntExtra(EXTRA_BT_DEVICE_CLASS, 0),
                            majorDeviceClass = intent.getIntExtra(EXTRA_BT_MAJOR_CLASS, 0),
                            connected = true,
                        ),
                    )
                }
                if (!pairingStore.carBluetoothKeepAlive || pairingStore.loadPairing() == null) {
                    clearForegroundNotification()
                    if (!_state.value.casting && !webrtc.isDataPlaneActive()) {
                        stopSelf()
                    }
                    return START_NOT_STICKY
                }
                stopping = false
                carBluetoothStandbySuppressed = false
                cancelCountdown()
                standbyGen.incrementAndGet()
                carBluetoothMonitor.refresh()
                ensureOnlineForCarBluetooth()
            }
            ACTION_REFRESH_CAR_BLUETOOTH -> {
                carBluetoothMonitor.refresh()
            }
            ACTION_APP_FOREGROUND -> {
                handleAppForeground()
            }
            ACTION_APP_BACKGROUND -> {
                handleAppBackground()
            }
            ACTION_REQUEST_START_CAST -> {
                handleRequestStartCast()
            }
            ACTION_UNPAIR -> {
                handleLocalUnpair()
            }
            ACTION_TOGGLE_AUDIO_ROUTE -> {
                setAudioRoute(audioToCar = !_state.value.audioToCar, notifyWeb = true)
            }
            ACTION_SET_AUDIO_ROUTE -> {
                val toCar = intent.getBooleanExtra(EXTRA_AUDIO_TO_CAR, false)
                setAudioRoute(audioToCar = toCar, notifyWeb = true)
            }
            ACTION_CONNECT -> {
                val pairedInfo = pairingStore.loadPairing()
                val serverUrl = intent.getStringExtra(EXTRA_SERVER_URL)?.trim()?.trimEnd('/')
                    ?.ifBlank { pairedInfo?.serverUrl ?: BuildConfig.DEFAULT_SERVER_URL }
                    ?: pairedInfo?.serverUrl
                    ?: BuildConfig.DEFAULT_SERVER_URL
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID)?.trim()
                    ?.ifBlank { pairedInfo?.roomId.orEmpty() }
                    ?: pairedInfo?.roomId.orEmpty()
                val passcode = intent.getStringExtra(EXTRA_PASSCODE)?.trim()
                    ?: pairedInfo?.passcode.orEmpty()
                val pairEpoch = intent.getIntExtra(EXTRA_PAIR_EPOCH, pairedInfo?.pairEpoch ?: 0)
                val browserLabel = intent.getStringExtra(EXTRA_BROWSER_LABEL)?.trim()
                    ?.ifBlank { pairedInfo?.browserLabel ?: "车机浏览器" }
                    ?: pairedInfo?.browserLabel
                    ?: "车机浏览器"

                if (roomId.isBlank() || serverUrl.isBlank()) {
                    clearForegroundNotification()
                    return START_NOT_STICKY
                }

                cancelCountdown()
                appInForeground = true
                standbyGen.incrementAndGet()

                if (_state.value.running &&
                    activeRoomId == roomId &&
                    activePairEpoch == pairEpoch &&
                    activeServerUrl == serverUrl &&
                    activePasscode == passcode
                ) {
                    _state.update {
                        it.copy(
                            running = true,
                            paired = true,
                            roomId = roomId,
                            browserLabel = browserLabel,
                            pairEpoch = pairEpoch,
                            backgroundStandby = false,
                            lastError = null,
                        )
                    }
                    val phoneId = pairingStore.getOrCreatePhoneId()
                    if (connectRoomJob?.isActive == true ||
                        signaling.isConnectingOrConnectedTo(serverUrl, roomId, passcode, phoneId, pairEpoch)
                    ) {
                        if (signaling.isConnected()) {
                            _state.update {
                                it.copy(
                                    signalingState = SignalingConnectionState.CONNECTED,
                                    signalingError = null,
                                )
                            }
                            publishReadiness()
                            requestImmediateWebProbe()
                        } else {
                            _state.update {
                                it.copy(
                                    signalingState = SignalingConnectionState.CONNECTING,
                                    signalingStatus = "正在连接信令…",
                                    signalingError = null,
                                )
                            }
                        }
                    } else {
                        sessionGen.incrementAndGet()
                        clearPendingCastRequest()
                        _state.update {
                            it.copy(
                                signalingState = SignalingConnectionState.CONNECTING,
                                signalingStatus = "正在连接信令…",
                                signalingError = null,
                            )
                        }
                        signaling.connect(
                            baseUrl = serverUrl,
                            roomId = roomId,
                            passcode = passcode,
                            phoneId = phoneId,
                            pairEpoch = pairEpoch,
                        )
                    }
                    return START_NOT_STICKY
                }

                connectStandbyRoom(serverUrl, roomId, passcode, pairEpoch, browserLabel)
            }
        }
        return if (!stopping && (
                _state.value.casting ||
                    webrtc.isDataPlaneActive() ||
                    (!appInForeground && isCarBluetoothKeepAliveActive())
                )
        ) {
            START_STICKY
        } else {
            START_NOT_STICKY
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service timeout triggered (startId=$startId, fgsType=$fgsType); stopping cleanly")
        stopping = true
        stopAllInternal(notifyRemote = false)
        stopSelf()
    }

    private val localBinder = Binder()

    override fun onBind(intent: Intent?): IBinder = localBinder

    override fun onTaskRemoved(rootIntent: Intent?) {
        DiagnosticLogStore.info("APP", "task removed")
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
        stopAllInternal(notifyRemote = false)
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        dlnaProbe.close()
        closeDlnaBridge()
        DiagnosticLogStore.info("APP", "service destroyed")
        PairingStore.openPrefs(this).unregisterOnSharedPreferenceChangeListener(browserListener)
        if (activeInstance === this) activeInstance = null
        runCatching { carBluetoothMonitor.stop() }
        CastNotificationListenerService.removeObserver(notificationObserver)
        runCatching { connectivity?.unregisterNetworkCallback(defaultNetwork) }
        runCatching { networkGuard.stopObserving() }
        unregisterThermalListener()
        unregisterScreenStateReceiver()
        stopAllInternal(notifyRemote = !stopping)
        webrtc.shutdown()
        signaling.shutdown()
        daemonWriteExecutor.shutdownNow()
        scope.cancel()
        super.onDestroy()
    }

    private fun clearForegroundNotification() {
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        }
        runCatching {
            getSystemService(NotificationManager::class.java).cancel(NOTIF_ID)
        }
    }

    private fun startForegroundSafe(
        overrideText: String? = null,
        standby: StandbyCountdown? = null,
        minutes: Long = 0,
        carBluetoothOnline: Boolean = false,
    ) {
        val notif = buildNotification(overrideText, standby, minutes, carBluetoothOnline)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIF_ID,
                notif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
            )
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    @Volatile private var countdown: StandbyCountdown? = null
    private var backgroundJob: Job? = null

    private fun cancelCountdown() {
        countdown = null
        backgroundJob?.cancel()
        backgroundJob = null
    }

    private fun cancelCarBluetoothWakeupNotification() {
        runCatching {
            getSystemService(NotificationManager::class.java)?.cancel(WAKEUP_NOTIF_ID)
        }
    }

    private fun isCarBluetoothKeepAliveActive(): Boolean {
        val pairedInfo = pairingStore.loadPairing()
        return pairingStore.carBluetoothKeepAlive &&
            carBluetoothState.connected &&
            !carBluetoothStandbySuppressed &&
            pairedInfo != null &&
            pairedInfo.roomId.isNotBlank() &&
            pairedInfo.serverUrl.isNotBlank()
    }

    private fun handleExternalBluetoothBroadcastInternal(intent: Intent): Boolean {
        return carBluetoothMonitor.handleBroadcast(intent)
    }

    private fun syncIdleNotification() {
        if (!stopping && !appInForeground && isCarBluetoothKeepAliveActive()) {
            ensureCarBluetoothForegroundOrNotify()
        } else {
            clearForegroundNotification()
        }
    }

    private fun ensureCarBluetoothForegroundOrNotify() {
        val started = runCatching {
            startForegroundSafe(carBluetoothOnline = true)
            true
        }.getOrElse { t ->
            DiagnosticLogStore.warn("BT", "fgs start blocked: ${t.javaClass.simpleName}")
            false
        }
        if (!started) {
            val svcIntent = Intent(this, CastmanSessionService::class.java).apply {
                action = ACTION_CAR_BLUETOOTH_CONNECTED
                putExtra(EXTRA_STARTED_AS_FOREGROUND, true)
            }
            postCarBluetoothWakeupNotification(
                context = this,
                deviceName = carBluetoothState.deviceName,
                onlineIntent = svcIntent,
            )
        }
    }

    private fun ensureOnlineForCarBluetooth() {
        if (stopping || !isCarBluetoothKeepAliveActive()) return
        val terminalError = signalingTerminatedStatus != null &&
            signalingTerminatedStatus != STANDBY_STATUS_TEXT
        if (terminalError) return
        val pairedInfo = pairingStore.loadPairing() ?: return
        if (pairedInfo.roomId.isBlank() || pairedInfo.serverUrl.isBlank()) return

        if (!appInForeground && !_state.value.casting && !webrtc.isDataPlaneActive()) {
            val started = runCatching {
                startForegroundSafe(carBluetoothOnline = true)
                true
            }.getOrElse { t ->
                DiagnosticLogStore.warn("BT", "fgs start blocked on auto-online: ${t.javaClass.simpleName}")
                false
            }
            if (!started) {
                val svcIntent = Intent(this, CastmanSessionService::class.java).apply {
                    action = ACTION_CAR_BLUETOOTH_CONNECTED
                    putExtra(EXTRA_STARTED_AS_FOREGROUND, true)
                }
                postCarBluetoothWakeupNotification(
                    context = this,
                    deviceName = carBluetoothState.deviceName,
                    onlineIntent = svcIntent,
                )
                return
            }
        }

        cancelCountdown()
        standbyGen.incrementAndGet()
        signalingTerminatedStatus = null

        val phoneId = pairingStore.getOrCreatePhoneId()
        val sameRoom = _state.value.running &&
            !_state.value.backgroundStandby &&
            activeServerUrl == pairedInfo.serverUrl &&
            activeRoomId == pairedInfo.roomId &&
            activePasscode == pairedInfo.passcode &&
            activePairEpoch == pairedInfo.pairEpoch
        if (sameRoom &&
            (connectRoomJob?.isActive == true ||
                signaling.isConnectingOrConnectedTo(
                    pairedInfo.serverUrl,
                    pairedInfo.roomId,
                    pairedInfo.passcode,
                    phoneId,
                    pairedInfo.pairEpoch,
                ))
        ) {
            _state.update {
                it.copy(
                    backgroundStandby = false,
                    carBluetoothConnected = carBluetoothState.connected,
                    carBluetoothDeviceName = carBluetoothState.deviceName,
                    carBluetoothKeepAliveActive = isCarBluetoothKeepAliveActive(),
                )
            }
            return
        }

        connectStandbyRoom(
            serverUrl = pairedInfo.serverUrl,
            roomId = pairedInfo.roomId,
            passcode = pairedInfo.passcode,
            pairEpoch = pairedInfo.pairEpoch,
            browserLabel = pairedInfo.browserLabel.ifBlank { "车机浏览器" },
        )
    }

    private fun handleCarBluetoothStateChanged(next: CarBluetoothState) {
        val prev = carBluetoothState
        carBluetoothState = next
        if (prev.connected != next.connected) {
            carBluetoothStandbySuppressed = false
        }
        val keepAliveActive = isCarBluetoothKeepAliveActive()
        _state.update {
            it.copy(
                carBluetoothConnected = next.connected,
                carBluetoothDeviceName = next.deviceName,
                carBluetoothKeepAliveActive = keepAliveActive,
            )
        }
        if (prev.connected != next.connected) {
            DiagnosticLogStore.info(
                "BT",
                if (next.connected) "car bluetooth connected" else "car bluetooth disconnected",
                mapOf(
                    "reason" to (next.matchReason?.name?.lowercase() ?: "none"),
                    "keepAlive" to keepAliveActive,
                ),
            )
        }
        if (keepAliveActive) {
            cancelCarBluetoothWakeupNotification()
            cancelCountdown()
            val pairedInfo = pairingStore.loadPairing()
            val terminalError = signalingTerminatedStatus != null &&
                signalingTerminatedStatus != STANDBY_STATUS_TEXT
            val shouldOnline = CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = stopping,
                paired = pairedInfo != null && pairedInfo.roomId.isNotBlank() && pairedInfo.serverUrl.isNotBlank(),
                carBtKeepAliveEnabled = pairingStore.carBluetoothKeepAlive,
                carBtConnected = next.connected,
                carBtStandbySuppressed = carBluetoothStandbySuppressed,
                casting = _state.value.casting,
                dataPlaneActive = webrtc.isDataPlaneActive(),
                backgroundStandby = _state.value.backgroundStandby,
                running = _state.value.running,
                terminalNonStandbyError = terminalError,
            )
            if (shouldOnline) {
                ensureOnlineForCarBluetooth()
            } else if (!appInForeground &&
                !_state.value.casting &&
                !webrtc.isDataPlaneActive() &&
                !_state.value.castRequestPending
            ) {
                ensureCarBluetoothForegroundOrNotify()
            }
        } else if (!stopping &&
            !appInForeground &&
            !_state.value.casting &&
            !webrtc.isDataPlaneActive() &&
            !_state.value.backgroundStandby &&
            countdown == null
        ) {
            handleAppBackground()
        } else {
            refreshNotification()
        }
    }

    private fun handleAppForeground() {
        cancelCountdown()
        cancelCarBluetoothWakeupNotification()
        carBluetoothStandbySuppressed = false
        carBluetoothMonitor.refresh()
        appInForeground = true
        standbyGen.incrementAndGet()
        stopping = false
        signalingTerminatedStatus = null
        requestWifiRefresh()
        _state.update {
            it.copy(
                backgroundStandby = false,
                carBluetoothConnected = carBluetoothState.connected,
                carBluetoothDeviceName = carBluetoothState.deviceName,
                carBluetoothKeepAliveActive = isCarBluetoothKeepAliveActive(),
            )
        }
        if (_state.value.casting || webrtc.isDataPlaneActive()) {
            refreshNotification()
            return
        }
        clearForegroundNotification()
        val pairedInfo = pairingStore.loadPairing() ?: return
        if (pairedInfo.roomId.isBlank() || pairedInfo.serverUrl.isBlank()) return
        val sameRoom = _state.value.running &&
            activeServerUrl == pairedInfo.serverUrl &&
            activeRoomId == pairedInfo.roomId &&
            activePasscode == pairedInfo.passcode &&
            activePairEpoch == pairedInfo.pairEpoch
        val phoneId = pairingStore.getOrCreatePhoneId()
        if (sameRoom &&
            (connectRoomJob?.isActive == true ||
                signaling.isConnectingOrConnectedTo(
                    pairedInfo.serverUrl,
                    pairedInfo.roomId,
                    pairedInfo.passcode,
                    phoneId,
                    pairedInfo.pairEpoch,
                ))
        ) {
            if (signaling.isConnected()) {
                publishReadiness()
                requestImmediateWebProbe()
            }
            return
        }
        connectStandbyRoom(
            serverUrl = pairedInfo.serverUrl,
            roomId = pairedInfo.roomId,
            passcode = pairedInfo.passcode,
            pairEpoch = pairedInfo.pairEpoch,
            browserLabel = pairedInfo.browserLabel.ifBlank { "车机浏览器" },
        )
    }

    private fun handleAppBackground() {
        appInForeground = false
        cancelWebProbe()
        cancelCountdown()
        val pairedInfo = pairingStore.loadPairing()
        val action = CarBluetoothPolicy.decideBackgroundAction(
            stopping = stopping,
            casting = _state.value.casting,
            dataPlaneActive = webrtc.isDataPlaneActive(),
            paired = pairedInfo != null && pairedInfo.roomId.isNotBlank() && pairedInfo.serverUrl.isNotBlank(),
            carBtKeepAliveEnabled = pairingStore.carBluetoothKeepAlive,
            carBtConnected = carBluetoothState.connected,
            carBtStandbySuppressed = carBluetoothStandbySuppressed,
        )
        when (action) {
            BackgroundOnlineAction.DO_NOTHING -> return
            BackgroundOnlineAction.STAY_ONLINE_CAR_BLUETOOTH -> {
                standbyGen.incrementAndGet()
                _state.update {
                    it.copy(
                        carBluetoothConnected = carBluetoothState.connected,
                        carBluetoothDeviceName = carBluetoothState.deviceName,
                        carBluetoothKeepAliveActive = true,
                    )
                }
                ensureOnlineForCarBluetooth()
                return
            }
            BackgroundOnlineAction.START_STANDBY_COUNTDOWN -> {
                val gen = standbyGen.incrementAndGet()
                val minutes = if (pairedInfo == null) 0 else pairingStore.backgroundMinutes
                val timer = StandbyCountdown(gen, SystemClock.elapsedRealtime() + minutes * StandbyCountdown.MINUTE_MS)
                countdown = timer
                updateCountdown(timer)
            }
        }
    }

    private fun canGoOffline(timer: StandbyCountdown) =
        !stopping && !appInForeground && standbyGen.get() == timer.generation &&
            !_state.value.casting && !webrtc.isDataPlaneActive() && !_state.value.castRequestPending

    private fun updateCountdown(timer: StandbyCountdown) {
        if (timer !== countdown) return
        backgroundJob?.cancel()
        backgroundJob = scope.launch(Dispatchers.Main.immediate) {
            while (timer === countdown && !stopping && !appInForeground && standbyGen.get() == timer.generation) {
                if (_state.value.casting || webrtc.isDataPlaneActive()) return@launch
                // Keep the original deadline if a pending start request times out.
                if (_state.value.castRequestPending) {
                    delay(1_000L)
                    continue
                }
                val now = SystemClock.elapsedRealtime()
                val minutes = timer.minutesLeft(now)
                if (minutes == 0L) {
                    enterBackgroundStandby(timer.generation)
                    return@launch
                }
                runCatching { startForegroundSafe(standby = timer, minutes = minutes) }
                    .onFailure { DiagnosticLogStore.warn("APP", "background notification: ${it.message}") }
                val next = now + timer.nextTickMs(now)
                delay((next - SystemClock.elapsedRealtime()).coerceAtLeast(1L))
            }
        }
    }

    private fun offlineUri(timer: StandbyCountdown) =
        android.net.Uri.parse("castman://offline/${timer.generation}/${timer.deadlineMs}")

    private fun enterBackgroundStandby(myGen: Long) {
        if (appInForeground || standbyGen.get() != myGen || _state.value.casting ||
            webrtc.isDataPlaneActive() || _state.value.castRequestPending) return
        cancelCountdown()
        connectRoomJob?.cancel()
        connectRoomJob = null
        cancelWebProbe()
        webPresence.reset()
        lastLoggedWebPresence = WebPresenceState.OFFLINE
        clearPendingCastRequest()
        clearForegroundNotification()
        val pairedInfo = pairingStore.loadPairing()
        if (pairedInfo == null) {
            signaling.disconnect()
            return
        }
        signalingTerminatedStatus = STANDBY_STATUS_TEXT
        _state.update {
            it.copy(
                running = false,
                paired = true,
                roomId = pairedInfo.roomId,
                browserLabel = pairedInfo.browserLabel.ifBlank { it.browserLabel },
                pairEpoch = pairedInfo.pairEpoch,
                webOnline = false,
                webChecking = false,
                backgroundStandby = true,
                pendingRemoteCast = false,
                signalingState = SignalingConnectionState.STANDBY,
                signalingStatus = STANDBY_STATUS_TEXT,
                signalingError = null,
                carBluetoothKeepAliveActive = false,
            )
        }
        refreshWakeMonitor()
        scope.launch(sessionCommands) {
            if (signaling.isConnected()) {
                signaling.sendCommand("phone.standby")
                delay(80L)
            }
            if (appInForeground || standbyGen.get() != myGen || _state.value.casting || webrtc.isDataPlaneActive()) {
                return@launch
            }
            signaling.disconnect()
        }
    }

    private fun toggleManualPauseCast() {
        if (stopping || (!_state.value.casting && !webrtc.isDataPlaneActive())) return
        manualCastPaused = !manualCastPaused
        val visible = !manualCastPaused
        val policy = if (manualCastPaused) "deep" else "light"
        for (stage in CastmanProtocol.STAGE_IDS) {
            forwardControlToDaemon(
                JSONObject().apply {
                    put("cmd", NcCmd.SLOT_VISIBILITY)
                    put("stageId", stage)
                    put("visible", visible)
                    put("policy", policy)
                },
            )
        }
        val anySlotVisible = slotVisibilityMap.isEmpty() || slotVisibilityMap.values.any { it }
        _state.update { it.copy(castPaused = manualCastPaused || !anySlotVisible) }
        refreshNotification()
    }

    private fun connectStandbyRoom(
        serverUrl: String,
        roomId: String,
        passcode: String,
        pairEpoch: Int,
        browserLabel: String,
    ) {
        val gen = sessionGen.incrementAndGet()
        connectRoomJob?.cancel()
        connectRoomJob = null
        cancelWebProbe()
        webPresence.reset()
        lastLoggedWebPresence = WebPresenceState.OFFLINE
        clearPendingCastRequest()
        stopping = false
        signalingTerminatedStatus = null
        pendingStopJob?.cancel()
        pendingStopJob = null

        // If switching rooms/epochs, tear down any old media plane first
        if (_state.value.casting || webrtc.isDataPlaneActive() || daemonSocket != null) {
            releaseCastResources(notifyRemote = true)
        }

        signaling.disconnect()
        activeServerUrl = serverUrl
        activePasscode = passcode
        activeRoomId = roomId
        activePairEpoch = pairEpoch

        _state.update {
            it.copy(
                running = true,
                paired = true,
                roomId = roomId,
                browserLabel = browserLabel,
                pairEpoch = pairEpoch,
                webOnline = false,
                webChecking = false,
                casting = false,
                castPaused = false,
                backgroundStandby = false,
                pendingRemoteCast = false,
                castRequestPending = false,
                signalingState = SignalingConnectionState.CONNECTING,
                signalingStatus = "正在连接信令…",
                signalingError = null,
                webrtcState = "IDLE",
                transportPath = "unknown",
                audioToCar = false,
                thermalStatus = thermalStatus,
                liveMetrics = CastLiveMetrics(),
                networkMismatch = null,
                lastError = null,
            )
        }
        refreshWakeMonitor()
        syncIdleNotification()
        requestTileRefresh()

        val phoneId = pairingStore.getOrCreatePhoneId()
        connectRoomJob = scope.launch {
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this@CastmanSessionService)
            if (sessionGen.get() != gen || stopping) return@launch
            _state.update {
                it.copy(
                    activation = act,
                    wifi = wifi,
                    notificationAccessGranted = notifGranted,
                    thermalStatus = thermalStatus,
                )
            }
            signaling.connect(
                baseUrl = serverUrl,
                roomId = roomId,
                passcode = passcode,
                phoneId = phoneId,
                pairEpoch = pairEpoch,
            )
        }
    }

    private fun clearPendingCastRequest() {
        pendingStartId = null
        castRequestGen.incrementAndGet()
        castRequestTimeoutJob?.cancel()
        castRequestTimeoutJob = null
        if (_state.value.castRequestPending) {
            _state.update { it.copy(castRequestPending = false) }
        }
    }

    private fun scheduleCastRequestTimeout(reqGen: Long, requestId: String) {
        castRequestTimeoutJob?.cancel()
        castRequestTimeoutJob = scope.launch {
            delay(4_000)
            if (pendingStartId == requestId && castRequestGen.get() == reqGen &&
                !stopping && !_state.value.casting && signaling.refreshStandbySocket()
            ) {
                DiagnosticLogStore.warn("SIG", "no browser receipt, refreshing standby socket")
                // A fresh socket joins the same room. Never replay across cancellation or pairing changes.
                for (i in 1..20) {
                    delay(250)
                    if (pendingStartId != requestId || castRequestGen.get() != reqGen || stopping || _state.value.casting) break
                    if (signaling.isConnected() && signaling.sendCommand(
                            "session.start_request", JSONObject().put("source", "phone"), requestId,
                        )) break
                }
            }
            delay(CAST_REQUEST_TIMEOUT_MS - 4_000)
            if (castRequestGen.get() == reqGen &&
                !stopping &&
                _state.value.castRequestPending &&
                !_state.value.casting
            ) {
                castRequestTimeoutJob = null
                pendingStartId = null
                DiagnosticLogStore.warn("SIG", "browser did not initiate negotiation")
                _state.update {
                    it.copy(
                        castRequestPending = false,
                        lastError = it.lastError ?: "车机暂未响应投屏请求，请确认车机 castman 页面处于前台后重试",
                    )
                }
                refreshNotification()
            }
        }
    }

    private fun handleRequestStartCast() {
        val wasRunning = _state.value.running
        val resolution = CastStartRequestPolicy.resolve(
            state = _state.value,
            storedPairing = pairingStore.loadPairing(),
            signalingConnected = signaling.isConnected(),
            signalingRoomId = signaling.getCurrentRoomId(),
        )
        when (resolution) {
            StartCastResolution.Unpaired -> {
                clearPendingCastRequest()
                clearForegroundNotification()
                _state.update { it.copy(paired = false, roomId = "", lastError = "尚未配对车机，请先扫码配对") }
                if (!wasRunning) {
                    stopSelf()
                }
                return
            }
            is StartCastResolution.ReconnectRequired -> {
                clearPendingCastRequest()
                syncIdleNotification()
                _state.update {
                    it.copy(
                        paired = true,
                        roomId = resolution.roomId,
                        browserLabel = resolution.browserLabel,
                        pairEpoch = resolution.pairEpoch,
                        backgroundStandby = false,
                    )
                }
                val info = resolution.storedPairing
                if (info != null && info.serverUrl.isNotBlank()) {
                    connectStandbyRoom(info.serverUrl, info.roomId, info.passcode, info.pairEpoch, info.browserLabel)
                } else if (activeServerUrl.isNotBlank()) {
                    connectStandbyRoom(activeServerUrl, resolution.roomId, activePasscode, resolution.pairEpoch, resolution.browserLabel)
                }
                _state.update { it.copy(lastError = "正在重连车机信令，请稍候再试") }
                return
            }
            is StartCastResolution.CarOffline -> {
                clearPendingCastRequest()
                syncIdleNotification()
                _state.update {
                    it.copy(
                        running = true,
                        paired = true,
                        roomId = resolution.roomId,
                        browserLabel = resolution.browserLabel,
                        pairEpoch = resolution.pairEpoch,
                        lastError = "车机网页当前离线，请在车机打开 castman 页面",
                    )
                }
                return
            }
            is StartCastResolution.ReadyToRequest -> {
                if (_state.value.casting) {
                    clearPendingCastRequest()
                    return
                }
                if (_state.value.castRequestPending) {
                    return
                }
                castRequestTimeoutJob?.cancel()
                castRequestTimeoutJob = null
                val reqGen = castRequestGen.incrementAndGet()
                scope.launch(sessionCommands) {
                    if (castRequestGen.get() != reqGen || stopping || _state.value.casting) return@launch
                    val wifi = networkGuard.refresh()
                    if (castRequestGen.get() != reqGen || stopping || _state.value.casting) return@launch
                    if (!wifi.wifiConnected || wifi.links.isEmpty()) {
                        val diagnosis = HotspotNetworkGuard.diagnoseNetworkMismatch(wifi, emptyList(), false)
                        DiagnosticLogStore.warn("NET", "network mismatch", mapOf("detail" to diagnosis.detail))
                        _state.update {
                            it.copy(
                                running = true,
                                paired = true,
                                roomId = resolution.roomId,
                                browserLabel = resolution.browserLabel,
                                pairEpoch = resolution.pairEpoch,
                                wifi = wifi,
                                castRequestPending = false,
                                networkMismatch = diagnosis,
                                lastError = diagnosis.detail,
                            )
                        }
                        refreshNotification()
                        return@launch
                    }
                    val requestId = java.util.UUID.randomUUID().toString()
                    pendingStartId = requestId
                    val sent = signaling.sendCommand(
                        "session.start_request",
                        JSONObject().put("source", "phone"),
                        requestId,
                    )
                    if (!sent) {
                        pendingStartId = null
                        _state.update {
                            it.copy(
                                running = true,
                                paired = true,
                                roomId = resolution.roomId,
                                browserLabel = resolution.browserLabel,
                                pairEpoch = resolution.pairEpoch,
                                wifi = wifi,
                                castRequestPending = false,
                                networkMismatch = null,
                                lastError = "信令未就绪，请稍后重试",
                            )
                        }
                        refreshNotification()
                        return@launch
                    }
                    startForegroundSafe("正在发起投屏 · ${resolution.browserLabel.ifBlank { resolution.roomId }}")
                    _state.update {
                        it.copy(
                            running = true,
                            paired = true,
                            roomId = resolution.roomId,
                            browserLabel = resolution.browserLabel,
                            pairEpoch = resolution.pairEpoch,
                            wifi = wifi,
                            castRequestPending = true,
                            networkMismatch = null,
                            lastError = null,
                        )
                    }
                    if (castRequestGen.get() == reqGen && !stopping && !_state.value.casting) {
                        scheduleCastRequestTimeout(reqGen, requestId)
                    }
                }
            }
        }
    }

    private fun handleLocalUnpair() {
        val gen = sessionGen.incrementAndGet()
        connectRoomJob?.cancel()
        connectRoomJob = null
        cancelWebProbe()
        webPresence.reset()
        lastLoggedWebPresence = WebPresenceState.OFFLINE
        clearPendingCastRequest()
        val pairedInfo = pairingStore.loadPairing()
        val room = pairedInfo?.roomId?.ifBlank { activeRoomId }.orEmpty().ifBlank { activeRoomId }
        val epoch = pairedInfo?.pairEpoch ?: activePairEpoch
        val url = pairedInfo?.serverUrl?.ifBlank { activeServerUrl }.orEmpty()
            .ifBlank { activeServerUrl.ifBlank { BuildConfig.DEFAULT_SERVER_URL } }
        val pass = pairedInfo?.passcode ?: activePasscode

        pairingStore.clearPairing()
        stopping = true
        refreshWakeMonitor()
        standbyGen.incrementAndGet()
        activeRoomId = ""
        activePairEpoch = 0
        manualCastPaused = false
        slotVisibilityMap.clear()
        castStartWallClockMs = 0L
        clearForegroundNotification()
        _state.update {
            it.copy(
                running = false,
                paired = false,
                roomId = "",
                browserLabel = "",
                pairEpoch = 0,
                webOnline = false,
                webChecking = false,
                casting = false,
                castPaused = false,
                backgroundStandby = false,
                pendingRemoteCast = false,
                castRequestPending = false,
                signalingState = SignalingConnectionState.DISCONNECTED,
                signalingStatus = "未配对",
                signalingError = null,
                networkMismatch = null,
                lastError = null,
            )
        }

        // Revoke the captured room even if an in-flight media command is blocked.
        // Never send an unpair command through a socket that may have switched rooms.
        signaling.disconnect()
        val revoke = scope.launch {
            if (room.isNotBlank() && url.isNotBlank()) {
                signaling.unpairRoom(url, room, epoch, pass, "phone_unpaired")
            }
        }
        scope.launch(sessionCommands) {
            revoke.join()
            if (sessionGen.get() != gen) return@launch
            stopAllInternal(notifyRemote = false)
            clearForegroundNotification()
            _state.update {
                it.copy(
                    running = false,
                    paired = false,
                    roomId = "",
                    browserLabel = "",
                    pairEpoch = 0,
                    webOnline = false,
                    webChecking = false,
                    casting = false,
                    castPaused = false,
                    backgroundStandby = false,
                    pendingRemoteCast = false,
                    castRequestPending = false,
                    signalingState = SignalingConnectionState.DISCONNECTED,
                    signalingStatus = "未配对",
                    signalingError = null,
                    networkMismatch = null,
                    lastError = null,
                )
            }
            stopSelf()
        }
    }

    private fun stopActiveCastKeepStandby(notifyRemote: Boolean) {
        scope.launch(sessionCommands) {
            clearPendingCastRequest()
            manualCastPaused = false
            slotVisibilityMap.clear()
            castStartWallClockMs = 0L
            releaseCastResources(notifyRemote = notifyRemote)
            if (appInForeground || !isCarBluetoothKeepAliveActive()) {
                clearForegroundNotification()
            } else {
                ensureCarBluetoothForegroundOrNotify()
            }
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            _state.update {
                it.copy(
                    casting = false,
                    castPaused = false,
                    pendingRemoteCast = false,
                    castRequestPending = false,
                    webrtcState = "IDLE",
                    transportPath = "unknown",
                    liveMetrics = CastLiveMetrics(),
                    networkMismatch = null,
                    lastError = null,
                    activation = act,
                    wifi = wifi,
                )
            }
            requestTileRefresh()
            scope.launch(Dispatchers.Main.immediate) {
                if (!appInForeground) handleAppBackground()
            }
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

    private fun releaseCastResources(notifyRemote: Boolean) {
        if (notifyRemote) {
            notifyRemoteStopCasting("phone_user_stop")
        }
        dlnaProbe.close()
        closeDlnaBridge()
        webrtc.close()
        closeDaemonSocket()
        networkGuard.releaseWifiHold()
        releaseKeepAliveLocks()
    }

    private fun stopAllInternal(notifyRemote: Boolean = true) {
        cancelCountdown()
        connectRoomJob?.cancel()
        connectRoomJob = null
        cancelWebProbe()
        webPresence.reset()
        lastLoggedWebPresence = WebPresenceState.OFFLINE
        clearPendingCastRequest()
        manualCastPaused = false
        slotVisibilityMap.clear()
        castStartWallClockMs = 0L
        releaseCastResources(notifyRemote = notifyRemote)
        clearForegroundNotification()
        signaling.disconnect()
        activeRoomId = ""
        activePairEpoch = 0
        val pairedInfo = pairingStore.loadPairing()
        val act = privilege.probeActivation()
        val wifi = networkGuard.refresh()
        val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this)
        _state.update {
            CastServiceState(
                running = false,
                paired = pairedInfo != null,
                roomId = pairedInfo?.roomId.orEmpty(),
                browserLabel = pairedInfo?.browserLabel.orEmpty(),
                pairEpoch = pairedInfo?.pairEpoch ?: 0,
                casting = false,
                notificationAccessGranted = notifGranted,
                activation = act,
                wifi = wifi,
                thermalStatus = thermalStatus,
                carBluetoothConnected = carBluetoothState.connected,
                carBluetoothDeviceName = carBluetoothState.deviceName,
                carBluetoothKeepAliveActive = false,
            )
        }
        requestTileRefresh()
    }

    private fun setAudioRoute(audioToCar: Boolean, notifyWeb: Boolean) {
        val route = if (audioToCar) "car" else "device"
        _state.update { it.copy(audioToCar = audioToCar) }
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

    private fun refreshNotification(overrideText: String? = null) {
        val current = _state.value
        val activeCasting = !stopping && (current.casting || webrtc.isDataPlaneActive())
        if (!activeCasting) {
            if (!current.castRequestPending && countdown == null) {
                syncIdleNotification()
            }
            return
        }
        try {
            startForegroundSafe(overrideText)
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
                DiagnosticLogStore.info("SYSTEM", "thermal status", mapOf("status" to status))
                _state.update { it.copy(thermalStatus = status) }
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
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "castman:session_wakelock")
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(12 * 60 * 60 * 1000L)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "wakeLock acquire failed: ${t.message}")
        }
        activateMediaSession()
    }

    private fun registerScreenStateReceiver() {
        if (screenReceiverRegistered) return
        val filter = IntentFilter(Intent.ACTION_SCREEN_OFF).apply {
            addAction(Intent.ACTION_SCREEN_ON)
        }
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenStateReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("DEPRECATION")
                registerReceiver(screenStateReceiver, filter)
            }
            screenReceiverRegistered = true
        }.onFailure { t ->
            Log.w(TAG, "screenStateReceiver registration failed: ${t.message}")
        }
    }

    private fun unregisterScreenStateReceiver() {
        if (!screenReceiverRegistered) return
        screenReceiverRegistered = false
        runCatching { unregisterReceiver(screenStateReceiver) }
    }

    @Synchronized
    private fun updateWifiLock(active: Boolean) {
        try {
            if (!active || !_state.value.casting || stopping) {
                if (wifiLock?.isHeld == true) wifiLock?.release()
                if (highPerfWifiLock?.isHeld == true) highPerfWifiLock?.release()
                return
            }
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            if (wifiLock == null) {
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "castman:wifi_low_latency")
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                if (highPerfWifiLock == null) {
                    @Suppress("DEPRECATION")
                    highPerfWifiLock = wm.createWifiLock(
                        WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                        "castman:wifi_high_perf",
                    )
                }
                if (highPerfWifiLock?.isHeld == false) {
                    highPerfWifiLock?.acquire()
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "wifiLock acquire failed: ${t.message}")
        }
    }

    private fun activateMediaSession() {
        try {
            if (mediaSession == null) {
                mediaSession = MediaSession(this, "CastmanSession").apply {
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

    @Synchronized
    private fun releaseKeepAliveLocks() {
        signaling.lanActive = false
        runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
        runCatching { if (wifiLock?.isHeld == true) wifiLock?.release() }
        runCatching { if (highPerfWifiLock?.isHeld == true) highPerfWifiLock?.release() }
        daemonScreenPoweredOff = false
        daemonScreenOffAtMs = 0L
        lastPanelRenewMs = 0L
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
            val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this@CastmanSessionService)
            _state.update {
                it.copy(
                    activation = act,
                    wifi = wifi,
                    notificationAccessGranted = notifGranted,
                )
            }
            signaling.sendCommand(
                "device.readiness",
                act.toDeviceReadinessJson(wifi, notifGranted),
            )
        }
    }

    private fun cancelWebProbe() {
        webProbeGen.incrementAndGet()
        synchronized(webProbeLock) {
            webProbeJob?.cancel()
            webProbeJob = null
        }
    }

    private fun syncWebPresenceState() {
        val current = webPresence.state
        val online = current == WebPresenceState.ONLINE
        val checking = current == WebPresenceState.CHECKING
        if (lastLoggedWebPresence != current) {
            lastLoggedWebPresence = current
            DiagnosticLogStore.info(
                "SIG",
                "web presence",
                mapOf(
                    "state" to current.name.lowercase(),
                    "probeCapable" to webPresence.probeCapable,
                ),
            )
        }
        _state.update { state ->
            val nextStatus = when {
                signalingTerminatedStatus != null -> state.signalingStatus
                !signaling.isConnected() -> state.signalingStatus
                current == WebPresenceState.ONLINE -> "车机在线 · 已连接信令"
                current == WebPresenceState.CHECKING -> "正在确认车机状态…"
                current == WebPresenceState.UNRESPONSIVE || current == WebPresenceState.OFFLINE ->
                    if (webrtc.isDataPlaneActive()) state.signalingStatus else "已配对 · 车机离线"
                else -> state.signalingStatus
            }
            state.copy(
                webOnline = online,
                webChecking = checking,
                signalingStatus = nextStatus,
            )
        }
    }

    private fun scheduleWebProbe() {
        if (stopping || !appInForeground || !signaling.isConnected() || _state.value.backgroundStandby) {
            cancelWebProbe()
            return
        }
        val poll = webPresence.poll(
            nowMs = SystemClock.elapsedRealtime(),
            lanActive = signaling.lanActive,
        )
        if (poll.stateChanged) {
            syncWebPresenceState()
        }
        if (poll.probe && !stopping && signaling.isConnected()) {
            signaling.sendCommand(
                "device.probe",
                JSONObject().put("action", "query"),
            )
        }
        val delayMs = poll.delayMs ?: run {
            cancelWebProbe()
            return
        }
        synchronized(webProbeLock) {
            val gen = webProbeGen.incrementAndGet()
            val prev = webProbeJob
            webProbeJob = scope.launch {
                delay(delayMs.coerceAtLeast(1L))
                if (webProbeGen.get() == gen && !stopping) {
                    scheduleWebProbe()
                }
            }
            prev?.cancel()
        }
    }

    private fun recordWebContact() {
        if (webPresence.onWebActivity(SystemClock.elapsedRealtime())) {
            syncWebPresenceState()
        }
        scheduleWebProbe()
    }

    private fun requestImmediateWebProbe() {
        if (stopping || _state.value.backgroundStandby || !signaling.isConnected()) return
        if (webPresence.requestImmediateProbe(SystemClock.elapsedRealtime())) {
            syncWebPresenceState()
            scheduleWebProbe()
        }
    }

    private fun requestWifiRefresh() {
        if (stopping) return
        scope.launch(Dispatchers.IO) {
            if (!stopping) networkGuard.refresh()
        }
    }

    private fun requestReconnectOrProbeSignaling() {
        if (stopping || _state.value.backgroundStandby) return
        if (signaling.isConnected()) {
            requestImmediateWebProbe()
            return
        }
        signalingTerminatedStatus = null
        val paired = pairingStore.loadPairing() ?: return
        if (paired.roomId.isBlank() || paired.serverUrl.isBlank()) return
        _state.update {
            it.copy(
                signalingState = SignalingConnectionState.CONNECTING,
                signalingStatus = "正在重连信令…",
                signalingError = null,
            )
        }
        if (!signaling.reconnectNow()) {
            connectStandbyRoom(
                serverUrl = paired.serverUrl,
                roomId = paired.roomId,
                passcode = paired.passcode,
                pairEpoch = paired.pairEpoch,
                browserLabel = paired.browserLabel.ifBlank { "车机浏览器" },
            )
        }
    }

    private fun isSelectedRoom(): Boolean {
        val selected = pairingStore.loadPairing() ?: return false
        return selected.roomId == activeRoomId && selected.serverUrl == activeServerUrl
    }

    private fun applyPairingSnapshot(pairing: JSONObject) {
        if (!isSelectedRoom()) return
        val info = pairingStore.loadPairing() ?: return
        val pending = pairingStore.reconcileLabel(info, pairing)
        if (pending != null) signaling.sendCommand("pairing.update_label", pending)
        val label = pending?.optString("label") ?: pairing.optString("browserLabel").trim()
        val epoch = pairing.optInt("pairEpoch", 0)
        val pendingExpiresAt = pairing.optLong("pendingCastExpiresAt", 0L)
        if (pendingExpiresAt > System.currentTimeMillis()) {
            pairingStore.noteActiveWake(pairing.optLong("pendingCastRequestedAt"))
        }
        val hasPendingWake = pendingExpiresAt > System.currentTimeMillis() &&
            !_state.value.casting &&
            !webrtc.isDataPlaneActive()
        if (label.isNotEmpty()) {
            pairingStore.updateBrowserLabel(label)
        }
        if (epoch > 0) {
            pairingStore.updatePairEpoch(epoch)
            activePairEpoch = epoch
        }
        _state.update {
            it.copy(
                browserLabel = label.ifBlank { it.browserLabel },
                pairEpoch = if (epoch > 0) epoch else it.pairEpoch,
                pendingRemoteCast = hasPendingWake,
            )
        }
        refreshNotification()
    }

    // --- SignalingListener ---

    override fun onSignalingConnected(roomId: String) {
        Log.i(TAG, "Signaling connected: room=$roomId")
        DiagnosticLogStore.info("SIG", "connected room=$roomId")
        if (stopping || activeRoomId != roomId) return
        signalingTerminatedStatus = null
        scope.launch {
            val act = privilege.probeActivation()
            val wifi = networkGuard.refresh()
            val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this@CastmanSessionService)
            if (stopping || activeRoomId != roomId) return@launch
            _state.update {
                it.copy(
                    running = true,
                    paired = true,
                    roomId = roomId,
                    signalingState = SignalingConnectionState.CONNECTED,
                    signalingStatus = "已连接车机信令",
                    signalingError = null,
                    webrtcState = webrtc.currentDisplayState(),
                    transportPath = webrtc.getTransportPath(),
                    activation = act,
                    wifi = wifi,
                    notificationAccessGranted = notifGranted,
                )
            }
            signaling.sendCommand(
                "device.readiness",
                act.toDeviceReadinessJson(wifi, notifGranted),
            )
        }
    }

    override fun onSessionJoined(
        roomId: String,
        peerId: String,
        webOnline: Boolean,
        pairing: JSONObject?,
        webProbeCapable: Boolean,
    ) {
        if (stopping || activeRoomId != roomId) return
        DiagnosticLogStore.info(
            "SIG",
            "session joined",
            mapOf(
                "roomId" to roomId,
                "webOnline" to webOnline,
                "webProbeCapable" to webProbeCapable,
            ),
        )
        _state.update {
            it.copy(
                running = true,
                paired = true,
                roomId = roomId,
            )
        }
        webPresence.onSessionJoined(
            webPresent = webOnline,
            probeCapable = webProbeCapable,
            nowMs = SystemClock.elapsedRealtime(),
        )
        syncWebPresenceState()
        scheduleWebProbe()
        if (pairing != null) {
            applyPairingSnapshot(pairing)
        } else {
            refreshNotification()
        }
    }

    override fun onPairingState(pairing: JSONObject) {
        applyPairingSnapshot(pairing)
    }

    override fun onPairingUnpaired(pairEpoch: Int, reason: String, by: String) {
        if (!isSelectedRoom()) return
        Log.w(TAG, "Pairing revoked/unpaired: epoch=$pairEpoch reason=$reason by=$by")
        DiagnosticLogStore.warn("PAIR", "unpaired reason=$reason by=$by")
        sessionGen.incrementAndGet()
        standbyGen.incrementAndGet()
        connectRoomJob?.cancel()
        connectRoomJob = null
        cancelWebProbe()
        webPresence.reset()
        lastLoggedWebPresence = WebPresenceState.OFFLINE
        clearPendingCastRequest()
        signalingTerminatedStatus = "车机端已解除配对"
        pairingStore.clearPairing()
        stopping = true
        refreshWakeMonitor()
        activeRoomId = ""
        activePairEpoch = 0
        manualCastPaused = false
        slotVisibilityMap.clear()
        castStartWallClockMs = 0L
        releaseCastResources(notifyRemote = false)
        clearForegroundNotification()
        signaling.disconnect()
        val act = privilege.probeActivation()
        val wifi = networkGuard.refresh()
        val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this)
        _state.update {
            CastServiceState(
                running = false,
                paired = false,
                roomId = "",
                browserLabel = "",
                pairEpoch = 0,
                webOnline = false,
                webChecking = false,
                casting = false,
                castPaused = false,
                backgroundStandby = false,
                pendingRemoteCast = false,
                notificationAccessGranted = notifGranted,
                signalingState = SignalingConnectionState.DISCONNECTED,
                signalingStatus = "未配对",
                signalingError = null,
                activation = act,
                wifi = wifi,
                thermalStatus = thermalStatus,
                lastError = "当前配对已解除，请重新扫描车机二维码",
            )
        }
        stopSelf()
    }

    override fun onSignalingDisconnected(reason: String) {
        Log.w(
            TAG,
            "Signaling disconnected: $reason (dataPlaneActive=${webrtc.isDataPlaneActive()}, path=${webrtc.getTransportPath()})",
        )
        DiagnosticLogStore.warn("SIG", "disconnected: $reason")
        cancelWebProbe()
        clearPendingCastRequest()
        val terminated = signalingTerminatedStatus
        if (terminated != null || !webrtc.isDataPlaneActive()) {
            webPresence.reset()
            lastLoggedWebPresence = WebPresenceState.OFFLINE
        }
        val terminalClose = terminated != null ||
            reason.contains("superseded", ignoreCase = true) ||
            reason.contains("4002") ||
            reason.contains("room_unrecoverable", ignoreCase = true) ||
            reason.contains("4004") ||
            reason.contains("replaced_by_self", ignoreCase = true) ||
            reason.contains("4003")
        val nextSignalingState = when {
            _state.value.backgroundStandby -> SignalingConnectionState.STANDBY
            terminalClose -> SignalingConnectionState.ERROR
            connectivity?.activeNetwork == null -> SignalingConnectionState.DISCONNECTED
            else -> SignalingConnectionState.RECONNECTING
        }
        val statusText = when {
            terminated != null -> terminated
            reason.contains("superseded", ignoreCase = true) || reason.contains("4002") ->
                "已被其他连接接管（已停止重连）"
            reason.contains("room_unrecoverable", ignoreCase = true) || reason.contains("4004") ->
                "房间存储异常不可恢复（请重新配对）"
            reason.contains("replaced_by_self", ignoreCase = true) || reason.contains("4003") ->
                "信令连接已切换到新会话"
            webrtc.isDataPlaneActive() && webrtc.isLanDirect() ->
                "信令断开（热点 LAN 直连运行中，后台重连…）"
            webrtc.isDataPlaneActive() ->
                "信令断开（投屏运行中，后台重连…）"
            nextSignalingState == SignalingConnectionState.DISCONNECTED ->
                "无可用网络"
            else ->
                "信令断开（重连中）: $reason"
        }
        _state.update {
            it.copy(
                signalingState = nextSignalingState,
                signalingStatus = statusText,
                signalingError = if (nextSignalingState == SignalingConnectionState.STANDBY) null else reason.ifBlank { null },
                webOnline = if (terminated != null || !webrtc.isDataPlaneActive()) false else it.webOnline,
                webChecking = if (terminated != null || !webrtc.isDataPlaneActive()) false else it.webChecking,
            )
        }
    }

    override fun onHostSuperseded(reason: String) {
        Log.w(TAG, "Host superseded by another connection: reason=$reason")
        clearPendingCastRequest()
        val status = "已被其他设备接管（已停止重连）"
        signalingTerminatedStatus = status
        if (!webrtc.isDataPlaneActive()) {
            releaseCastResources(notifyRemote = false)
        }
        _state.update {
            it.copy(
                signalingState = SignalingConnectionState.ERROR,
                signalingStatus = status,
                signalingError = reason.ifBlank { "superseded" },
                casting = webrtc.isDataPlaneActive(),
                webrtcState = if (webrtc.isDataPlaneActive()) webrtc.currentDisplayState() else "IDLE",
                transportPath = if (webrtc.isDataPlaneActive()) webrtc.getTransportPath() else "unknown",
                lastError = "当前房间已被其他连接接管（$reason），请重新扫码或重新加入",
            )
        }
    }

    override fun onSignalingError(code: String, message: String) {
        Log.w(TAG, "Signaling error: code=$code message=$message")
        if (code == "ROOM_UNRECOVERABLE") {
            clearPendingCastRequest()
            val status = "房间存储异常不可恢复（请重新扫码配对）"
            signalingTerminatedStatus = status
            if (!webrtc.isDataPlaneActive()) {
                releaseCastResources(notifyRemote = false)
            }
            _state.update {
                it.copy(
                    signalingState = SignalingConnectionState.ERROR,
                    signalingStatus = status,
                    signalingError = code,
                    casting = webrtc.isDataPlaneActive(),
                    webrtcState = if (webrtc.isDataPlaneActive()) webrtc.currentDisplayState() else "IDLE",
                    transportPath = if (webrtc.isDataPlaneActive()) webrtc.getTransportPath() else "unknown",
                    lastError = message.ifBlank { "房间存储发生不可恢复错误，请重新扫码配对" },
                )
            }
        }
    }

    override fun onPeerOnline(role: String, name: String, probeCapable: Boolean) {
        Log.i(TAG, "Peer online: role=$role name=$name probeCapable=$probeCapable")
        DiagnosticLogStore.info("SIG", "peer online role=$role name=$name probeCapable=$probeCapable")
        if (role == "web") {
            webPresence.onPeerOnline(
                probeCapable = probeCapable,
                nowMs = SystemClock.elapsedRealtime(),
            )
            syncWebPresenceState()
            scheduleWebProbe()
            scope.launch {
                val act = privilege.probeActivation()
                val wifi = networkGuard.refresh()
                val notifGranted = CastNotificationListenerService.isNotificationAccessGranted(this@CastmanSessionService)
                _state.update {
                    it.copy(
                        activation = act,
                        wifi = wifi,
                        notificationAccessGranted = notifGranted,
                    )
                }
                refreshNotification()
                signaling.sendCommand(
                    "device.readiness",
                    act.toDeviceReadinessJson(wifi, notifGranted),
                )
            }
        }
    }

    override fun onPeerOffline(role: String, name: String) {
        Log.w(TAG, "Peer offline: role=$role name=$name")
        DiagnosticLogStore.warn("SIG", "peer offline role=$role name=$name")
        if (role == "web") {
            clearPendingCastRequest()
            cancelWebProbe()
            webPresence.onPeerOffline()
            syncWebPresenceState()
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
                    "车机信令离线（热点 LAN 直连不受影响）"
                } else {
                    "车机信令离线（投屏保持运行）"
                }
                _state.update { it.copy(signalingStatus = statusText) }
                return
            }
            releaseCastResources(notifyRemote = false)
            _state.update {
                it.copy(
                    casting = false,
                    webrtcState = "IDLE",
                    transportPath = "unknown",
                    liveMetrics = CastLiveMetrics(),
                    signalingStatus = "已配对 · 车机离线",
                )
            }
            refreshNotification()
        }
    }

    override fun onSignalMessage(signalType: String, msg: JSONObject) {
        recordWebContact()
        val negotiationId = msg.optString("negotiationId").ifEmpty { null }
        when (signalType) {
            "answer" -> webrtc.handleRemoteAnswer(msg.optString("sdp"), negotiationId, msg.opt("wireVersion"))
            "candidate" -> webrtc.addRemoteCandidate(
                msg.optString("sdpMid").ifEmpty { null },
                msg.optInt("sdpMLineIndex", 0),
                msg.optString("candidate"),
                negotiationId,
            )
        }
    }

    override fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?) {
        recordWebContact()
        if (cmdType == "web.ready") return
        if (cmdType == "session.start_ack" && negotiationId != null && negotiationId == pendingStartId) {
            pendingStartId = null
            DiagnosticLogStore.info("SIG", "browser acknowledged start request")
            return
        }
        if (cmdType == "session.negotiate" && !stopping && negotiationId != null) {
            val sent = signaling.sendCommand("session.negotiate_ack", negotiationId = negotiationId)
            DiagnosticLogStore.info("SIG", "negotiation receipt", mapOf("negId" to negotiationId.take(8), "sent" to sent))
        }
        handleSessionCommand(cmdType, payload, negotiationId, local = false)
    }

    private fun handleSessionCommand(cmdType: String, payload: JSONObject?, negotiationId: String?, local: Boolean) {
        val generation = sessionGen.get()
        fun stale() = stopping || sessionGen.get() != generation
        when (cmdType) {
            "device.probe" -> publishReadiness()
            "session.unavailable" -> if (negotiationId != null && payload?.optString("reason") == "protocol_mismatch") {
                onProtocolMismatch(negotiationId)
            }
            "session.negotiate" -> scope.launch(sessionCommands) {
                if (stale()) return@launch
                if (negotiationId != null && webrtc.hasNegotiation(negotiationId)) return@launch
                val protocol = WireNegotiation.fromRequest(payload)
                if (protocol == null || (!protocol.legacy && negotiationId.isNullOrBlank())) {
                    webrtc.rejectProtocol(negotiationId, local)
                    onDataPlaneFailed(WireNegotiation.INCOMPATIBLE)
                    return@launch
                }
                clearPendingCastRequest()
                manualCastPaused = false
                slotVisibilityMap.clear()
                if (castStartWallClockMs == 0L) {
                    castStartWallClockMs = System.currentTimeMillis()
                }
                val iceRestart = payload?.optBoolean("iceRestart", false) == true
                DiagnosticLogStore.info("SIG", "recv session.negotiate", mapOf("negId" to (negotiationId?.take(8) ?: "-"), "iceRestart" to iceRestart, "local" to local))
                networkGuard.acquireWifiHold()
                acquireKeepAliveLocks()
                val wifi = networkGuard.refresh()
                if (stale()) {
                    networkGuard.releaseWifiHold()
                    releaseKeepAliveLocks()
                    return@launch
                }
                if (!wifi.wifiConnected || wifi.links.isEmpty()) {
                    val diagnosis = HotspotNetworkGuard.diagnoseNetworkMismatch(wifi, emptyList(), false)
                    _state.update { it.copy(wifi = wifi, casting = false, pendingRemoteCast = false) }
                    onNetworkMismatch(diagnosis)
                    networkGuard.releaseWifiHold()
                    releaseKeepAliveLocks()
                    refreshNotification()
                    signaling.sendCommand("network.mismatch", JSONObject().apply {
                        put("reason", diagnosis.reason)
                        put("detail", diagnosis.detail)
                    }, negotiationId)
                    return@launch
                }
                _state.update {
                    it.copy(
                        wifi = wifi,
                        casting = true,
                        castPaused = false,
                        backgroundStandby = false,
                        pendingRemoteCast = false,
                        networkMismatch = null,
                        lastError = null,
                    )
                }
                scope.launch(Dispatchers.Main.immediate) { if (_state.value.casting) cancelCountdown() }
                startForegroundSafe()
                val connected = ensureDaemonConnected()
                if (stale()) {
                    closeDaemonSocket()
                    return@launch
                }
                if (!connected) {
                    val detail = "手机投屏服务未启动。请在手机 App 内重新激活无线调试或 ADB 后重试。"
                    _state.update { it.copy(casting = false, lastError = detail) }
                    networkGuard.releaseWifiHold()
                    releaseKeepAliveLocks()
                    refreshNotification()
                    signaling.sendCommand("session.unavailable", JSONObject().put("detail", detail), negotiationId)
                    return@launch
                }
                if (!iceRestart) closeDlnaBridge()
                webrtc.startOffer(iceRestart, negotiationId, local, protocol)
            }
            "network.mismatch" -> scope.launch(sessionCommands) {
                if (stale() || webrtc.isDataPlaneActive()) return@launch
                clearPendingCastRequest()
                val reason = payload?.optString("reason").orEmpty()
                val detail = payload?.optString("detail").orEmpty()
                    .ifBlank { "对端报告局域网直连失败，已停止本次协商" }
                Log.w(TAG, "Received remote network.mismatch (reason=$reason): closing PeerConnection")
                releaseCastResources(notifyRemote = false)
                val wifi = networkGuard.refresh()
                if (stale()) return@launch
                _state.update {
                    it.copy(
                        casting = false,
                        webrtcState = "IDLE",
                        transportPath = "unknown",
                        liveMetrics = CastLiveMetrics(),
                        wifi = wifi,
                        networkMismatch = it.networkMismatch ?: NetworkMismatchDiagnosis(
                            reason = reason.ifBlank { "remote_mismatch" },
                            phoneWifiIp = wifi.wifiIp,
                            detail = detail,
                        ),
                        lastError = it.lastError ?: detail,
                    )
                }
                refreshNotification()
            }
            "session.end" -> scope.launch(sessionCommands) {
                if (stale()) return@launch
                clearPendingCastRequest()
                releaseCastResources(notifyRemote = false)
                _state.update {
                    it.copy(
                        casting = false,
                        webrtcState = "IDLE",
                        transportPath = "unknown",
                        liveMetrics = CastLiveMetrics(),
                        networkMismatch = null,
                        lastError = null,
                    )
                }
                refreshNotification()
            }
        }
    }

    // --- WebRtcCastListener ---

    override fun onConnectionState(state: String) {
        val lanNow = state == "CONNECTED"
        if (!lanNow) {
            dlnaProbe.close()
            closeDlnaBridge()
        } else {
            scope.launch(sessionCommands) {
                ensureDlnaBridge()
            }
        }
        val lanChanged = signaling.lanActive != lanNow
        signaling.lanActive = lanNow
        if (lanChanged) {
            scheduleWebProbe()
        }
        clearPendingCastRequest()
        val isCastingNow = webrtc.isDataPlaneActive() || state == "CONNECTED" || state == "CONNECTING"
        _state.update {
            it.copy(
                casting = isCastingNow,
                webrtcState = state,
                networkMismatch = if (state == "CONNECTED") null else it.networkMismatch,
                lastError = if (state == "CONNECTED") null else it.lastError,
            )
        }
        refreshNotification()
    }

    override fun onTransportPathChanged(path: String) {
        DiagnosticLogStore.info("NET", "transport changed", mapOf("path" to path))
        _state.update { it.copy(transportPath = path) }
    }

    override fun onDataPlaneFailed(reason: String) {
        DiagnosticLogStore.error("RTC", "data channel failed", mapOf("reason" to reason))
        Log.w(TAG, "WebRTC data plane unrecoverable: $reason")
        clearPendingCastRequest()
        releaseCastResources(notifyRemote = false)
        _state.update {
            it.copy(
                casting = false,
                webrtcState = "IDLE",
                transportPath = "unknown",
                liveMetrics = CastLiveMetrics(),
                lastError = reason,
            )
        }
        refreshNotification()
    }

    override fun onNetworkMismatch(diagnosis: NetworkMismatchDiagnosis) {
        DiagnosticLogStore.warn("NET", "network mismatch", mapOf("detail" to diagnosis.detail))
        clearPendingCastRequest()
        _state.update {
            it.copy(
                networkMismatch = diagnosis,
                lastError = diagnosis.detail,
            )
        }
    }

    override fun onProtocolMismatch(id: String) {
        scope.launch(sessionCommands) {
            if (!stopping && webrtc.hasNegotiation(id)) onDataPlaneFailed(WireNegotiation.INCOMPATIBLE)
        }
    }

    override fun onNegotiationFailed(reason: String) {
        DiagnosticLogStore.error("SIG", "negotiation failed", mapOf("reason" to reason))
        clearPendingCastRequest()
        _state.update {
            it.copy(
                casting = false,
                webrtcState = "FAILED",
                lastError = reason,
            )
        }
        networkGuard.releaseWifiHold()
        releaseKeepAliveLocks()
        refreshNotification()
    }

    override fun onRequestKeyFrame(slotIndex: Int) {
        val stageId = CastmanProtocol.slotIndexToStageId(slotIndex)
        forwardControlToDaemon(
            JSONObject().apply {
                put("cmd", NcCmd.STREAM_QUALITY)
                put("stageId", stageId)
                put("requestKeyFrame", true)
            },
        )
    }

    override fun onControlMessage(json: JSONObject) {
        if (BuildConfig.DEBUG && json.optString("cmd") == "debug.dlna.start") {
            if (!webrtc.isDataPlaneActive()) return
            closeDlnaBridge()
            if (json.has("mediaVersion")) {
                val ok = json.opt("mediaVersion") == 1 && dlnaProbe.attach(webrtc.debugMediaChannel())
                webrtc.sendControlJson(JSONObject().put("cmd", "debug.dlna.result")
                    .put("value", if (ok) "paired-v1" else "unavailable"))
                return
            }
            dlnaProbe.start { value ->
                webrtc.sendControlJson(JSONObject().put("cmd", "debug.dlna.result").put("value", value))
            }
            return
        }
        val command = json.optString("cmd")
        if (command.startsWith("surface.")) {
            val fields = listOf("stageId", "packageName", "width", "height", "dpi", "landscape", "enabled")
            DiagnosticLogStore.info("SLOT", command, fields.filter { json.has(it) }.associateWith { json.opt(it) })
        }
        when (json.optString("cmd")) {
            NcCmd.LAN_SIGNAL -> {
                val signal = json.optJSONObject("signal") ?: return
                val id = signal.optString("negotiationId").takeIf { it.isNotBlank() } ?: return
                when (val type = signal.optString("type")) {
                    "command" -> {
                        val command = signal.optString("cmdType")
                        val payload = signal.optJSONObject("payload")
                        if ((command == "session.negotiate" && payload?.optBoolean("iceRestart") == true) ||
                            command == "session.unavailable") {
                            handleSessionCommand(command, payload, id, local = true)
                        }
                    }
                    "answer", "candidate" -> if (webrtc.hasNegotiation(id)) onSignalMessage(type, signal)
                }
            }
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
            NcCmd.NOTIFICATION_LIST_REQ -> scope.launch {
                if (webrtc.sessionProtocol()?.supports("notification_sync") != true) return@launch
                val resp = JSONObject().apply {
                    put("cmd", NcCmd.NOTIFICATION_LIST_RES)
                    put("notifications", CastNotificationListenerService.getActiveNotificationsJson())
                }
                webrtc.sendControlJson(resp)
            }
            NcCmd.NOTIFICATION_DISMISS -> scope.launch {
                if (webrtc.sessionProtocol()?.supports("notification_sync") != true) return@launch
                val singleKey = json.optString("key", "")
                val arr = json.optJSONArray("keys")
                val batchKeys = if (arr != null) {
                    List(arr.length()) { idx -> arr.optString(idx, "") }
                } else {
                    emptyList()
                }
                val keys = CastNotificationFilter.normalizeDismissKeys(singleKey, batchKeys)
                if (keys.isNotEmpty()) {
                    val canceled = CastNotificationListenerService.dismissNotifications(keys)
                    Log.i(TAG, "Dismissed ${keys.size} notification(s) from web (listenerApplied=$canceled)")
                }
            }
            NcCmd.AUDIO_OUTPUT -> {
                val toCar = json.optString("route", "device") == "car"
                setAudioRoute(audioToCar = toCar, notifyWeb = false)
            }
            NcCmd.SESSION_TERMINATE -> {
                Log.i(TAG, "Received session.terminate over nc.control")
                stopActiveCastKeepStandby(notifyRemote = false)
            }
            NcCmd.STREAM_QUALITY -> {
                val tp = json.optString("transportPath", "")
                if (tp.isNotBlank()) {
                    webrtc.updateTransportPath(tp)
                }
                if (json.has("rttMs")) {
                    val rtt = json.optInt("rttMs", -1)
                    if (rtt >= 0) {
                        _state.update {
                            it.copy(liveMetrics = it.liveMetrics.copy(rttMs = rtt))
                        }
                    }
                }
                forwardControlToDaemon(json)
            }
            NcCmd.SLOT_VISIBILITY -> {
                val stageId = json.optString("stageId")
                val visible = json.optBoolean("visible", true)
                if (stageId.isNotBlank()) {
                    slotVisibilityMap[stageId] = visible
                    val anyVisible = slotVisibilityMap.isEmpty() || slotVisibilityMap.values.any { it }
                    val pausedNow = manualCastPaused || !anyVisible
                    if (_state.value.castPaused != pausedNow) {
                        _state.update { it.copy(castPaused = pausedNow) }
                        refreshNotification()
                    }
                }
                forwardControlToDaemon(json)
            }
            NcCmd.DAEMON_PANEL_RENEW, NcCmd.DAEMON_SHUTDOWN -> return // local IPC only
            else -> forwardControlToDaemon(json)
        }
    }

    // --- DisplayHostDaemon Loopback IPC ("NC" 20 B Fixed Header) ---

    @Synchronized
    private fun ensureDaemonConnected(): Boolean {
        if (daemonSocket != null) return true
        val sock = privilege.ensureDaemonAndConnect() ?: run {
            DiagnosticLogStore.error("DAEMON", "display service unavailable")
            return false
        }
        DiagnosticLogStore.info("DAEMON", "display service connected")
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
                val packet = CastmanProtocol.encodeLoopbackFrame(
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
        val headerBuf = ByteArray(CastmanProtocol.LOOPBACK_HEADER_SIZE)
        var disconnectError: String? = null
        try {
            val dataIn = DataInputStream(BufferedInputStream(sock.inputStream, 65_536))
            while (true) {
                val frame = CastmanProtocol.readLoopbackFrame(dataIn, headerBuf) ?: break
                if (daemonSocket !== sock) break
                val h = frame.header
                when (h.streamType) {
                    LoopbackStreamType.VIDEO_0,
                    LoopbackStreamType.VIDEO_1,
                    LoopbackStreamType.VIDEO_2,
                    -> {
                        val slot = h.slotId.coerceIn(0, 2)
                        val vFlags = CastmanProtocol.loopbackToVideoFlags(h.flags)
                        webrtc.sendVideoFrame(slot, h.seq, h.ptsUs, vFlags, frame.payload)
                    }
                    LoopbackStreamType.AUDIO_OPUS -> {
                        val aFlags = CastmanProtocol.loopbackToAudioFlags(h.flags)
                        webrtc.sendAudioPacket(h.seq, h.ptsUs, aFlags, frame.payload)
                    }
                    LoopbackStreamType.CONTROL_JSON -> {
                        runCatching {
                            val json = JSONObject(String(frame.payload, Charsets.UTF_8))
                            if (json.optString("cmd") == NcCmd.DEVICE_SCREEN_POWER_ACK) {
                                val applied = json.optBoolean("applied", false)
                                val off = !json.optBoolean("poweredOn", true)
                                if (applied) {
                                    daemonScreenPoweredOff = off
                                    daemonScreenOffAtMs = if (off) SystemClock.elapsedRealtime() else 0L
                                    lastPanelRenewMs = daemonScreenOffAtMs
                                }
                            }
                            webrtc.sendControlJson(json)
                        }
                    }
                    LoopbackStreamType.DAEMON_TELEMETRY -> {
                        // Local watchdog follows LAN health, never cloud pongs or video FPS.
                        val now = SystemClock.elapsedRealtime()
                        if (daemonScreenPoweredOff && now - lastPanelRenewMs >= 4_000L &&
                            !stopping && webrtc.isTransportHealthy() && daemonSocket === sock
                        ) {
                            forwardControlToDaemon(JSONObject().put("cmd", NcCmd.DAEMON_PANEL_RENEW))
                            lastPanelRenewMs = now
                        }
                        emitMergedTelemetry(frame.payload)
                    }
                    LoopbackStreamType.DAEMON_DIAGNOSTIC -> {
                        runCatching {
                            val event = JSONObject(String(frame.payload, Charsets.UTF_8))
                            DiagnosticLogStore.info("DISPLAY", event.getString("message"), mapOf(
                                "stageId" to event.optString("stageId"), "packageName" to event.optString("packageName"),
                            ))
                        }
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
                DiagnosticLogStore.error("DAEMON", "unexpected disconnect", mapOf("reason" to disconnectError))
                clearPendingCastRequest()
                val detail = disconnectError?.takeIf { it.isNotBlank() }?.let { " ($it)" }.orEmpty()
                _state.update {
                    it.copy(
                        casting = false,
                        lastError = "后台显示守护进程已断开$detail，请重新开始投屏或重新激活",
                    )
                }
            }
        }
    }

    private val videoHealth = Array(3) { VideoHealth() }

    private fun emitMergedTelemetry(daemonPayload: ByteArray) {
        try {
            val daemonJson = JSONObject(String(daemonPayload, Charsets.UTF_8))
            val dcStats = webrtc.collectChannelStats()
            val wifi = networkGuard.snapshot.value

            val inSlots = daemonJson.optJSONArray("slots") ?: JSONArray()
            val outSlots = JSONArray()
            var activeSlots = 0
            var peakFps = 0.0
            var totalBps = 0L

            for (i in 0 until inSlots.length()) {
                val s = inSlots.optJSONObject(i) ?: continue
                val slotIdx = s.optInt("slot", i).coerceIn(0, 2)
                val encFps = s.optDouble("encodeFps", 0.0)
                val encBps = s.optLong("encodeBitrateBps", 0L)
                if (s.optBoolean("active", encFps > 0.0 || encBps > 0L)) {
                    activeSlots++
                    if (encFps > peakFps) peakFps = encFps
                    totalBps += encBps
                }
                val now = SystemClock.elapsedRealtime()
                val display = s.optInt("displayId", -1).takeIf { s.optBoolean("active") }
                videoHealth[slotIdx].sample(now, display, webrtc.sentCount(slotIdx),
                    webrtc.lastSentMs(slotIdx), s.optString("task", "unknown"),
                    s.optLong("lastBeyondRepeatsMs"))?.let { health ->
                    val encodedAt = s.optLong("lastEncodedMs")
                    DiagnosticLogStore.info("VIDEO", "slot health", health + mapOf(
                        "slot" to slotIdx, "negId" to webrtc.diagnosticNegotiation,
                        "displayState" to s.optInt("displayState", 0),
                        "encodeFps" to encFps, "encodeBps" to encBps,
                        "encodeAgeMs" to if (encodedAt > 0) now - encodedAt else null,
                        "daemonDrops" to s.optLong("daemonDrops"), "sendDrops" to dcStats.videoSendDrops[slotIdx],
                        "bufferBytes" to dcStats.videoBufferedBytes[slotIdx], "rssi" to wifi.wifiRssiDbm,
                        "rtc" to webrtc.currentDisplayState(),
                    ))
                }
                outSlots.put(
                    JSONObject().apply {
                        put("slot", slotIdx)
                        put("encodeFps", encFps)
                        put("encodeBitrateBps", encBps)
                        put("dcBufferedBytes", dcStats.videoBufferedBytes[slotIdx])
                        put("daemonDrops", s.optLong("daemonDrops", 0L))
                        put("sendDrops", dcStats.videoSendDrops[slotIdx])
                    },
                )
            }

            updateWifiLock(activeSlots > 0)
            _state.update {
                it.copy(
                    liveMetrics = it.liveMetrics.copy(
                        touchAccepted = daemonJson.opt("touchAccepted") as? Boolean,
                        activeSlots = activeSlots,
                        encodeFps = peakFps,
                        bitrateMbps = totalBps / 1_000_000.0,
                    ),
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
                (daemonJson.opt("touchAccepted") as? Boolean)?.let { put("touchAccepted", it) }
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
    private fun ensureDlnaBridge() {
        if (stopping || !webrtc.isDataPlaneActive()) return
        if (webrtc.sessionProtocol()?.supports("dlna_video") != true) return
        if (dlnaBridge != null) return
        dlnaProbe.close()
        dlnaBridge = runCatching {
            DlnaCastBridge(openChannel = webrtc.dlnaMediaChannel())
        }.onFailure { t ->
            DiagnosticLogStore.warn("DLNA", "renderer start failed", mapOf("err" to t.javaClass.simpleName))
        }.getOrNull()
    }

    @Synchronized
    private fun closeDlnaBridge() {
        runCatching { dlnaBridge?.close() }
        dlnaBridge = null
    }

    @Synchronized
    private fun closeDaemonSocket(expected: Socket? = null): Boolean {
        val current = daemonSocket ?: return false
        if (expected != null && current !== expected) return false
        daemonSocket = null
        daemonScreenPoweredOff = false
        runCatching { current.close() }
        return true
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            mgr.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "castman 车机投屏服务",
                    NotificationManager.IMPORTANCE_LOW,
                ),
            )
            mgr.createNotificationChannel(
                NotificationChannel(
                    LIVE_CHANNEL_ID,
                    "castman 实时投屏状态",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "投屏中或暂停时常驻通知与灵动岛实时展示"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(false)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                },
            )
        }
    }

    private fun buildNotification(
        overrideText: String?,
        standby: StandbyCountdown?,
        minutes: Long,
        carBluetoothOnline: Boolean = false,
    ): Notification {
        val current = _state.value
        val label = current.browserLabel.ifBlank { current.roomId }.ifBlank { "车机浏览器" }
        val isPaused = current.castPaused
        val isCasting = current.casting || webrtc.isDataPlaneActive()
        val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)
        val contentPi = if (openAppIntent != null) {
            PendingIntent.getActivity(
                this,
                2000,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        } else {
            null
        }

        val repostPi = PendingIntent.getService(
            this,
            2004,
            Intent(this, CastmanSessionService::class.java).apply {
                action = ACTION_REPOST_CAST_NOTIFICATION
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val waiting = standby != null && !isCasting && !current.castRequestPending
        val btOnline = carBluetoothOnline && !isCasting && !current.castRequestPending && !waiting
        val btLabel = current.carBluetoothDeviceName.ifBlank { carBluetoothState.deviceName }
        val routeText = if (current.audioToCar) "声音：车机网页" else "声音：手机/蓝牙"
        val bodyText = overrideText ?: when {
            btOnline -> if (btLabel.isNotBlank()) {
                "已连接车载蓝牙（$btLabel）· 保持在线等待投屏"
            } else {
                "已连接车载蓝牙 · 保持在线等待投屏"
            }
            waiting -> "待机中 · ${minutes} 分钟后离线"
            isCasting && isPaused -> "$label · 已暂停画面编码（$routeText）"
            isCasting -> "$label · $routeText"
            else -> "正在连接 $label…"
        }
        val titleText = when {
            btOnline -> "castman · 车载在线待机"
            waiting -> "castman · 待机中"
            isCasting && isPaused -> "castman · 投屏已暂停"
            isCasting -> "castman · 正在投屏"
            else -> "castman · 正在发起投屏"
        }
        val chipText = when {
            btOnline -> "车载在线"
            waiting -> "待机中"
            isCasting && isPaused -> "已暂停"
            isCasting -> "投屏中"
            else -> "连接中"
        }
        val startWhen = castStartWallClockMs.takeIf { it > 0L } ?: System.currentTimeMillis()

        val builder = NotificationCompat.Builder(this, LIVE_CHANNEL_ID)
            .setContentTitle(titleText)
            .setContentText(bodyText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bodyText))
            .setSmallIcon(R.drawable.ic_stat_castman)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setShowWhen(!waiting && !btOnline)
            .setWhen(startWhen)
            .setDeleteIntent(repostPi)
            .addExtras(
                Bundle().apply {
                    putBoolean("android.requestPromotedOngoing", true)
                    putString("android.shortCriticalText", chipText)
                },
            )
        if (isCasting && !isPaused) {
            builder.setUsesChronometer(true)
        }
        if (contentPi != null) {
            builder.setContentIntent(contentPi)
        }
        if (waiting) {
            val offlinePi = PendingIntent.getService(
                this,
                2005,
                Intent(this, CastmanSessionService::class.java).apply {
                    action = ACTION_OFFLINE_NOW
                    data = offlineUri(standby!!)
                },
                PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "立即离线", offlinePi)
        } else if (btOnline) {
            val offlinePi = PendingIntent.getService(
                this,
                2006,
                Intent(this, CastmanSessionService::class.java).apply {
                    action = ACTION_OFFLINE_NOW
                    data = Uri.parse(CAR_BT_OFFLINE_URI_STRING)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "立即离线", offlinePi)
        }
        if (isCasting) {
            val pausePi = PendingIntent.getService(
                this,
                2002,
                Intent(this, CastmanSessionService::class.java).apply {
                    action = ACTION_TOGGLE_PAUSE_CAST
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val pauseIcon = if (isPaused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause
            val pauseLabel = if (isPaused) "恢复投屏" else "暂停投屏"
            builder.addAction(pauseIcon, pauseLabel, pausePi)

            val toggleIntent = Intent(this, CastmanSessionService::class.java).apply {
                action = ACTION_TOGGLE_AUDIO_ROUTE
            }
            val togglePi = PendingIntent.getService(
                this,
                2001,
                toggleIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val actionLabel = if (current.audioToCar) "切回手机" else "切到车机"
            builder.addAction(android.R.drawable.ic_lock_silent_mode_off, actionLabel, togglePi)

            val stopPi = PendingIntent.getService(
                this,
                2003,
                Intent(this, CastmanSessionService::class.java).apply {
                    action = ACTION_STOP_CAST
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "结束", stopPi)
        }
        return builder.build().apply {
            flags = flags or Notification.FLAG_ONGOING_EVENT or Notification.FLAG_NO_CLEAR
        }
    }
}
