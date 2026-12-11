package com.niocast.ui

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.niocast.BuildConfig
import com.niocast.network.HotspotNetworkGuard
import com.niocast.network.HotspotWifiSnapshot
import com.niocast.privilege.ActivationMethod
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.service.CastNotificationListenerService
import com.niocast.service.CastServiceState
import com.niocast.service.NioCastSessionService
import com.niocast.service.WirelessPairingService
import com.niocast.signaling.EdgeSignalingClient
import com.niocast.signaling.PairedCarInfo
import com.niocast.signaling.PairingStore
import com.niocast.signaling.SignalingListener
import com.niocast.update.AppUpdateManager
import com.niocast.update.InstallLaunchResult
import com.niocast.update.UpdateState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale

private val FallbackDarkColors = darkColorScheme(
    primary = Color(0xFF7CD4E3),
    onPrimary = Color(0xFF00363D),
    primaryContainer = Color(0xFF004F58),
    onPrimaryContainer = Color(0xFFA2EEFC),
    secondary = Color(0xFFB1CBD0),
    onSecondary = Color(0xFF1C3438),
    secondaryContainer = Color(0xFF334B4F),
    onSecondaryContainer = Color(0xFFCDE7EC),
    error = Color(0xFFFFB4AB),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val FallbackLightColors = lightColorScheme(
    primary = Color(0xFF006874),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFF97F0FF),
    onPrimaryContainer = Color(0xFF001F24),
    secondary = Color(0xFF4A6267),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFCDE7EC),
    onSecondaryContainer = Color(0xFF051F23),
)

private sealed interface NavRoute {
    data object Home : NavRoute
    data object ActivationGuide : NavRoute
    data object Diagnostics : NavRoute
    data object Settings : NavRoute
}

class MainActivity : ComponentActivity() {
    private var taskWatcherBound = false
    private val taskWatcherConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) = Unit
        override fun onServiceDisconnected(name: ComponentName?) = Unit
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Bind to NioCastSessionService so onTaskRemoved() fires and kills DisplayHostDaemon
        // even when the user swipes the app away from Recents without actively casting.
        taskWatcherBound = runCatching {
            bindService(
                Intent(this, NioCastSessionService::class.java),
                taskWatcherConnection,
                Context.BIND_AUTO_CREATE,
            )
        }.getOrDefault(false)
        setContent {
            NioCastTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    CastCockpitApp(lifecycleOwner = this@MainActivity)
                }
            }
        }
    }

    override fun onDestroy() {
        if (taskWatcherBound) {
            runCatching { unbindService(taskWatcherConnection) }
            taskWatcherBound = false
        }
        super.onDestroy()
    }
}

