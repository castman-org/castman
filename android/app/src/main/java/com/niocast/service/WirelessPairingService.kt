package com.niocast.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import com.niocast.R
import com.niocast.privilege.PrivilegeManager
import com.niocast.privilege.WirelessAdbMdns
import com.niocast.privilege.WirelessAdbPairingClient
import com.niocast.ui.MainActivity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.util.concurrent.Executors

data class WirelessPairingUiState(
    val scanning: Boolean = false,
    val discoveredPairPort: Int = 0,
    val busy: Boolean = false,
    val message: String = "",
    val succeeded: Boolean = false,
)

/**
 * Foreground Service for Android 11+ Wireless Debugging pairing:
 *   1. Scans mDNS `_adb-tls-pairing._tcp` while the user opens Settings -> Wireless Debugging.
 *   2. Immediately pops a heads-up notification with a RemoteInput inline reply box so the
 *      user can type the 6-digit pairing code WITHOUT leaving the system pairing dialog.
 *   3. Completes SPAKE2 TLSv1.3 pairing, auto-discovers `_adb-tls-connect._tcp`, and launches
 *      `DisplayHostDaemon` in one seamless step.
 */
class WirelessPairingService : Service() {

    companion object {
        fun ensureChannels(context: android.content.Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val mgr = context.getSystemService(NotificationManager::class.java)
                val scanChannel = NotificationChannel(
                    SCAN_CHANNEL_ID,
                    "无线调试搜索进度",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "无线调试端口扫描期间的后台提示"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(false)
                }
                val promptChannel = NotificationChannel(
                    PROMPT_CHANNEL_ID,
                    "无线调试配对码弹窗",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = "发现配对端口时悬浮弹出并直接回复 6 位配对码"
                    enableVibration(true)
                    setShowBadge(true)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    val audioAttrs = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                    setSound(Settings.System.DEFAULT_NOTIFICATION_URI, audioAttrs)
                }
                mgr.createNotificationChannel(scanChannel)
                mgr.createNotificationChannel(promptChannel)
            }
        }

        private const val TAG = "WirelessPairSvc"
        private const val SCAN_CHANNEL_ID = "niocast_wireless_pairing_scan"
        const val PROMPT_CHANNEL_ID = "niocast_wireless_pairing_prompt_v2"
        private const val SCAN_NOTIF_ID = 202
        private const val PROMPT_NOTIF_ID = 203

        const val KEY_PAIRING_CODE_INPUT = "pairing_code_input"

        const val ACTION_START_SCAN = "com.niocast.wireless.START_SCAN"
        const val ACTION_SUBMIT_CODE = "com.niocast.wireless.SUBMIT_CODE"
        const val ACTION_STOP = "com.niocast.wireless.STOP"

        const val EXTRA_PORT = "extra_port"
        const val EXTRA_CODE = "extra_code"

