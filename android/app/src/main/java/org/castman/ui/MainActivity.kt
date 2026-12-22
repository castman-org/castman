package org.castman.ui

import android.Manifest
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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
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
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.castman.BuildConfig
import org.castman.network.HotspotNetworkGuard
import org.castman.network.DiagnosticLogStore
import org.castman.network.HotspotWifiSnapshot
import org.castman.privilege.ActivationMethod
import org.castman.privilege.ActivationSnapshot
import org.castman.privilege.PrivilegeManager
import org.castman.service.CarBluetoothMonitor
import org.castman.service.CastNotificationListenerService
import org.castman.service.CastServiceState
import org.castman.service.CastStartRequestPolicy
import org.castman.service.CastmanSessionService
import org.castman.service.PhoneStatusTone
import org.castman.service.WirelessPairingService
import org.castman.signaling.EdgeSignalingClient
import org.castman.signaling.PairedCarInfo
import org.castman.signaling.BrowserWakeMonitor
import org.castman.signaling.PairingStore
import org.castman.signaling.sameRoom
import org.castman.signaling.SignalingListener
import org.castman.update.AppReleaseInfo
import org.castman.update.AppUpdateManager
import org.castman.update.InstallLaunchResult
import org.castman.update.UpdateState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale

private sealed interface NavRoute {
    data object Home : NavRoute
    data object ActivationGuide : NavRoute
    data object Settings : NavRoute
    data object Diagnostics : NavRoute
    data object Version : NavRoute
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
        DiagnosticLogStore.initialize(this)
        // Bind to CastmanSessionService so onTaskRemoved() fires and kills DisplayHostDaemon
        // even when the user swipes the app away from Recents without actively casting.
        taskWatcherBound = runCatching {
            bindService(
                Intent(this, CastmanSessionService::class.java),
                taskWatcherConnection,
                Context.BIND_AUTO_CREATE,
            )
        }.getOrDefault(false)
        setContent {
            CastmanTheme {
                CastCockpitApp(lifecycleOwner = this@MainActivity)
            }
        }
    }

    override fun onStart() {
        super.onStart()
        DiagnosticLogStore.info("APP", "foreground")
    }

    override fun onStop() {
        DiagnosticLogStore.info("APP", "background")
        super.onStop()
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
private fun CastCockpitApp(lifecycleOwner: LifecycleOwner) {
    val context = LocalContext.current
    val semantic = LocalCastmanPhoneColors.current
    val pairingStore = remember { PairingStore(context) }
    var browserRevision by remember { mutableLongStateOf(0L) }
    DisposableEffect(context) {
        val prefs = PairingStore.openPrefs(context)
        val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key?.startsWith("kind:") == true || key?.startsWith("alias:") == true) browserRevision++
        }
        prefs.registerOnSharedPreferenceChangeListener(listener)
        onDispose { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    val privilege = remember { PrivilegeManager(context) }
    val networkGuard = remember { HotspotNetworkGuard(context) }
    val updateManager = remember { AppUpdateManager.getInstance(context) }
    val scope = rememberCoroutineScope()

    val serviceState by CastmanSessionService.state.collectAsStateWithLifecycle()
    val pairingState by WirelessPairingService.state.collectAsStateWithLifecycle()
    val updateState by updateManager.state.collectAsStateWithLifecycle()
    val autoCheckEnabled by updateManager.autoCheckEnabled.collectAsStateWithLifecycle()

    var routeStack by remember { mutableStateOf(listOf<NavRoute>(NavRoute.Home)) }
    val currentRoute = routeStack.lastOrNull() ?: NavRoute.Home

    var serverUrl by remember { mutableStateOf(pairingStore.getServerUrl(BuildConfig.DEFAULT_SERVER_URL)) }
    var passcode by remember { mutableStateOf(pairingStore.getPasscode()) }
    var persistedPairing by remember { mutableStateOf(pairingStore.loadPairing()) }

    var activation by remember { mutableStateOf<ActivationSnapshot?>(null) }
    var localWifi by remember { mutableStateOf(HotspotWifiSnapshot()) }
    var notifGranted by remember {
        mutableStateOf(CastNotificationListenerService.isNotificationAccessGranted(context))
    }
    var btPermissionGranted by remember {
        mutableStateOf(CarBluetoothMonitor.hasBluetoothPermission(context))
    }
    var carBtKeepAliveEnabled by remember { mutableStateOf(pairingStore.carBluetoothKeepAlive) }
    var statusTip by remember { mutableStateOf("") }
    var wirelessTip by remember { mutableStateOf("") }
    var wirelessBusy by remember { mutableStateOf(false) }
    var showBrowsers by remember { mutableStateOf(false) }
    var showUnpairDialog by remember { mutableStateOf(false) }
    var showManualPairDialog by remember { mutableStateOf(false) }
    var lastSilentResumeMs by remember { mutableLongStateOf(0L) }

    fun navigateTo(route: NavRoute) {
        if (currentRoute != route) {
            routeStack = routeStack + route
        }
    }

    fun navigateBack() {
        routeStack = if (routeStack.size > 1) {
            routeStack.dropLast(1)
        } else {
            listOf(NavRoute.Home)
        }
    }

    BackHandler(enabled = routeStack.size > 1) {
        navigateBack()
    }

    fun startServiceAction(actionName: String, configure: (Intent.() -> Unit)? = null) {
        val intent = Intent(context, CastmanSessionService::class.java).apply {
            action = actionName
            configure?.invoke(this)
        }
        context.startService(intent)
    }

    fun connectStandbyForPairing(info: PairedCarInfo) {
        if (info.roomId.isBlank() || info.serverUrl.isBlank()) return
        startServiceAction(CastmanSessionService.ACTION_CONNECT) {
            putExtra(CastmanSessionService.EXTRA_SERVER_URL, info.serverUrl)
            putExtra(CastmanSessionService.EXTRA_ROOM_ID, info.roomId)
            putExtra(CastmanSessionService.EXTRA_PASSCODE, info.passcode)
            putExtra(CastmanSessionService.EXTRA_PAIR_EPOCH, info.pairEpoch)
            putExtra(CastmanSessionService.EXTRA_BROWSER_LABEL, info.browserLabel)
        }
    }

    fun refreshAllState() {
        val currentPairing = persistedPairing ?: pairingStore.loadPairing()
        if (serviceState.backgroundStandby && currentPairing != null) {
            connectStandbyForPairing(currentPairing)
        } else {
            CastmanSessionService.reconnectOrProbeSignaling()
        }
        CastmanSessionService.refreshWifi()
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

    val btPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        btPermissionGranted = granted || CarBluetoothMonitor.hasBluetoothPermission(context)
        if (btPermissionGranted) {
            startServiceAction(CastmanSessionService.ACTION_REFRESH_CAR_BLUETOOTH)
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
            val saved = pairingStore.savePairing(
                roomId = res.roomId,
                pairEpoch = res.pairEpoch,
                browserId = res.browserId,
                browserLabel = res.browserLabel,
                serverUrl = cleanServer,
                passcode = passcode,
            )
            serverUrl = saved.serverUrl
            passcode = saved.passcode
            persistedPairing = saved
            connectStandbyForPairing(saved)
            statusTip = "✓ 已成功配对「${saved.browserLabel}」"
        } else if (!explicitRoom.isNullOrBlank()) {
            val known = pairingStore.savedBrowsers().firstOrNull {
                it.roomId == explicitRoom.trim() && it.serverUrl == cleanServer
            }
            val saved = if (known != null) pairingStore.select(known) else pairingStore.savePairing(
                roomId = explicitRoom,
                pairEpoch = 0,
                browserId = "",
                browserLabel = "车机浏览器",
                serverUrl = cleanServer,
                passcode = passcode,
            )
            serverUrl = saved.serverUrl
            passcode = saved.passcode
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
                if (android.net.Uri.parse(scannedServer).host == "nio-cast.wnli.cc") {
                    statusTip = "请在车机打开 go.castman.org 后重新扫码"
                    return@launch
                }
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
            setPrompt("扫描车机屏幕 castman 二维码")
            setBeepEnabled(false)
        }
        qrLauncher.launch(opts)
    }

    LaunchedEffect(Unit) {
        updateManager.cleanupObsoleteApksAsync()
        // Emulator-only replacement for the camera scan. Still approve a fresh
        // local Worker grant through the same path used by the QR callback.
        if (BuildConfig.DEBUG && Build.HARDWARE in setOf("ranchu", "goldfish")) {
            val grant = context.filesDir.resolve("emulator-pair.code")
            if (grant.isFile) {
                val code = grant.readText().trim()
                if (grant.delete() && code.matches(Regex("[A-Za-z0-9]{6}"))) {
                    passcode = "" // Never send credentials saved for a different server to localhost.
                    approveAndPair("http://127.0.0.1:5173", code, null)
                    return@LaunchedEffect
                }
            }
        }
        val initialPairing = pairingStore.loadPairing()
        persistedPairing = initialPairing
        if (initialPairing != null) {
            connectStandbyForPairing(initialPairing)
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    if (pairingStore.loadPairing() != null) {
                        startServiceAction(CastmanSessionService.ACTION_APP_FOREGROUND)
                    }
                }
                Lifecycle.Event.ON_STOP -> {
                    val changing = (lifecycleOwner as? ComponentActivity)?.isChangingConfigurations == true
                    if (!changing) {
                        startServiceAction(CastmanSessionService.ACTION_APP_BACKGROUND)
                    }
                }
                Lifecycle.Event.ON_RESUME -> {
                    val currentServerUrl = pairingStore.getServerUrl(BuildConfig.DEFAULT_SERVER_URL)
                    updateManager.autoCheckIfNeeded(
                        serverUrl = currentServerUrl,
                        isCasting = CastmanSessionService.state.value.casting,
                        isColdLaunch = false,
                    )
                    scope.launch {
                        CastmanSessionService.refreshWifi()
                        val probed = withContext(Dispatchers.IO) { privilege.probeActivation() }
                        val wifi = withContext(Dispatchers.IO) { networkGuard.refresh() }
                        activation = probed
                        localWifi = wifi
                        notifGranted = CastNotificationListenerService.isNotificationAccessGranted(context)
                        btPermissionGranted = CarBluetoothMonitor.hasBluetoothPermission(context)
                        carBtKeepAliveEnabled = pairingStore.carBluetoothKeepAlive
                        persistedPairing = pairingStore.loadPairing()
                        runSilentResumeRecoveryIfNeeded(probed)
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    DisposableEffect(networkGuard) {
        networkGuard.startObserving()
        onDispose { networkGuard.stopObserving() }
    }

    LaunchedEffect(networkGuard) {
        networkGuard.snapshot.collect { localWifi = it }
    }

    LaunchedEffect(pairingState.succeeded) {
        if (pairingState.succeeded) {
            refreshAllState()
        }
    }

    LaunchedEffect(serviceState.paired, serviceState.roomId, serviceState.pairEpoch) {
        val saved = pairingStore.loadPairing()
        if (saved != null && persistedPairing?.sameRoom(saved) != true) {
            statusTip = ""
            serverUrl = saved.serverUrl
            passcode = saved.passcode
            showUnpairDialog = false
            showBrowsers = false
        }
        persistedPairing = saved
    }

    // After removing the active browser there may still be inactive pairings.
    // With no session service, watch those only while the activity is visible.
    if (persistedPairing == null && !serviceState.paired) {
        DisposableEffect(lifecycleOwner, showBrowsers) {
            val monitor = BrowserWakeMonitor(scope, pairingStore) { target ->
                val saved = pairingStore.select(target)
                connectStandbyForPairing(saved)
            }
            val observer = LifecycleEventObserver { _, event ->
                if (event == Lifecycle.Event.ON_START) monitor.refresh(true)
                if (event == Lifecycle.Event.ON_STOP) monitor.refresh(false)
            }
            lifecycleOwner.lifecycle.addObserver(observer)
            onDispose {
                lifecycleOwner.lifecycle.removeObserver(observer)
                monitor.refresh(false)
            }
        }
    }

    LaunchedEffect(serviceState.casting) {
        if (serviceState.casting) {
            statusTip = ""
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
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            if (currentRoute == NavRoute.Home) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.background)
                        .statusBarsPadding()
                        .padding(horizontal = 20.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        PhoneBrandIcon(size = 28.dp)
                        Text(
                            text = "castman",
                            fontSize = 20.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onBackground,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.surfaceContainer)
                            .clickable { navigateTo(NavRoute.Settings) },
                        contentAlignment = Alignment.Center,
                    ) {
                        PhoneIconSettings(size = 20.dp, tint = MaterialTheme.colorScheme.onSurface)
                        if (hasAttentionBadge) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 8.dp, end = 8.dp)
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(semantic.badgeDot),
                            )
                        }
                    }
                }
            } else {
                val titleText = when (currentRoute) {
                    NavRoute.Home -> "castman"
                    NavRoute.ActivationGuide -> "图文激活向导"
                    NavRoute.Settings -> "更多功能与设置"
                    NavRoute.Diagnostics -> "技术细节与网络诊断"
                    NavRoute.Version -> "版本信息与更新"
                }
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.background)
                        .statusBarsPadding(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(32.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.surfaceContainer)
                                .clickable { navigateBack() },
                            contentAlignment = Alignment.Center,
                        ) {
                            PhoneIconBack(size = 16.dp, tint = MaterialTheme.colorScheme.onSurface)
                        }
                        Text(
                            text = titleText,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onBackground,
                        )
                    }
                    HorizontalDivider(thickness = 1.dp, color = semantic.outlineHairline)
                }
            }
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
                    showCarBluetoothPermissionPrompt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                        carBtKeepAliveEnabled &&
                        !btPermissionGranted &&
                        (serviceState.paired || persistedPairing != null),
                    onRequestCarBluetoothPermission = {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            btPermLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
                        }
                    },
                    updateState = updateState,
                    wirelessBusy = wirelessBusy || pairingState.busy,
                    wirelessTip = pairingState.message.ifBlank { wirelessTip },
                    statusTip = statusTip,
                    onOpenVersion = { navigateTo(NavRoute.Version) },
                    onOpenActivationGuide = { navigateTo(NavRoute.ActivationGuide) },
                    onStartUpdateDownload = { release ->
                        updateManager.dismissDialog()
                        updateManager.startDownload(serverUrl, release)
                    },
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
                    browserKind = remember(persistedPairing, browserRevision) {
                        persistedPairing?.let(pairingStore::browserKind).orEmpty()
                    },
                    browserAlias = persistedPairing?.let(pairingStore::alias).orEmpty(),
                    hasSaved = persistedPairing != null || pairingStore.savedBrowsers().isNotEmpty(),
                    onBrowsers = { showBrowsers = true },
                    onScanQr = { openPortraitQrScanner() },
                    onStartCast = {
                        statusTip = ""
                        startServiceAction(CastmanSessionService.ACTION_REQUEST_START_CAST)
                    },
                    onStopCast = { startServiceAction(CastmanSessionService.ACTION_STOP_CAST) },
                    onSetAudioRoute = { toCar ->
                        startServiceAction(CastmanSessionService.ACTION_SET_AUDIO_ROUTE) {
                            putExtra(CastmanSessionService.EXTRA_AUDIO_TO_CAR, toCar)
                        }
                    },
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

            NavRoute.Settings -> {
                SettingsHubScreen(
                    modifier = Modifier.padding(innerPadding),
                    serverUrl = serverUrl,
                    passcode = passcode,
                    paired = persistedPairing != null || serviceState.paired,
                    serviceState = serviceState,
                    updateState = updateState,
                    onOpenDiagnostics = { navigateTo(NavRoute.Diagnostics) },
                    onOpenActivationGuide = { navigateTo(NavRoute.ActivationGuide) },
                    onOpenVersion = { navigateTo(NavRoute.Version) },
                    onOpenManualPair = {
                        if (serviceState.casting) showBrowsers = true else showManualPairDialog = true
                    },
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
                )
            }

            NavRoute.Diagnostics -> {
                DiagnosticsScreen(
                    modifier = Modifier.padding(innerPadding),
                    activation = activeActivation,
                    serverUrl = serverUrl,
                    serviceState = serviceState,
                    wifi = activeWifi,
                    onRefreshWifi = { refreshAllState() },
                )
            }

            NavRoute.Version -> {
                VersionAndUpdateScreen(
                    modifier = Modifier.padding(innerPadding),
                    isCasting = serviceState.casting,
                    updateState = updateState,
                    autoCheckEnabled = autoCheckEnabled,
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

    if (showBrowsers) {
        BrowserSheet(
            browserRevision = browserRevision,
            store = pairingStore,
            current = persistedPairing,
            casting = serviceState.casting,
            onDismiss = { showBrowsers = false },
            onSelect = { target ->
                showBrowsers = false
                val saved = pairingStore.select(target)
                serverUrl = saved.serverUrl
                passcode = saved.passcode
                persistedPairing = saved
                statusTip = ""
                connectStandbyForPairing(saved)
            },
            onRename = { info, name ->
                pairingStore.rename(info, name)
                showBrowsers = false
            },
            onRemove = { info ->
                showBrowsers = false
                if (pairingStore.loadPairing()?.sameRoom(info) == true) {
                    startServiceAction(CastmanSessionService.ACTION_UNPAIR)
                    persistedPairing = null
                } else if (pairingStore.forgetInactive(info)) {
                    scope.launch {
                        val ok = withContext(Dispatchers.IO) {
                            EdgeSignalingClient(NoopSignalingListener).unpairRoom(
                                info.serverUrl, info.roomId, info.pairEpoch, info.passcode,
                            )
                        }
                        if (!ok) statusTip = "已从本机移除，未能确认浏览器端解除配对"
                    }
                }
            },
            onScan = { showBrowsers = false; openPortraitQrScanner() },
            onManual = { showBrowsers = false; showManualPairDialog = true },
        )
    }

    if (showUnpairDialog) {
        val label = persistedPairing?.let(pairingStore::alias).orEmpty().ifBlank {
            serviceState.browserLabel.ifBlank { persistedPairing?.browserLabel ?: "当前车机" }
        }
        AlertDialog(
            onDismissRequest = { showUnpairDialog = false },
            title = { Text("确认解除配对？") },
            text = { Text("解除与「$label」的绑定后，车机页面将重新生成配对二维码；下次投屏前需重新扫码。") },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(
                        containerColor = semantic.dangerAction,
                        contentColor = semantic.dangerActionText,
                    ),
                    onClick = {
                        showUnpairDialog = false
                        startServiceAction(CastmanSessionService.ACTION_UNPAIR)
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

@Composable
private fun HomeCockpitScreen(
    serviceState: CastServiceState,
    persistedPairing: PairedCarInfo?,
    activation: ActivationSnapshot?,
    wifi: HotspotWifiSnapshot,
    notificationAccessGranted: Boolean,
    showCarBluetoothPermissionPrompt: Boolean,
    onRequestCarBluetoothPermission: () -> Unit,
    updateState: UpdateState,
    wirelessBusy: Boolean,
    wirelessTip: String,
    statusTip: String,
    onOpenVersion: () -> Unit,
    onOpenActivationGuide: () -> Unit,
    onStartUpdateDownload: (AppReleaseInfo) -> Unit,
    onInstallNow: () -> Unit,
    onOneTapActivate: () -> Unit,
    browserKind: String,
    browserAlias: String,
    hasSaved: Boolean,
    onBrowsers: () -> Unit,
    onScanQr: () -> Unit,
    onStartCast: () -> Unit,
    onStopCast: () -> Unit,
    onSetAudioRoute: (Boolean) -> Unit,
    onRequestUnpair: () -> Unit,
    onOpenWifiSettings: () -> Unit,
    onRefreshState: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val semantic = LocalCastmanPhoneColors.current
    val isPaired = serviceState.paired || persistedPairing != null
    val carLabel = serviceState.browserLabel
        .ifBlank { persistedPairing?.browserLabel ?: "车机浏览器" }
    val browser = browserType(browserKind, carLabel)
    val isActivatedReady = activation != null &&
        activation.activeStatus == 3 &&
        !activation.daemonNeedsRestart

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .padding(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        CompactUpdateBanner(
            updateState = updateState,
            onOpenVersion = onOpenVersion,
            onStartDownload = onStartUpdateDownload,
            onInstallNow = onInstallNow,
        )

        ActivationStatusStrip(
            activation = activation,
            notificationAccessGranted = notificationAccessGranted,
            wirelessBusy = wirelessBusy,
            wirelessTip = wirelessTip,
            onOneTapActivate = onOneTapActivate,
            onOpenActivationGuide = onOpenActivationGuide,
            onOpenNotificationAccess = onOpenNotificationAccess,
        )

        if (showCarBluetoothPermissionPrompt) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .clickable(onClick = onRequestCarBluetoothPermission),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainer,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "授予「附近设备」权限，连接车载蓝牙时自动上线并保持在线",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = "去授权 ›",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(28.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                when {
                    !isPaired -> {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 12.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(72.dp)
                                    .clip(RoundedCornerShape(24.dp))
                                    .background(MaterialTheme.colorScheme.primaryContainer),
                                contentAlignment = Alignment.Center,
                            ) {
                                PhoneIconQr(
                                    size = 32.dp,
                                    tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                )
                            }
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = "扫码绑定车机浏览器",
                                    fontSize = 16.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    textAlign = TextAlign.Center,
                                )
                                Text(
                                    text = "请将手机连接至车机 Wi-Fi 热点，随后扫描车机屏幕上的二维码完成配对。",
                                    fontSize = 12.sp,
                                    lineHeight = 18.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }

                        if (statusTip.isNotBlank()) {
                            Text(
                                text = statusTip,
                                fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.primary,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        } else if (!serviceState.lastError.isNullOrBlank()) {
                            Text(
                                text = serviceState.lastError,
                                fontSize = 12.sp,
                                color = semantic.dangerText,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        if (hasSaved) {
                            TextButton(onClick = onBrowsers) { Text("切换浏览器") }
                        }
                        Button(
                            onClick = onScanQr,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(50.dp),
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.primary,
                                contentColor = MaterialTheme.colorScheme.onPrimary,
                            ),
                        ) {
                            Text(
                                text = "扫码配对车机",
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }

                    else -> {
                        // Paired Car Header (shared across Standby and Casting)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                modifier = Modifier.weight(1f).clickable(onClick = onBrowsers),
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(44.dp)
                                        .clip(RoundedCornerShape(16.dp))
                                        .background(MaterialTheme.colorScheme.primaryContainer),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    BrowserIcon(browser,
                                        size = 22.dp,
                                        tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                    )
                                }
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "已配对 · ${browser.title}  ⌄",
                                        fontSize = 12.sp,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    Text(
                                        text = browserAlias.ifBlank { carLabel },
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            Spacer(Modifier.width(8.dp))

                            val uiStatus = CastStartRequestPolicy.resolvePhoneSignalingUi(serviceState, wifi)
                            val badgeBg = when (uiStatus.carBadgeTone) {
                                PhoneStatusTone.ONLINE -> semantic.onlineBg
                                PhoneStatusTone.NEUTRAL -> semantic.offlineBg
                                PhoneStatusTone.WARN -> semantic.warnContainer
                                PhoneStatusTone.ERROR -> MaterialTheme.colorScheme.errorContainer
                            }
                            val badgeDot = when (uiStatus.carBadgeTone) {
                                PhoneStatusTone.ONLINE -> semantic.onlineDot
                                PhoneStatusTone.NEUTRAL -> semantic.offlineDot
                                PhoneStatusTone.WARN -> semantic.onWarnContainer
                                PhoneStatusTone.ERROR -> semantic.dangerText
                            }
                            val badgeTextColor = when (uiStatus.carBadgeTone) {
                                PhoneStatusTone.ONLINE -> semantic.onlineText
                                PhoneStatusTone.NEUTRAL -> semantic.offlineText
                                PhoneStatusTone.WARN -> semantic.onWarnContainer
                                PhoneStatusTone.ERROR -> MaterialTheme.colorScheme.onErrorContainer
                            }
                            Row(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(badgeBg)
                                    .clickable(onClick = onRefreshState)
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(badgeDot),
                                )
                                Text(
                                    text = uiStatus.carBadgeText,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = badgeTextColor,
                                )
                            }
                        }

                        // Wi-Fi Hotspot Status Strip
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(onClick = onOpenWifiSettings),
                            shape = RoundedCornerShape(16.dp),
                            color = MaterialTheme.colorScheme.surface,
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 11.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Row(
                                    modifier = Modifier.weight(1f),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    PhoneIconWifi(
                                        size = 18.dp,
                                        tint = if (wifi.wifiConnected) {
                                            MaterialTheme.colorScheme.onSurface
                                        } else {
                                            semantic.dangerText
                                        },
                                    )
                                    val wifiLabel = buildAnnotatedString {
                                        if (wifi.wifiConnected) {
                                            append("热点网络：")
                                            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                                                append(
                                                    when (wifi.wifiBand) {
                                                        "5g" -> "5 GHz 热点直连"
                                                        "6g" -> "6 GHz 热点直连"
                                                        "2.4g" -> "2.4 GHz (建议 5G)"
                                                        else -> "Wi-Fi 已连接"
                                                    },
                                                )
                                            }
                                        } else {
                                            append("热点网络：未连接车机热点")
                                        }
                                    }
                                    Text(
                                        text = wifiLabel,
                                        fontSize = 12.sp,
                                        color = MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }

                                val signalText = when {
                                    !wifi.wifiConnected -> "去连接 ›"
                                    wifi.wifiRssiDbm == null -> "已就绪"
                                    wifi.wifiRssiDbm >= -65 -> "信号极佳"
                                    wifi.wifiRssiDbm >= -78 -> "信号良好"
                                    else -> "信号较弱"
                                }
                                Text(
                                    text = signalText,
                                    fontSize = 12.sp,
                                    color = if (wifi.wifiConnected) {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    } else {
                                        MaterialTheme.colorScheme.primary
                                    },
                                )
                            }
                        }

                        // Phone Signaling Channel Strip
                        val signalingUi = CastStartRequestPolicy.resolvePhoneSignalingUi(serviceState, wifi)
                        val sigDotColor = when (signalingUi.signalingTone) {
                            PhoneStatusTone.ONLINE -> semantic.onlineDot
                            PhoneStatusTone.NEUTRAL -> semantic.offlineDot
                            PhoneStatusTone.WARN -> semantic.onWarnContainer
                            PhoneStatusTone.ERROR -> semantic.dangerText
                        }
                        val sigActionColor = when (signalingUi.signalingTone) {
                            PhoneStatusTone.ONLINE -> MaterialTheme.colorScheme.onSurfaceVariant
                            PhoneStatusTone.NEUTRAL -> MaterialTheme.colorScheme.primary
                            PhoneStatusTone.WARN -> semantic.onWarnContainer
                            PhoneStatusTone.ERROR -> semantic.dangerText
                        }
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Surface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(onClick = onRefreshState),
                                shape = RoundedCornerShape(16.dp),
                                color = MaterialTheme.colorScheme.surface,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 11.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        modifier = Modifier.weight(1f),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(8.dp)
                                                .clip(CircleShape)
                                                .background(sigDotColor),
                                        )
                                        val sigLabel = buildAnnotatedString {
                                            append("信令通道：")
                                            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                                                append(signalingUi.signalingStripText)
                                            }
                                        }
                                        Text(
                                            text = sigLabel,
                                            fontSize = 12.sp,
                                            color = MaterialTheme.colorScheme.onSurface,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = signalingUi.signalingActionText,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = sigActionColor,
                                    )
                                }
                            }

                            signalingUi.vpnSignalingHint?.let { vpnHint ->
                                Text(
                                    text = vpnHint,
                                    fontSize = 11.sp,
                                    lineHeight = 16.sp,
                                    color = semantic.dangerText,
                                    modifier = Modifier.padding(horizontal = 4.dp),
                                )
                            }
                        }

                        if (serviceState.carBluetoothKeepAliveActive) {
                            Surface(
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(16.dp),
                                color = MaterialTheme.colorScheme.surface,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        modifier = Modifier.weight(1f),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(8.dp)
                                                .clip(CircleShape)
                                                .background(semantic.onlineDot),
                                        )
                                        val btName = serviceState.carBluetoothDeviceName.ifBlank { "车载蓝牙" }
                                        Text(
                                            text = "车载蓝牙：已连接（$btName）",
                                            fontSize = 12.sp,
                                            color = MaterialTheme.colorScheme.onSurface,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = "始终在线",
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = semantic.onlineText,
                                    )
                                }
                            }
                        }

                        val controlsReady = CastStartRequestPolicy.showCastControls(serviceState)
                        if (!controlsReady && (serviceState.casting ||
                                CastStartRequestPolicy.shouldShowPendingCastRequest(serviceState))) {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                androidx.compose.material3.CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                                Text("正在连接…", Modifier.weight(1f))
                                TextButton(onClick = onStopCast) { Text("取消") }
                            }
                        } else if (controlsReady) {
                            val metrics = serviceState.liveMetrics
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    BentoMetricCard(
                                        label = "热点直连延迟",
                                        value = metrics.rttMs?.let { "$it ms" } ?: "--",
                                        modifier = Modifier.weight(1f),
                                    )
                                    BentoMetricCard(
                                        label = "实时编码帧率",
                                        value = if (metrics.encodeFps > 0.1) {
                                            String.format(Locale.US, "%.0f fps", metrics.encodeFps)
                                        } else {
                                            "--"
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    BentoMetricCard(
                                        label = "传输码率",
                                        value = if (metrics.bitrateMbps > 0.01) {
                                            String.format(Locale.US, "%.1f Mbps", metrics.bitrateMbps)
                                        } else {
                                            "--"
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                    val thermalOk = serviceState.thermalStatus <= 1
                                    val thermalLabel = when (serviceState.thermalStatus) {
                                        0, 1 -> "正常"
                                        2 -> "偏暖"
                                        else -> "过热"
                                    }
                                    BentoMetricCard(
                                        label = "温控与虚拟屏",
                                        value = "$thermalLabel · ${metrics.activeSlots}/3 屏",
                                        valueColor = if (thermalOk) {
                                            semantic.successText
                                        } else {
                                            semantic.dangerText
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }

                            if (!serviceState.lastError.isNullOrBlank()) {
                                Text(
                                    text = serviceState.lastError,
                                    fontSize = 12.sp,
                                    color = semantic.dangerText,
                                )
                            }

                            if (serviceState.castPaused) {
                                Text(
                                    text = "投屏已暂停 · 虚拟屏编码休眠中（可在通知栏恢复）",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            } else {
                                Text(
                                    text = "投屏出图后可在车机控制中心切换手机息屏",
                                    fontSize = 12.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }

                            // Segmented Pill Audio Route Switch
                            Surface(
                                modifier = Modifier.fillMaxWidth(),
                                shape = CircleShape,
                                color = MaterialTheme.colorScheme.surface,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(4.dp),
                                ) {
                                    SegmentedAudioPillOption(
                                        label = "车机网页出声",
                                        selected = serviceState.audioToCar,
                                        onClick = { onSetAudioRoute(true) },
                                        modifier = Modifier.weight(1f),
                                    )
                                    SegmentedAudioPillOption(
                                        label = "手机 / 蓝牙",
                                        selected = !serviceState.audioToCar,
                                        onClick = { onSetAudioRoute(false) },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }

                            Button(
                                onClick = onStopCast,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(50.dp),
                                shape = CircleShape,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = semantic.dangerAction,
                                    contentColor = semantic.dangerActionText,
                                ),
                            ) {
                                Text(
                                    text = "停止投屏",
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        } else {
                            if (statusTip.isNotBlank()) {
                                Text(
                                    text = statusTip,
                                    fontSize = 12.sp,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                            if (!serviceState.lastError.isNullOrBlank()) {
                                Text(
                                    text = serviceState.lastError,
                                    fontSize = 12.sp,
                                    color = semantic.dangerText,
                                )
                            } else if (serviceState.pendingRemoteCast) {
                                Text(
                                    text = "车机端已预约远程唤醒投屏，正在建立连接…",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }

                            val canStartCast = CastStartRequestPolicy.canStartCast(
                                state = serviceState,
                                isActivatedReady = isActivatedReady,
                                wifiConnected = wifi.wifiConnected,
                            )
                            val startLabel = CastStartRequestPolicy.resolveStartButtonLabel(
                                state = serviceState,
                                isActivatedReady = isActivatedReady,
                                wifiConnected = wifi.wifiConnected,
                            )

                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Button(
                                    onClick = onStartCast,
                                    enabled = canStartCast,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(50.dp),
                                    shape = CircleShape,
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = MaterialTheme.colorScheme.primary,
                                        contentColor = MaterialTheme.colorScheme.onPrimary,
                                        disabledContainerColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.45f),
                                        disabledContentColor = MaterialTheme.colorScheme.onPrimary.copy(alpha = 0.7f),
                                    ),
                                ) {
                                    Text(
                                        text = startLabel,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Surface(
                                        modifier = Modifier
                                            .weight(1f)
                                            .clip(CircleShape)
                                            .clickable(onClick = onBrowsers),
                                        shape = CircleShape,
                                        color = MaterialTheme.colorScheme.surface,
                                    ) {
                                        Box(
                                            modifier = Modifier.padding(vertical = 10.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text(
                                                text = "切换浏览器",
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.Medium,
                                                color = MaterialTheme.colorScheme.onSurface,
                                                maxLines = 1,
                                            )
                                        }
                                    }

                                    Surface(
                                        modifier = Modifier
                                            .weight(1f)
                                            .clip(CircleShape)
                                            .clickable(onClick = onRequestUnpair),
                                        shape = CircleShape,
                                        color = MaterialTheme.colorScheme.surface,
                                    ) {
                                        Box(
                                            modifier = Modifier.padding(vertical = 10.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text(
                                                text = "取消配对",
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.Medium,
                                                color = semantic.dangerText,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SegmentedAudioPillOption(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .clip(CircleShape)
            .background(
                if (selected) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent,
            )
            .clickable(onClick = onClick)
            .padding(vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = if (selected) {
                MaterialTheme.colorScheme.onSecondaryContainer
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            },
        )
    }
}

@Composable
private fun ActivationStatusStrip(
    activation: ActivationSnapshot?,
    notificationAccessGranted: Boolean,
    wirelessBusy: Boolean,
    wirelessTip: String,
    onOneTapActivate: () -> Unit,
    onOpenActivationGuide: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
) {
    val semantic = LocalCastmanPhoneColors.current
    when {
        activation == null -> {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainer,
            ) {
                Text(
                    text = "正在检测虚拟屏与系统权限…",
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        activation.activeStatus == 3 && !activation.daemonNeedsRestart -> {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .clickable(onClick = onOpenActivationGuide),
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.tertiaryContainer,
                    contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            modifier = Modifier.weight(1f),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            PhoneIconCheck(
                                size = 15.dp,
                                tint = MaterialTheme.colorScheme.onTertiaryContainer,
                            )
                            val modeLabel = if (activation.method == ActivationMethod.WIRELESS_ADB) {
                                "无线调试"
                            } else {
                                "ADB 5555"
                            }
                            val notifLabel = if (notificationAccessGranted) {
                                "通知同步就绪"
                            } else {
                                "多虚拟屏就绪"
                            }
                            Text(
                                text = "已激活（$modeLabel · $notifLabel）",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = "管理 ›",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onTertiaryContainer.copy(alpha = 0.75f),
                        )
                    }
                }

                if (!notificationAccessGranted) {
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .clickable(onClick = onOpenNotificationAccess),
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.surfaceContainer,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 10.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "开启「通知使用权」，车机可实时同步微信/消息提醒",
                                fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.weight(1f),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                text = "去授权 ›",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                }

                if (activation.miuiInputAllowed == false) {
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .clickable(onClick = onOpenActivationGuide),
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.errorContainer,
                        contentColor = MaterialTheme.colorScheme.onErrorContainer,
                    ) {
                        Text(
                            text = "小米/澎湃设备提示：请在开发者选项同时打开「USB 调试（安全设置）」否则无法触控反控",
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }
                }
            }
        }

        activation.wirelessPaired || activation.daemonNeedsRestart -> {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                color = semantic.warnContainer,
                contentColor = semantic.onWarnContainer,
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(RoundedCornerShape(16.dp))
                                .background(semantic.iconBadgeScrim),
                            contentAlignment = Alignment.Center,
                        ) {
                            PhoneIconRefresh(
                                size = 18.dp,
                                tint = semantic.onWarnContainer,
                            )
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = if (activation.daemonNeedsRestart) {
                                    "后台服务需更新恢复"
                                } else {
                                    "手机重启后需恢复激活"
                                },
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = wirelessTip.ifBlank {
                                    "无需重新配对，开启「无线调试」后点击下方按钮 3 秒恢复权限。"
                                },
                                fontSize = 12.sp,
                                lineHeight = 18.sp,
                                color = semantic.onWarnContainer.copy(alpha = 0.9f),
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Button(
                            enabled = !wirelessBusy,
                            onClick = onOneTapActivate,
                            modifier = Modifier.weight(1f),
                            shape = CircleShape,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.primary,
                                contentColor = MaterialTheme.colorScheme.onPrimary,
                            ),
                        ) {
                            Text(
                                text = if (wirelessBusy) "正在恢复无线服务…" else "一键重新激活",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }

                        Surface(
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable(onClick = onOpenActivationGuide),
                            shape = CircleShape,
                            color = semantic.iconBadgeScrim,
                        ) {
                            Box(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "恢复指引",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = semantic.onWarnContainer,
                                )
                            }
                        }
                    }
                }
            }
        }

        else -> {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                color = MaterialTheme.colorScheme.errorContainer,
                contentColor = MaterialTheme.colorScheme.onErrorContainer,
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(RoundedCornerShape(16.dp))
                                .background(semantic.iconBadgeScrim),
                            contentAlignment = Alignment.Center,
                        ) {
                            PhoneIconBolt(
                                size = 18.dp,
                                tint = MaterialTheme.colorScheme.onErrorContainer,
                            )
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "手机尚未激活虚拟屏权限",
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = wirelessTip.ifBlank {
                                    "激活后即可开启独立虚拟屏、触控反控与手机通知同步，全程免电脑。"
                                },
                                fontSize = 12.sp,
                                lineHeight = 18.sp,
                                color = MaterialTheme.colorScheme.onErrorContainer.copy(alpha = 0.9f),
                            )
                        }
                    }

                    Button(
                        enabled = !wirelessBusy,
                        onClick = onOpenActivationGuide,
                        modifier = Modifier.fillMaxWidth(),
                        shape = CircleShape,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.primary,
                            contentColor = MaterialTheme.colorScheme.onPrimary,
                        ),
                    ) {
                        Text(
                            text = "立即自动激活（图文向导）",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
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
    valueColor: Color = MaterialTheme.colorScheme.onSurface,
) {
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text(
                text = label,
                fontSize = 12.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = value,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                color = valueColor,
            )
        }
    }
}

private object NoopSignalingListener : SignalingListener {
    override fun onSignalingConnected(roomId: String) {}
    override fun onSignalingDisconnected(reason: String) {}
    override fun onPeerOnline(role: String, name: String, probeCapable: Boolean) {}
    override fun onPeerOffline(role: String, name: String) {}
    override fun onSignalMessage(signalType: String, msg: JSONObject) {}
    override fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?) {}
}