@Composable
private fun NioCastTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val darkTheme = isSystemInDarkTheme()
    val colorScheme = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
            if (darkTheme) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        }
        darkTheme -> FallbackDarkColors
        else -> FallbackLightColors
    }
    MaterialTheme(colorScheme = colorScheme, content = content)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CastCockpitApp(lifecycleOwner: LifecycleOwner) {
    val context = LocalContext.current
    val pairingStore = remember { PairingStore(context) }
    val privilege = remember { PrivilegeManager(context) }
    val networkGuard = remember { HotspotNetworkGuard(context) }
    val updateManager = remember { AppUpdateManager.getInstance(context) }
    val scope = rememberCoroutineScope()

    val serviceState by NioCastSessionService.state.collectAsState()
    val pairingState by WirelessPairingService.state.collectAsState()
    val updateState by updateManager.state.collectAsState()
    val autoCheckEnabled by updateManager.autoCheckEnabled.collectAsState()

    var currentRoute by remember { mutableStateOf<NavRoute>(NavRoute.Home) }
    var serverUrl by remember { mutableStateOf(pairingStore.getServerUrl(BuildConfig.DEFAULT_SERVER_URL)) }
    var passcode by remember { mutableStateOf(pairingStore.getPasscode()) }
    var persistedPairing by remember { mutableStateOf(pairingStore.loadPairing()) }

    var activation by remember { mutableStateOf<ActivationSnapshot?>(null) }
    var localWifi by remember { mutableStateOf(HotspotWifiSnapshot()) }
    var notifGranted by remember {
        mutableStateOf(CastNotificationListenerService.isNotificationAccessGranted(context))
    }
    var statusTip by remember { mutableStateOf("") }
    var wirelessTip by remember { mutableStateOf("") }
    var wirelessBusy by remember { mutableStateOf(false) }
    var showUnpairDialog by remember { mutableStateOf(false) }
    var showManualPairDialog by remember { mutableStateOf(false) }
    var lastSilentResumeMs by remember { mutableLongStateOf(0L) }

    BackHandler(enabled = currentRoute != NavRoute.Home) {
        currentRoute = NavRoute.Home
    }

    fun startServiceAction(actionName: String, configure: (Intent.() -> Unit)? = null) {
        val intent = Intent(context, NioCastSessionService::class.java).apply {
            action = actionName
            configure?.invoke(this)
        }
        val useForeground = actionName == NioCastSessionService.ACTION_CONNECT ||
            actionName == NioCastSessionService.ACTION_REQUEST_START_CAST
        if (useForeground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
        }
    }

    fun connectStandbyForPairing(info: PairedCarInfo) {
        if (info.roomId.isBlank() || info.serverUrl.isBlank()) return
        startServiceAction(NioCastSessionService.ACTION_CONNECT) {
            putExtra(NioCastSessionService.EXTRA_SERVER_URL, info.serverUrl)
            putExtra(NioCastSessionService.EXTRA_ROOM_ID, info.roomId)
            putExtra(NioCastSessionService.EXTRA_PASSCODE, info.passcode)
            putExtra(NioCastSessionService.EXTRA_PAIR_EPOCH, info.pairEpoch)
            putExtra(NioCastSessionService.EXTRA_BROWSER_LABEL, info.browserLabel)
        }
    }

    fun refreshAllState() {
        scope.launch {
            val act = withContext(Dispatchers.IO) { privilege.probeActivation() }
            val wifi = withContext(Dispatchers.IO) { networkGuard.refresh() }
            activation = act
            localWifi = wifi
            notifGranted = CastNotificationListenerService.isNotificationAccessGranted(context)
            persistedPairing = pairingStore.loadPairing()
        }
    }

    fun runSilentResumeRecoveryIfNeeded(probed: ActivationSnapshot) {
        val now = System.currentTimeMillis()
        if (now - lastSilentResumeMs < 3_000L) return
        if (!probed.wirelessPaired) return
        if (probed.activeStatus == 3 && !probed.daemonNeedsRestart) return
        if (serviceState.casting || wirelessBusy) return

        lastSilentResumeMs = now
        scope.launch {
            wirelessBusy = true
            wirelessTip = if (probed.daemonNeedsRestart) {
                "检测到 App 已更新，正在自动重启后台服务…"
            } else {
                "正在自动恢复无线调试激活…"
            }
            val (ok, msg) = withContext(Dispatchers.IO) { privilege.activateViaWirelessAdb() }
            wirelessBusy = false
            wirelessTip = if (ok) "✓ $msg" else ""
            if (!ok) {
                statusTip = ""
            }
            refreshAllState()
        }
    }

    val installPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { _ ->
        when (val res = updateManager.onReturnFromInstallPermissionSettings(context)) {
            InstallLaunchResult.Launched -> statusTip = "已拉起系统安装器，请按提示完成更新"
            InstallLaunchResult.NeedUnknownSourcesPermission ->
                statusTip = "尚未授予「安装未知应用」权限，开启后返回即可自动安装"
            is InstallLaunchResult.Failed -> statusTip = res.message
        }
    }

    fun triggerInstallOrRequestPermission() {
        when (val res = updateManager.launchInstaller(context)) {
            InstallLaunchResult.Launched -> statusTip = "已拉起系统安装器，请按提示完成更新"
            InstallLaunchResult.NeedUnknownSourcesPermission -> {
                statusTip = "请开启「允许来自此来源的应用」，返回后将自动拉起安装器"
                val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                    data = Uri.parse("package:${context.packageName}")
                }
                runCatching {
                    installPermLauncher.launch(permIntent)
                }.onFailure {
                    runCatching {
                        installPermLauncher.launch(
                            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                data = Uri.parse("package:${context.packageName}")
                            },
                        )
                    }
                }
            }
            is InstallLaunchResult.Failed -> statusTip = res.message
        }
    }

    fun launchWirelessPairingFlow() {
        val scanIntent = Intent(context, WirelessPairingService::class.java).apply {
            action = WirelessPairingService.ACTION_START_SCAN
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(scanIntent)
        } else {
            context.startService(scanIntent)
        }
        wirelessTip = "已开启后台配对监听，请在开发者选项中打开「无线调试 → 使用配对码配对设备」，收到通知后回复 6 位配对码即可"
        runCatching {
            context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
        }
    }

    suspend fun approveAndPair(targetServer: String, code: String?, explicitRoom: String?) {
        val cleanServer = targetServer.trim().trimEnd('/').ifBlank { serverUrl }
        val previous = pairingStore.loadPairing()
        val phoneId = pairingStore.getOrCreatePhoneId()
        val helper = EdgeSignalingClient(NoopSignalingListener)

        if (!code.isNullOrBlank()) {
            val res = withContext(Dispatchers.IO) {
                helper.approvePairingCode(cleanServer, code, passcode, phoneId)
            }
            if (res == null) {
                statusTip = "配对码无效或已过期，请刷新车机二维码重试"
                return
            }
            if (previous != null && previous.roomId != res.roomId && previous.serverUrl.isNotBlank()) {
                withContext(Dispatchers.IO) {
                    helper.unpairRoom(
                        previous.serverUrl,
                        previous.roomId,
                        previous.pairEpoch,
                        previous.passcode,
                        "repaired_new_car",
                    )
                }
            }
            val saved = pairingStore.savePairing(
                roomId = res.roomId,
                pairEpoch = res.pairEpoch,
                browserId = res.browserId,
                browserLabel = res.browserLabel,
                serverUrl = cleanServer,
                passcode = passcode,
            )
            serverUrl = saved.serverUrl
            persistedPairing = saved
            connectStandbyForPairing(saved)
            statusTip = "✓ 已成功配对「${saved.browserLabel}」"
        } else if (!explicitRoom.isNullOrBlank()) {
            if (previous != null && previous.roomId != explicitRoom && previous.serverUrl.isNotBlank()) {
                withContext(Dispatchers.IO) {
                    helper.unpairRoom(
                        previous.serverUrl,
                        previous.roomId,
                        previous.pairEpoch,
                        previous.passcode,
                        "repaired_new_car",
                    )
                }
            }
            val saved = pairingStore.savePairing(
                roomId = explicitRoom,
                pairEpoch = 0,
                browserId = "",
                browserLabel = "蔚来车机",
                serverUrl = cleanServer,
                passcode = passcode,
            )
            serverUrl = saved.serverUrl
            persistedPairing = saved
            connectStandbyForPairing(saved)
            statusTip = "✓ 已连接房间 $explicitRoom"
        }
    }

    val qrLauncher = rememberLauncherForActivityResult(ScanContract()) { result ->
        val raw = result.contents ?: return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val obj = JSONObject(raw)
                val scannedServer = obj.optString("server", serverUrl)
                val scannedCode = obj.optString("code", "")
                val scannedRoom = obj.optString("roomId", "")
                approveAndPair(scannedServer, scannedCode, scannedRoom)
            } catch (t: Throwable) {
                statusTip = "二维码解析失败: ${t.message}"
            }
        }
    }

    fun openPortraitQrScanner() {
        val opts = ScanOptions().apply {
            setCaptureActivity(PortraitCaptureActivity::class.java)
            setOrientationLocked(true)
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt("扫描车机屏幕 NIO Cast 二维码")
            setBeepEnabled(false)
        }
        qrLauncher.launch(opts)
    }

    LaunchedEffect(Unit) {
        updateManager.cleanupObsoleteApksAsync()
        updateManager.autoCheckIfNeeded(serverUrl, isCasting = serviceState.casting)
        val initialPairing = pairingStore.loadPairing()
        persistedPairing = initialPairing
        if (initialPairing != null) {
            connectStandbyForPairing(initialPairing)
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                scope.launch {
                    val probed = withContext(Dispatchers.IO) { privilege.probeActivation() }
                    val wifi = withContext(Dispatchers.IO) { networkGuard.refresh() }
                    activation = probed
                    localWifi = wifi
                    notifGranted = CastNotificationListenerService.isNotificationAccessGranted(context)
                    persistedPairing = pairingStore.loadPairing()
                    runSilentResumeRecoveryIfNeeded(probed)
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(pairingState.succeeded) {
        if (pairingState.succeeded) {
            refreshAllState()
        }
    }

    LaunchedEffect(serviceState.paired) {
        if (!serviceState.paired) {
            persistedPairing = pairingStore.loadPairing()
        }
    }

    LaunchedEffect(updateState) {
        val ready = updateState as? UpdateState.ReadyToInstall
        if (ready != null && ready.autoTriggerInstall) {
            updateManager.consumeAutoTriggerInstall()
            triggerInstallOrRequestPermission()
        }
    }

    val activeWifi = if (serviceState.running) serviceState.wifi else localWifi
    val activeActivation = activation ?: serviceState.activation
    val hasAttentionBadge = updateState is UpdateState.UpdateAvailable ||
        updateState is UpdateState.ReadyToInstall ||
        (activeActivation != null && (activeActivation.activeStatus < 3 || activeActivation.daemonNeedsRestart))

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    val titleText = when (currentRoute) {
                        NavRoute.Home -> "NIO Cast"
                        NavRoute.ActivationGuide -> "激活与权限向导"
                        NavRoute.Diagnostics -> "连接与网络诊断"
                        NavRoute.Settings -> "设置与版本更新"
                    }
                    Text(titleText)
                },
                navigationIcon = {
                    if (currentRoute != NavRoute.Home) {
                        IconButton(onClick = { currentRoute = NavRoute.Home }) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                                contentDescription = "返回",
                            )
                        }
                    }
                },
                actions = {
                    if (currentRoute == NavRoute.Home) {
                        IconButton(onClick = { currentRoute = NavRoute.Diagnostics }) {
                            Icon(
                                imageVector = Icons.Default.Info,
                                contentDescription = "连接与网络诊断",
                            )
                        }
                        IconButton(onClick = { currentRoute = NavRoute.Settings }) {
                            BadgedBox(
                                badge = {
                                    if (hasAttentionBadge) {
                                        Badge()
                                    }
                                },
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Settings,
                                    contentDescription = "设置与版本更新",
                                )
                            }
                        }
                    }
                },
            )
        },
    ) { innerPadding ->
        when (currentRoute) {
            NavRoute.Home -> {
                HomeCockpitScreen(
                    modifier = Modifier.padding(innerPadding),
                    serviceState = serviceState,
                    persistedPairing = persistedPairing,
                    activation = activeActivation,
                    wifi = activeWifi,
                    notificationAccessGranted = notifGranted || serviceState.notificationAccessGranted,
                    updateState = updateState,
                    wirelessBusy = wirelessBusy || pairingState.busy,
                    wirelessTip = pairingState.message.ifBlank { wirelessTip },
                    statusTip = statusTip,
                    onOpenSettings = { currentRoute = NavRoute.Settings },
                    onOpenActivationGuide = { currentRoute = NavRoute.ActivationGuide },
                    onOpenDiagnostics = { currentRoute = NavRoute.Diagnostics },
                    onInstallNow = { triggerInstallOrRequestPermission() },
                    onOneTapActivate = {
                        wirelessBusy = true
                        wirelessTip = "正在搜索无线调试端口并激活…"
                        scope.launch {
                            val (ok, msg) = withContext(Dispatchers.IO) {
                                privilege.activateViaWirelessAdb()
                            }
                            wirelessBusy = false
                            wirelessTip = if (ok) "✓ $msg" else msg
                            refreshAllState()
                        }
                    },
                    onStartAutoActivation = { launchWirelessPairingFlow() },
                    onScanQr = { openPortraitQrScanner() },
                    onOpenManualPair = { showManualPairDialog = true },
                    onStartCast = { startServiceAction(NioCastSessionService.ACTION_REQUEST_START_CAST) },
                    onStopCast = { startServiceAction(NioCastSessionService.ACTION_STOP_CAST) },
                    onToggleAudioRoute = { startServiceAction(NioCastSessionService.ACTION_TOGGLE_AUDIO_ROUTE) },
                    onRequestUnpair = { showUnpairDialog = true },
                    onOpenWifiSettings = {
                        runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
                    },
                    onRefreshState = { refreshAllState() },
                    onOpenNotificationAccess = {
                        runCatching {
                            context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                        }
                    },
                )
            }
            NavRoute.ActivationGuide -> {
                ActivationGuideScreen(
                    modifier = Modifier.padding(innerPadding),
                    activation = activeActivation,
                    wifi = activeWifi,
                    notificationAccessGranted = notifGranted || serviceState.notificationAccessGranted,
                    wirelessBusy = wirelessBusy,
                    wirelessTip = wirelessTip,
                    pairingState = pairingState,
                    privilege = privilege,
                    onSetWirelessBusy = { wirelessBusy = it },
                    onSetWirelessTip = { wirelessTip = it },
                    onRefreshAll = { refreshAllState() },
                    onLaunchWirelessPairing = { launchWirelessPairingFlow() },
                )
            }
            NavRoute.Diagnostics -> {
                DiagnosticsScreen(
                    modifier = Modifier.padding(innerPadding),
                    serverUrl = serverUrl,
                    serviceState = serviceState,
                    wifi = activeWifi,
                    onRefreshWifi = { refreshAllState() },
                )
            }
            NavRoute.Settings -> {
                SettingsAndUpdatesScreen(
                    modifier = Modifier.padding(innerPadding),
                    serverUrl = serverUrl,
                    passcode = passcode,
                    paired = persistedPairing != null || serviceState.paired,
                    isCasting = serviceState.casting,
                    updateState = updateState,
                    autoCheckEnabled = autoCheckEnabled,
                    onSaveServerConfig = { newUrl, newPass ->
                        val cleanUrl = newUrl.trim().trimEnd('/')
                        val cleanPass = newPass.trim()
                        pairingStore.saveServerConfig(cleanUrl, cleanPass)
                        serverUrl = cleanUrl
                        passcode = cleanPass
                        val existing = pairingStore.loadPairing()
                        if (existing != null) {
                            val updated = pairingStore.savePairing(
                                roomId = existing.roomId,
                                pairEpoch = existing.pairEpoch,
                                browserId = existing.browserId,
                                browserLabel = existing.browserLabel,
                                serverUrl = cleanUrl,
                                passcode = cleanPass,
                            )
                            persistedPairing = updated
                            connectStandbyForPairing(updated)
                        }
                    },
                    onToggleAutoCheck = { updateManager.setAutoCheckEnabled(it) },
                    onCheckNow = {
                        updateManager.checkForUpdates(serverUrl, manual = true, isCasting = serviceState.casting)
                    },
                    onStartDownload = { release -> updateManager.startDownload(serverUrl, release) },
                    onCancelDownload = { updateManager.cancelDownload() },
                    onOpenDetails = { updateManager.reopenDialog() },
                    onInstallNow = { triggerInstallOrRequestPermission() },
                )
            }
        }
    }

    if (showUnpairDialog) {
        val label = serviceState.browserLabel.ifBlank { persistedPairing?.browserLabel ?: "当前车机" }
        AlertDialog(
            onDismissRequest = { showUnpairDialog = false },
            title = { Text("确认解除配对？") },
            text = { Text("解除与「$label」的绑定后，车机页面将重新生成配对二维码；下次投屏前需重新扫码。") },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                    onClick = {
                        showUnpairDialog = false
                        startServiceAction(NioCastSessionService.ACTION_UNPAIR)
                        persistedPairing = null
                        statusTip = "已解除与车机的配对"
                    },
                ) {
                    Text("解除配对")
                }
            },
            dismissButton = {
                TextButton(onClick = { showUnpairDialog = false }) {
                    Text("取消")
                }
            },
        )
    }

    if (showManualPairDialog) {
        var input by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showManualPairDialog = false },
            title = { Text("手动配对车机") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "请输入 6 位一次性配对码或固定房间号：",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    OutlinedTextField(
                        value = input,
                        onValueChange = { input = it.trim() },
                        label = { Text("配对码 / 房间号") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = input.length >= 4,
                    onClick = {
                        val trimmed = input.trim()
                        showManualPairDialog = false
                        scope.launch {
                            if (trimmed.length == 6 && trimmed.all { it.isLetterOrDigit() }) {
                                approveAndPair(serverUrl, trimmed, null)
                            } else {
                                approveAndPair(serverUrl, null, trimmed)
                            }
                        }
                    },
                ) {
                    Text("确认配对")
                }
            },
            dismissButton = {
                TextButton(onClick = { showManualPairDialog = false }) {
                    Text("取消")
                }
            },
        )
    }

    val dialogState = updateState as? UpdateState.UpdateAvailable
    if (dialogState != null && dialogState.showDialog) {
        UpdatePromptDialog(
            state = dialogState,
            isCasting = serviceState.casting,
            onUpdateNow = {
                updateManager.dismissDialog()
                updateManager.startDownload(serverUrl, dialogState.release)
            },
            onSkipVersion = { updateManager.skipVersion(dialogState.release.versionCode) },
            onDismiss = { updateManager.dismissDialog() },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HomeCockpitScreen(
    serviceState: CastServiceState,
    persistedPairing: PairedCarInfo?,
    activation: ActivationSnapshot?,
    wifi: HotspotWifiSnapshot,
    notificationAccessGranted: Boolean,
    updateState: UpdateState,
    wirelessBusy: Boolean,
    wirelessTip: String,
    statusTip: String,
    onOpenSettings: () -> Unit,
    onOpenActivationGuide: () -> Unit,
    onOpenDiagnostics: () -> Unit,
    onInstallNow: () -> Unit,
    onOneTapActivate: () -> Unit,
    onStartAutoActivation: () -> Unit,
    onScanQr: () -> Unit,
    onOpenManualPair: () -> Unit,
    onStartCast: () -> Unit,
    onStopCast: () -> Unit,
    onToggleAudioRoute: () -> Unit,
    onRequestUnpair: () -> Unit,
    onOpenWifiSettings: () -> Unit,
    onRefreshState: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val isPaired = serviceState.paired || persistedPairing != null
    val carLabel = serviceState.browserLabel
        .ifBlank { persistedPairing?.browserLabel ?: "蔚来车机" }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        CompactUpdateBanner(
            updateState = updateState,
            onOpenSettings = onOpenSettings,
            onInstallNow = onInstallNow,
        )

        ActivationStatusStrip(
            activation = activation,
            notificationAccessGranted = notificationAccessGranted,
            wirelessBusy = wirelessBusy,
            wirelessTip = wirelessTip,
            onOneTapActivate = onOneTapActivate,
            onStartAutoActivation = onStartAutoActivation,
            onOpenActivationGuide = onOpenActivationGuide,
            onOpenNotificationAccess = onOpenNotificationAccess,
        )

        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
        ) {
            Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                when {
                    !isPaired -> {
                        Text("连接并配对车机", style = MaterialTheme.typography.headlineSmall)
                        Text(
                            "在车机浏览器打开 NIO Cast 页面，扫码即可完成长期配对并实时同步在线状态。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (statusTip.isNotBlank()) {
                            Text(statusTip, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
                        } else if (!serviceState.lastError.isNullOrBlank()) {
                            Text(serviceState.lastError, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                        }
                        Button(
                            onClick = onScanQr,
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(16.dp),
                        ) {
                            Text("扫码配对车机", style = MaterialTheme.typography.titleMedium)
                        }
                        TextButton(
                            onClick = onOpenManualPair,
                            modifier = Modifier.align(Alignment.CenterHorizontally),
                        ) {
                            Text("手动输入配对码或房间号")
                        }
                    }

                    serviceState.casting -> {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("正在投屏", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                                Text(carLabel, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                            }
                            val pathLabel = when (serviceState.transportPath) {
                                "lan-udp" -> "LAN UDP 直连"
                                "lan-tcp" -> "LAN TCP 直连"
                                "lan-prflx" -> "LAN 直连"
                                else -> serviceState.webrtcState
                            }
                            AssistChip(onClick = onOpenDiagnostics, label = { Text(pathLabel) })
                        }

                        // 2x2 Bento live telemetry cards
                        val metrics = serviceState.liveMetrics
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                            BentoMetricCard(
                                label = "往返延迟",
                                value = metrics.rttMs?.let { "${it} ms" } ?: "--",
                                modifier = Modifier.weight(1f),
                            )
                            BentoMetricCard(
                                label = "实时帧率",
                                value = if (metrics.encodeFps > 0.1) String.format(Locale.US, "%.0f fps", metrics.encodeFps) else "--",
                                modifier = Modifier.weight(1f),
                            )
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                            BentoMetricCard(
                                label = "编码码率",
                                value = if (metrics.bitrateMbps > 0.01) String.format(Locale.US, "%.1f Mbps", metrics.bitrateMbps) else "--",
                                modifier = Modifier.weight(1f),
                            )
                            BentoMetricCard(
                                label = "虚拟屏 / 温控",
                                value = "${metrics.activeSlots} 屏 · L${serviceState.thermalStatus}",
                                modifier = Modifier.weight(1f),
                            )
                        }

                        if (!serviceState.lastError.isNullOrBlank()) {
                            Text(
                                serviceState.lastError,
                                color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }

                        Row(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            FilledTonalButton(
                                onClick = onToggleAudioRoute,
                                modifier = Modifier.weight(1f).height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text(if (serviceState.audioToCar) "声音：车机网页" else "声音：手机·蓝牙")
                            }
                            Button(
                                onClick = onStopCast,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.errorContainer,
                                    contentColor = MaterialTheme.colorScheme.onErrorContainer,
                                ),
                                modifier = Modifier.weight(1f).height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text("停止投屏")
                            }
                        }
                    }

                    else -> {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("已配对车机", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                Text(carLabel, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                            }
                            AssistChip(
                                onClick = onRefreshState,
                                leadingIcon = {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(
                                                if (serviceState.webOnline) Color(0xFF34C759)
                                                else MaterialTheme.colorScheme.outline,
                                            ),
                                    )
                                },
                                label = {
                                    Text(
                                        when {
                                            serviceState.webOnline -> "车机在线"
                                            serviceState.running -> "车机离线"
                                            else -> "正在重连"
                                        },
                                    )
                                },
                            )
                        }

                        // Compact Hotspot Wi-Fi summary
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(onClick = onOpenWifiSettings),
                            shape = RoundedCornerShape(14.dp),
                            color = if (wifi.wifiConnected) {
                                MaterialTheme.colorScheme.surfaceVariant
                            } else {
                                MaterialTheme.colorScheme.errorContainer
                            },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                val band = when (wifi.wifiBand) {
                                    "5g" -> "5 GHz"
                                    "6g" -> "6 GHz"
                                    "2.4g" -> "2.4 GHz（建议切 5 GHz）"
                                    else -> "未知频段"
                                }
                                Text(
                                    if (wifi.wifiConnected) "Wi-Fi 就绪 · $band · ${wifi.wifiIp ?: "-"}"
                                    else "未连车机 Wi-Fi 热点 · 点此去连接",
                                    style = MaterialTheme.typography.bodySmall,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    "Wi-Fi",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }

                        if (statusTip.isNotBlank()) {
                            Text(statusTip, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
                        }
                        if (!serviceState.lastError.isNullOrBlank()) {
                            Text(serviceState.lastError, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                        } else if (serviceState.signalingStatus.contains("发起投屏")) {
                            Text(serviceState.signalingStatus, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
                        }

                        Button(
                            onClick = onStartCast,
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(16.dp),
                        ) {
                            Text(
                                if (serviceState.webOnline) "开始投屏" else "等待车机上线后开始投屏",
                                style = MaterialTheme.typography.titleMedium,
                            )
                        }

                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            FilledTonalButton(onClick = onScanQr) {
                                Text("重新扫码配对")
                            }
                            OutlinedButton(onClick = onRequestUnpair) {
                                Text("解除配对")
                            }
                        }
                    }
                }
            }
        }

        // Secondary navigation shortcuts
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            FilledTonalButton(
                onClick = onOpenActivationGuide,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(16.dp),
            ) {
                Text("激活与权限向导")
            }
            OutlinedButton(
                onClick = onOpenDiagnostics,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(16.dp),
            ) {
                Text("诊断与日志")
            }
        }
    }
}