        private val _state = MutableStateFlow(WirelessPairingUiState())
        val state: StateFlow<WirelessPairingUiState> = _state
    }

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private lateinit var privilege: PrivilegeManager
    private var pairingMdns: WirelessAdbMdns? = null
    @Volatile
    private var lastDiscoveredPort: Int = 0

    override fun onCreate() {
        super.onCreate()
        privilege = PrivilegeManager(applicationContext)
        ensureChannels(this)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START_SCAN -> startScanning()
            ACTION_SUBMIT_CODE -> {
                val remoteInput = RemoteInput.getResultsFromIntent(intent)
                val code = remoteInput?.getCharSequence(KEY_PAIRING_CODE_INPUT)?.toString()?.trim()
                    ?: intent.getStringExtra(EXTRA_CODE)?.trim()
                    ?: ""
                val port = intent.getIntExtra(EXTRA_PORT, lastDiscoveredPort)
                submitPairingCode(port, code)
            }
            ACTION_STOP -> {
                stopScanning()
                cancelPromptNotification()
                _state.value = WirelessPairingUiState(message = "已取消无线调试配对")
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun startScanning() {
        lastDiscoveredPort = 0
        stopScanning()
        cancelPromptNotification()
        _state.value = WirelessPairingUiState(
            scanning = true,
            message = "正在搜索无线调试配对服务… 请在「无线调试」中点「使用配对码配对设备」",
        )
        promoteForeground(
            buildScanNotification(
                title = "正在监听无线调试配对码…",
                text = "请在「无线调试」中点「使用配对码配对设备」",
            ),
        )

        pairingMdns = WirelessAdbMdns(this, WirelessAdbMdns.SERVICE_PAIRING) { port ->
            if (port > 0 && port != lastDiscoveredPort) {
                lastDiscoveredPort = port
                Log.i(TAG, "Discovered pairing port $port")
                _state.value = WirelessPairingUiState(
                    scanning = true,
                    discoveredPairPort = port,
                    message = "已发现配对端口 $port！请直接在弹出横幅中输入 6 位配对码",
                )
                postScanNotification(
                    buildScanNotification(
                        title = "已发现配对端口 $port",
                        text = "请点击上方横幅中的「输入配对码」完成配对",
                    ),
                )
                postCodePromptNotification(
                    title = "输入 6 位无线调试配对码",
                    body = "已发现本机端口 $port，请点下方「输入配对码」直接回复数字并发送",
                    port = port,
                )
            }
        }.also { it.start() }
    }

    private fun submitPairingCode(port: Int, code: String) {
        if (port <= 0) {
            val msg = "尚未发现配对端口，请确认屏幕已打开「使用配对码配对设备」弹窗"
            _state.value = _state.value.copy(busy = false, message = msg)
            postScanNotification(buildScanNotification("配对失败", msg))
            return
        }

        _state.value = _state.value.copy(
            busy = true,
            discoveredPairPort = port,
            message = "正在通过端口 $port 进行 TLS 无线配对…",
        )
        cancelPromptNotification()
        postScanNotification(
            buildScanNotification(
                title = "正在配对无线调试…",
                text = "正在验证 6 位配对码（端口 $port）",
            ),
        )

        ioExecutor.execute {
            val pairingClient = WirelessAdbPairingClient(privilege.localAdb)
            when (val pairRes = pairingClient.pair("127.0.0.1", port, code)) {
                is WirelessAdbPairingClient.PairResult.Failure -> {
                    _state.value = _state.value.copy(
                        busy = false,
                        succeeded = false,
                        message = pairRes.reason,
                    )
                    postCodePromptNotification(
                        title = "配对码校验失败，请重试",
                        body = "${pairRes.reason}（端口 $port）",
                        port = port,
                    )
                }
                is WirelessAdbPairingClient.PairResult.Success -> {
                    privilege.markWirelessPaired(true)
                    stopScanning()
                    cancelPromptNotification()
                    _state.value = _state.value.copy(
                        scanning = false,
                        busy = true,
                        message = "配对成功！正在自动连接无线调试并启动投屏后台…",
                    )
                    postScanNotification(
                        buildScanNotification(
                            title = "配对成功，正在激活…",
                            text = "正在自动连接无线调试并启动虚拟屏服务",
                        ),
                    )

                    // Give adbd a short moment to register our newly paired certificate
                    Thread.sleep(450)
                    val (ok, detail) = privilege.activateViaWirelessAdb()
                    _state.value = WirelessPairingUiState(
                        scanning = false,
                        busy = false,
                        succeeded = ok,
                        message = if (ok) detail else "已配对成功，但自动激活未完成：$detail（可回 App 点「一键无线激活」）",
                    )
                    postResultNotification(
                        title = if (ok) "NIO Cast 无线调试激活成功" else "配对成功，请点击一键激活",
                        text = if (ok) "已就绪！点击返回 NIO Cast 开始投屏" else detail,
                    )
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } else {
                        @Suppress("DEPRECATION")
                        stopForeground(true)
                    }
                    stopSelf()
                }
            }
        }
    }

    private fun stopScanning() {
        pairingMdns?.stop()
        pairingMdns = null
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "WirelessPairingService FGS timeout (startId=$startId, fgsType=$fgsType); stopping")
        stopScanning()
        _state.value = WirelessPairingUiState(message = "无线调试配对监听已超时停止，请重新点击开始配对")
        stopSelf()
    }

    override fun onDestroy() {
        stopScanning()
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun promoteForeground(notif: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(SCAN_NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(SCAN_NOTIF_ID, notif)
        }
    }

    private fun postScanNotification(notif: Notification) {
        getSystemService(NotificationManager::class.java).notify(SCAN_NOTIF_ID, notif)
    }

    private fun cancelPromptNotification() {
        getSystemService(NotificationManager::class.java).cancel(PROMPT_NOTIF_ID)
    }

    private fun postCodePromptNotification(title: String, body: String, port: Int) {
        val mgr = getSystemService(NotificationManager::class.java)
        mgr.cancel(PROMPT_NOTIF_ID)

        val openPi = PendingIntent.getActivity(
            this,
            25,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cancelPi = PendingIntent.getService(
            this,
            26,
            Intent(this, WirelessPairingService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val remoteInput = RemoteInput.Builder(KEY_PAIRING_CODE_INPUT)
            .setLabel("输入 6 位无线调试配对码")
            .build()
        val replyFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val replyPi = PendingIntent.getService(
            this,
            24,
            Intent(this, WirelessPairingService::class.java).apply {
                action = ACTION_SUBMIT_CODE
                putExtra(EXTRA_PORT, port)
            },
            replyFlags,
        )
        val replyAction = NotificationCompat.Action.Builder(
            android.R.drawable.ic_menu_send,
            "输入配对码",
            replyPi,
        )
            .addRemoteInput(remoteInput)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(false)
            .build()

        val selfPerson = Person.Builder()
            .setName("NIO Cast")
            .setKey("niocast_local")
            .build()
        val senderPerson = Person.Builder()
            .setName(title)
            .setKey("niocast_adb_$port")
            .build()
        val messagingStyle = NotificationCompat.MessagingStyle(selfPerson)
            .setGroupConversation(false)
            .addMessage(body, System.currentTimeMillis(), senderPerson)

        val notif = NotificationCompat.Builder(this, PROMPT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_niocast)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(messagingStyle)
            .setContentIntent(openPi)
            .setOngoing(false)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(replyAction)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "取消", cancelPi)
            .build()

        mgr.notify(PROMPT_NOTIF_ID, notif)
    }

    private fun postResultNotification(title: String, text: String) {
        val openPi = PendingIntent.getActivity(
            this,
            21,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(this, PROMPT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_niocast)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openPi)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()
        getSystemService(NotificationManager::class.java).notify(PROMPT_NOTIF_ID, notif)
    }

    private fun buildScanNotification(title: String, text: String): Notification {
        val openPi = PendingIntent.getActivity(
            this,
            22,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cancelPi = PendingIntent.getService(
            this,
            23,
            Intent(this, WirelessPairingService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, SCAN_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_niocast)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "取消", cancelPi)
            .build()
    }
}