@Composable
private fun ActivationStatusStrip(
    activation: ActivationSnapshot?,
    notificationAccessGranted: Boolean,
    wirelessBusy: Boolean,
    wirelessTip: String,
    onOneTapActivate: () -> Unit,
    onStartAutoActivation: () -> Unit,
    onOpenActivationGuide: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
) {
    when {
        activation == null -> {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceVariant,
            ) {
                Text(
                    "正在检测虚拟屏与系统权限…",
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }

        activation.activeStatus == 3 && !activation.daemonNeedsRestart -> {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(onClick = onOpenActivationGuide),
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.secondaryContainer,
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = Icons.Default.CheckCircle,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        val modeLabel = if (activation.method == ActivationMethod.WIRELESS_ADB) "无线调试" else "ADB 5555"
                        Text(
                            "已激活（$modeLabel）· 支持多虚拟屏${if (notificationAccessGranted) "与通知同步" else ""}",
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                if (!notificationAccessGranted) {
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(onClick = onOpenNotificationAccess),
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                    ) {
                        Text(
                            "通知同步尚未开启：点此一键授权「通知使用权」，让车机显示微信/消息提醒",
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                if (activation.miuiInputAllowed == false) {
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(onClick = onOpenActivationGuide),
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.errorContainer,
                    ) {
                        Text(
                            "小米设备提示：请在开发者选项同时打开「USB 调试（安全设置）」否则无法触控反控",
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                        )
                    }
                }
            }
        }

        activation.wirelessPaired || activation.daemonNeedsRestart -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = Icons.Default.Warning,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            if (activation.daemonNeedsRestart) "后台服务版本需更新" else "手机已重启，需 3 秒恢复虚拟屏权限",
                            style = MaterialTheme.typography.titleSmall,
                        )
                    }
                    Text(
                        if (wirelessTip.isNotBlank()) wirelessTip
                        else "开启开发者选项中的「无线调试」开关后，点击「一键无线激活」即可恢复（无需重新配对）。",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(enabled = !wirelessBusy, onClick = onOneTapActivate) {
                            Text(if (wirelessBusy) "激活中…" else "一键无线激活")
                        }
                        TextButton(onClick = onOpenActivationGuide) {
                            Text("查看指引")
                        }
                    }
                }
            }
        }

        else -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.errorContainer,
                    contentColor = MaterialTheme.colorScheme.onErrorContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("需先激活虚拟屏与触控反控权限", style = MaterialTheme.typography.titleSmall)
                    Text(
                        if (wirelessTip.isNotBlank()) wirelessTip
                        else "纯手机端内置无线调试激活（免电脑），约 15 秒即可完成一次永久配置。",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(enabled = !wirelessBusy, onClick = onStartAutoActivation) {
                            Text("一键开始自动激活")
                        }
                        TextButton(onClick = onOpenActivationGuide) {
                            Text("查看图文指南")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BentoMetricCard(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
    ) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(4.dp))
            Text(
                value,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

private object NoopSignalingListener : SignalingListener {
    override fun onSignalingConnected(roomId: String) {}
    override fun onSignalingDisconnected(reason: String) {}
    override fun onPeerOnline(role: String, name: String) {}
    override fun onPeerOffline(role: String, name: String) {}
    override fun onSignalMessage(signalType: String, msg: JSONObject) {}
    override fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?) {}
}
