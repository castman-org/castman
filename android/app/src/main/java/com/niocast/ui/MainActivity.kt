package com.niocast.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.niocast.BuildConfig
import com.niocast.network.DiagnosticLogStore
import com.niocast.network.HotspotNetworkGuard
import com.niocast.network.HotspotWifiSnapshot
import com.niocast.privilege.ActivationMethod
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.privilege.WirelessAdbPairingClient
import com.niocast.service.NioCastSessionService
import com.niocast.service.WirelessPairingService
import com.niocast.signaling.EdgeSignalingClient
import com.niocast.signaling.SignalingListener
import com.niocast.update.AppReleaseInfo
import com.niocast.update.AppUpdateManager
import com.niocast.update.AppUpdatePolicy
import com.niocast.update.InstallLaunchResult
import com.niocast.update.UpdateState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    private var taskWatcherBound = false
    private val taskWatcherConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) = Unit
        override fun onServiceDisconnected(name: ComponentName?) = Unit
    }

    override fun onCreate(savedInstanceState: Bundle?) {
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
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    CastHomeScreen()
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

private const val NIOCAST_PREFS_NAME = "niocast_prefs"
private const val LEGACY_PREFS_NAME = "cast_prefs"
private const val KEY_MIGRATED_V2 = "migrated_from_legacy_prefs"

private fun openNioCastPrefs(context: Context): SharedPreferences {
    val prefs = context.getSharedPreferences(NIOCAST_PREFS_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(KEY_MIGRATED_V2, false)) {
        val legacy = context.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
        val editor = prefs.edit()
        for (key in listOf("server_url", "passcode", "last_room")) {
            if (!prefs.contains(key)) {
                val oldVal = legacy.getString(key, null)
                if (!oldVal.isNullOrBlank()) {
                    editor.putString(key, oldVal)
                }
            }
        }
        editor.putBoolean(KEY_MIGRATED_V2, true).apply()
    }
    return prefs
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CastHomeScreen() {
    val context = LocalContext.current
    val prefs = remember { openNioCastPrefs(context) }
    val privilege = remember { PrivilegeManager(context) }
    val networkGuard = remember { HotspotNetworkGuard(context) }
    val updateManager = remember { AppUpdateManager.getInstance(context) }
    val scope = rememberCoroutineScope()

    val serviceState by NioCastSessionService.state.collectAsState()
    val pairingState by WirelessPairingService.state.collectAsState()
    val updateState by updateManager.state.collectAsState()
    val autoCheckEnabled by updateManager.autoCheckEnabled.collectAsState()

    var serverUrl by remember {
        mutableStateOf(
            prefs.getString("server_url", null)?.takeIf { it.isNotBlank() }
                ?: BuildConfig.DEFAULT_SERVER_URL,
        )
    }
    var passcode by remember { mutableStateOf(prefs.getString("passcode", "") ?: "") }
    var pairCodeOrRoom by remember { mutableStateOf(prefs.getString("last_room", "") ?: "") }
    var activation by remember { mutableStateOf<ActivationSnapshot?>(null) }
    var localWifi by remember { mutableStateOf(HotspotWifiSnapshot()) }
    var statusTip by remember { mutableStateOf("") }
    var wirelessTip by remember { mutableStateOf("") }
    var wirelessBusy by remember { mutableStateOf(false) }

    // Manual fallback wireless debugging inputs
    var showManualWireless by remember { mutableStateOf(false) }
    var manualPairPort by remember { mutableStateOf("") }
    var manualPairCode by remember { mutableStateOf("") }
    var manualConnectPort by remember { mutableStateOf("") }

    fun refreshActivation() {
        scope.launch {
            activation = withContext(Dispatchers.IO) { privilege.probeActivation() }
        }
    }

    fun refreshWifi() {
        scope.launch {
            localWifi = withContext(Dispatchers.IO) { networkGuard.refresh() }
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
            InstallLaunchResult.Launched -> {
                statusTip = "已拉起系统安装器，请按提示完成更新"
            }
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
            is InstallLaunchResult.Failed -> {
                statusTip = res.message
            }
        }
    }

    LaunchedEffect(Unit) {
        val probed = withContext(Dispatchers.IO) { privilege.probeActivation() }
        activation = probed
        refreshWifi()
        updateManager.cleanupObsoleteApksAsync()
        updateManager.autoCheckIfNeeded(serverUrl, isCasting = serviceState.running)
        if (probed.daemonNeedsRestart && probed.wirelessPaired && !serviceState.running) {
            wirelessBusy = true
            wirelessTip = "检测到 App 已更新，正在尝试自动重启后台服务…"
            val (ok, _) = withContext(Dispatchers.IO) { privilege.activateViaWirelessAdb() }
            wirelessBusy = false
            wirelessTip = if (ok) {
                "✅ 已自动重启后台服务至最新版本（Build ${BuildConfig.VERSION_CODE}）"
            } else {
                "App 已更新但后台服务仍为旧版本：请打开「无线调试」后点「一键无线激活」以更新后台服务"
            }
            refreshActivation()
        }
    }
    LaunchedEffect(pairingState.succeeded) {
        if (pairingState.succeeded) {
            refreshActivation()
        }
    }
    LaunchedEffect(updateState) {
        val ready = updateState as? UpdateState.ReadyToInstall
        if (ready != null && ready.autoTriggerInstall) {
            updateManager.consumeAutoTriggerInstall()
            triggerInstallOrRequestPermission()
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
        wirelessTip = "已开启后台配对监听，请在开发者选项中打开「无线调试 → 使用配对码配对设备」，收到通知后直接回复 6 位配对码即可"
        runCatching {
            context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
        }
    }

    val notifPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { _ ->
        launchWirelessPairingFlow()
    }

    fun startServiceForRoom(url: String, roomId: String, pass: String) {
        prefs.edit()
            .putString("server_url", url)
            .putString("passcode", pass)
            .putString("last_room", roomId)
            .apply()
        val intent = Intent(context, NioCastSessionService::class.java).apply {
            action = NioCastSessionService.ACTION_CONNECT
            putExtra(NioCastSessionService.EXTRA_SERVER_URL, url)
            putExtra(NioCastSessionService.EXTRA_ROOM_ID, roomId)
            putExtra(NioCastSessionService.EXTRA_PASSCODE, pass)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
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
                serverUrl = scannedServer
                if (scannedCode.isNotBlank()) {
                    val helper = EdgeSignalingClient(NoopSignalingListener)
                    val approvedRoom = withContext(Dispatchers.IO) {
                        helper.approvePairingCode(scannedServer, scannedCode, passcode)
                    } ?: scannedRoom
                    if (approvedRoom.isNotBlank()) {
                        pairCodeOrRoom = approvedRoom
                        startServiceForRoom(scannedServer, approvedRoom, passcode)
                        statusTip = "扫码配对成功，已连接房间 $approvedRoom"
                    }
                } else if (scannedRoom.isNotBlank()) {
                    pairCodeOrRoom = scannedRoom
                    startServiceForRoom(scannedServer, scannedRoom, passcode)
                }
            } catch (t: Throwable) {
                statusTip = "二维码解析失败: ${t.message}"
            }
        }
    }

    val activeWifi = if (serviceState.running) serviceState.wifi else localWifi

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("NIO Cast", style = MaterialTheme.typography.headlineMedium)
        Text(
            "v${BuildConfig.VERSION_NAME} (Build ${BuildConfig.VERSION_CODE}) · 车机热点直连多屏投屏（零中继 / 60fps 低延迟）",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        // Prominent top banner when an update is available, downloading, or ready to install
        UpdateBannerSection(
            updateState = updateState,
            isCasting = serviceState.running,
            onStartDownload = { release -> updateManager.startDownload(serverUrl, release) },
            onCancelDownload = { updateManager.cancelDownload() },
            onOpenDetails = { updateManager.reopenDialog() },
            onInstallNow = { triggerInstallOrRequestPermission() },
        )

        // Hotspot Wi-Fi Pre-flight Status Card
        HotspotWifiStatusCard(
            wifi = activeWifi,
            onOpenWifiSettings = {
                runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
            },
            onRefreshWifi = { refreshWifi() },
        )

        // Activation Card
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("1. 虚拟屏与反控权限状态", style = MaterialTheme.typography.titleMedium)
                val act = activation ?: serviceState.activation
                val desc = when {
                    act == null -> "正在检测权限…"
                    act.activeStatus == 3 && act.daemonNeedsRestart ->
                        "⚠️ 已激活但后台服务仍为旧版本：请打开「无线调试」后点「一键无线激活」重启后台服务"
                    act.activeStatus == 3 && act.method == ActivationMethod.WIRELESS_ADB ->
                        "✅ 已激活（内置无线调试，免电脑 / 支持多虚拟屏与熄屏）"
                    act.activeStatus == 3 && act.method == ActivationMethod.ADB_TCPIP ->
                        "✅ 已激活（本地 ADB 5555，支持多虚拟屏与熄屏）"
                    act.wirelessPaired ->
                        "已配对本机无线调试：请打开「无线调试」后点「一键无线激活」（无需重新配对）"
                    else ->
                        "未激活：点击「无线调试配对」即可纯手机本地完成激活，无需电脑"
                }
                Text(desc, style = MaterialTheme.typography.bodyMedium)

                if (act?.miuiInputAllowed == false) {
                    Text(
                        "提示：检测到小米设备，请在开发者选项中同时打开「USB 调试（安全设置）」否则无法触控反控。",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }

                val liveWirelessMsg = pairingState.message.ifBlank { wirelessTip }
                if (liveWirelessMsg.isNotBlank()) {
                    Text(
                        liveWirelessMsg,
                        color = MaterialTheme.colorScheme.primary,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }

                // Primary Built-in Wireless Debugging Controls
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        enabled = !wirelessBusy && !pairingState.busy,
                        onClick = {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                                ContextCompat.checkSelfPermission(
                                    context,
                                    Manifest.permission.POST_NOTIFICATIONS,
                                ) != PackageManager.PERMISSION_GRANTED
                            ) {
                                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else {
                                launchWirelessPairingFlow()
                            }
                        },
                    ) {
                        Text("无线调试配对")
                    }
                    Button(
                        enabled = !wirelessBusy && !pairingState.busy,
                        onClick = {
                            wirelessBusy = true
                            wirelessTip = "正在自动搜索本机无线调试端口并激活…"
                            scope.launch {
                                val (ok, msg) = withContext(Dispatchers.IO) {
                                    privilege.activateViaWirelessAdb()
                                }
                                wirelessBusy = false
                                wirelessTip = if (ok) "✅ $msg" else msg
                                refreshActivation()
                            }
                        },
                    ) {
                        Text(if (wirelessBusy) "激活中…" else "一键无线激活")
                    }
                    OutlinedButton(onClick = { refreshActivation() }) {
                        Text("刷新状态")
                    }
                }

                TextButton(onClick = { showManualWireless = !showManualWireless }) {
                    Text(if (showManualWireless) "收起手动输入配对码/端口 ▲" else "通知栏被折叠？点此手动输入配对码/端口 ▼")
                }

                if (showManualWireless) {
                    HorizontalDivider()
                    Text(
                        "提示：可用分屏或小窗同时打开「设置 → 开发者选项 → 无线调试」查看端口与配对码",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = manualPairPort,
                            onValueChange = { manualPairPort = it.filter(Char::isDigit) },
                            label = { Text("配对端口") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            modifier = Modifier.weight(1f),
                        )
                        OutlinedTextField(
                            value = manualPairCode,
                            onValueChange = { manualPairCode = it.filter(Char::isDigit).take(6) },
                            label = { Text("6 位配对码") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Button(
                        enabled = !wirelessBusy,
                        onClick = {
                            val port = manualPairPort.toIntOrNull() ?: 0
                            val code = manualPairCode.trim()
                            if (port <= 0 || code.length != 6) {
                                wirelessTip = "请填写正确的配对端口和 6 位数字配对码"
                                return@Button
                            }
                            wirelessBusy = true
                            wirelessTip = "正在配对端口 $port…"
                            scope.launch {
                                val resultMsg = withContext(Dispatchers.IO) {
                                    val pairRes = WirelessAdbPairingClient(privilege.localAdb)
                                        .pair("127.0.0.1", port, code)
                                    when (pairRes) {
                                        is WirelessAdbPairingClient.PairResult.Failure -> pairRes.reason
                                        is WirelessAdbPairingClient.PairResult.Success -> {
                                            privilege.markWirelessPaired(true)
                                            Thread.sleep(450)
                                            val (ok, msg) = privilege.activateViaWirelessAdb(
                                                manualConnectPort.toIntOrNull() ?: 0,
                                            )
                                            if (ok) "✅ 配对并激活成功：$msg" else "配对成功，请点击「一键无线激活」：$msg"
                                        }
                                    }
                                }
                                wirelessBusy = false
                                wirelessTip = resultMsg
                                refreshActivation()
                            }
                        },
                    ) {
                        Text("手动配对并激活")
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = manualConnectPort,
                            onValueChange = { manualConnectPort = it.filter(Char::isDigit) },
                            label = { Text("无线调试连接端口（IP:端口的后半段）") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            modifier = Modifier.weight(1f),
                        )
                    }
                    OutlinedButton(
                        enabled = !wirelessBusy,
                        onClick = {
                            val port = manualConnectPort.toIntOrNull() ?: 0
                            if (port <= 0) {
                                wirelessTip = "请填写无线调试界面显示的端口号"
                                return@OutlinedButton
                            }
                            wirelessBusy = true
                            wirelessTip = "正在连接端口 $port 并激活…"
                            scope.launch {
                                val (ok, msg) = withContext(Dispatchers.IO) {
                                    privilege.activateViaWirelessAdb(port)
                                }
                                wirelessBusy = false
                                wirelessTip = if (ok) "✅ $msg" else msg
                                refreshActivation()
                            }
                        },
                    ) {
                        Text("用指定端口激活")
                    }
                }

                HorizontalDivider()

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(onClick = {
                        runCatching {
                            context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
                        }
                    }) {
                        Text("开发者选项")
                    }
                    OutlinedButton(onClick = {
                        runCatching {
                            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                                data = Uri.parse("package:${context.packageName}")
                            }
                            context.startActivity(intent)
                        }.onFailure {
                            runCatching {
                                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                    data = Uri.parse("package:${context.packageName}")
                                }
                                context.startActivity(fallback)
                            }
                        }
                    }) {
                        Text("省电策略「无限制」")
                    }
                }
            }
        }

        // Signaling & Pairing Card
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("2. 连接车机 / 浏览器配对", style = MaterialTheme.typography.titleMedium)
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Cloudflare 信令服务地址") },
                    placeholder = {
                        if (BuildConfig.DEFAULT_SERVER_URL.isNotBlank()) {
                            Text(BuildConfig.DEFAULT_SERVER_URL)
                        }
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (BuildConfig.DEFAULT_SERVER_URL.isNotBlank() &&
                    serverUrl.trim().trimEnd('/') != BuildConfig.DEFAULT_SERVER_URL
                ) {
                    TextButton(
                        onClick = {
                            serverUrl = BuildConfig.DEFAULT_SERVER_URL
                            prefs.edit().putString("server_url", BuildConfig.DEFAULT_SERVER_URL).apply()
                        },
                    ) {
                        Text("切换回默认域名：${BuildConfig.DEFAULT_SERVER_URL}")
                    }
                }
                OutlinedTextField(
                    value = passcode,
                    onValueChange = { passcode = it },
                    label = { Text("访问口令（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = pairCodeOrRoom,
                    onValueChange = { pairCodeOrRoom = it },
                    label = { Text("6 位配对码 或 固定房间号") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(onClick = {
                        val opts = ScanOptions().apply {
                            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                            setPrompt("扫描车机浏览器上的 NIO Cast 二维码")
                            setBeepEnabled(false)
                        }
                        qrLauncher.launch(opts)
                    }) {
                        Text("扫码连接")
                    }
                    Button(onClick = {
                        val input = pairCodeOrRoom.trim()
                        if (input.length < 4) {
                            statusTip = "请输入 6 位配对码或房间号"
                            return@Button
                        }
                        scope.launch {
                            val resolvedRoom = if (input.length == 6 && input.all { it.isLetterOrDigit() }) {
                                val helper = EdgeSignalingClient(NoopSignalingListener)
                                withContext(Dispatchers.IO) {
                                    helper.approvePairingCode(serverUrl, input, passcode)
                                } ?: input
                            } else {
                                input
                            }
                            startServiceForRoom(serverUrl, resolvedRoom, passcode)
                        }
                    }) {
                        Text("加入房间")
                    }
                }
            }
        }

        // Live Session Status Card
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("3. 热点直连状态", style = MaterialTheme.typography.titleMedium)
                Text("信令：${serviceState.signalingStatus}")
                val pathSuffix = when (serviceState.transportPath) {
                    "lan-udp" -> "（热点 LAN UDP 直连）"
                    "lan-tcp" -> "（热点 LAN TCP 直连）"
                    "lan-prflx" -> "（热点 LAN 直连）"
                    else -> ""
                }
                Text("直连通道：${serviceState.webrtcState}$pathSuffix")
                if (serviceState.thermalStatus >= 2) {
                    Text(
                        "温控状态：设备温度偏高 (level=${serviceState.thermalStatus})，已平稳控流",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                val mismatch = serviceState.networkMismatch
                if (mismatch != null) {
                    Text(
                        "热点诊断 (${mismatch.reason})：${mismatch.detail}",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                } else if (!serviceState.lastError.isNullOrBlank()) {
                    Text("错误：${serviceState.lastError}", color = MaterialTheme.colorScheme.error)
                }
                if (statusTip.isNotBlank()) {
                    Text(statusTip, color = MaterialTheme.colorScheme.primary)
                }
                Spacer(Modifier.height(4.dp))
                if (serviceState.running) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(onClick = {
                            val toggleIntent = Intent(context, NioCastSessionService::class.java).apply {
                                action = NioCastSessionService.ACTION_TOGGLE_AUDIO_ROUTE
                            }
                            context.startService(toggleIntent)
                        }) {
                            Text(
                                if (serviceState.audioToCar) "声音：车机网页（切手机）"
                                else "声音：手机/蓝牙（切车机）",
                            )
                        }
                        OutlinedButton(onClick = {
                            val stopIntent = Intent(context, NioCastSessionService::class.java).apply {
                                action = NioCastSessionService.ACTION_STOP
                            }
                            context.startService(stopIntent)
                        }) {
                            Text("停止投屏")
                        }
                    }
                }
            }
        }

        // 4. Live Connection Diagnostics & Cloudflare Log Upload Card
        DiagnosticLogCard(
            serverUrl = serverUrl,
            roomId = serviceState.roomId.ifBlank { pairCodeOrRoom.trim() },
            signalingStatus = serviceState.signalingStatus,
            webrtcState = serviceState.webrtcState,
            transportPath = serviceState.transportPath,
            wifi = if (serviceState.running) serviceState.wifi else localWifi,
        )

        // App Version & Auto-Update Card
        AppUpdateCard(
            updateState = updateState,
            autoCheckEnabled = autoCheckEnabled,
            isCasting = serviceState.running,
            onToggleAutoCheck = { updateManager.setAutoCheckEnabled(it) },
            onCheckNow = {
                prefs.edit().putString("server_url", serverUrl.trim()).apply()
                updateManager.checkForUpdates(serverUrl, manual = true, isCasting = serviceState.running)
            },
            onStartDownload = { release -> updateManager.startDownload(serverUrl, release) },
            onCancelDownload = { updateManager.cancelDownload() },
            onOpenDetails = { updateManager.reopenDialog() },
            onInstallNow = { triggerInstallOrRequestPermission() },
        )
    }

    val dialogState = updateState as? UpdateState.UpdateAvailable
    if (dialogState != null && dialogState.showDialog) {
        UpdatePromptDialog(
            state = dialogState,
            isCasting = serviceState.running,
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
private fun DiagnosticLogCard(
    serverUrl: String,
    roomId: String,
    signalingStatus: String,
    webrtcState: String,
    transportPath: String,
    wifi: HotspotWifiSnapshot,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val entries by DiagnosticLogStore.entries.collectAsState()
    var uploading by remember { mutableStateOf(false) }
    var uploadedId by remember { mutableStateOf<String?>(null) }
    var uploadError by remember { mutableStateOf<String?>(null) }
    var copyTip by remember { mutableStateOf("") }

    val linksText = remember(wifi) {
        if (wifi.links.isEmpty()) "无"
        else wifi.links.joinToString(", ") { "${it.address.hostAddress}/${it.prefix}" }
    }
    val logScroll = rememberScrollState()
    val recentText = remember(entries) {
        if (entries.isEmpty()) "等待连接与 ICE 诊断事件…"
        else entries.takeLast(80).joinToString("\n") { it.formatShort() }
    }

    LaunchedEffect(entries.size) {
        logScroll.scrollTo(logScroll.maxValue)
    }

    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                "4. 实时连接诊断与日志上传 (${entries.size} 条)",
                style = MaterialTheme.typography.titleMedium,
            )
            Text(
                "接口：${wifi.interfaceName ?: "-"} · IP：${wifi.wifiIp ?: "-"}/${wifi.prefixLength} · 链路：$linksText",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                "状态：信令=$signalingStatus | WebRTC=$webrtcState | 路径=$transportPath",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (wifi.vpnActive) {
                Text(
                    if (wifi.vpnBlocksWifiBind) {
                        "⚠️ 检测到 VPN 已开启且禁止绕过：请在 VPN（如 Clash）中开启「允许应用绕过 VPN」或将 NIO Cast 加入绕过名单"
                    } else {
                        "ℹ️ 检测到 VPN 已开启（已允许绕过物理 Wi-Fi）"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (wifi.vpnBlocksWifiBind) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                )
            }

            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 110.dp, max = 220.dp),
                shape = MaterialTheme.shapes.small,
                color = MaterialTheme.colorScheme.surfaceVariant,
            ) {
                Text(
                    text = recentText,
                    modifier = Modifier
                        .padding(10.dp)
                        .verticalScroll(logScroll),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                )
            }

            if (uploadedId != null) {
                Text(
                    "✅ 手机诊断日志已上传，日志 ID：$uploadedId（请把此 ID 发给开发者）",
                    color = MaterialTheme.colorScheme.primary,
                    style = MaterialTheme.typography.bodyMedium,
                )
            } else if (uploadError != null) {
                Text(
                    "上传失败：$uploadError",
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (copyTip.isNotBlank()) {
                Text(copyTip, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    enabled = !uploading,
                    onClick = {
                        uploading = true
                        uploadedId = null
                        uploadError = null
                        copyTip = ""
                        scope.launch {
                            NioCastSessionService.captureIceStatsForUpload()
                            delay(250)
                            val summary = mapOf(
                                "signalingStatus" to signalingStatus,
                                "webrtcState" to webrtcState,
                                "transportPath" to transportPath,
                                "wifiConnected" to wifi.wifiConnected,
                                "wifiIp" to (wifi.wifiIp ?: "-"),
                                "wifiPrefix" to wifi.prefixLength,
                                "wifiInterface" to (wifi.interfaceName ?: "-"),
                                "wifiBand" to wifi.wifiBand,
                                "wifiFreqMhz" to wifi.wifiFreqMhz,
                                "wifiRssiDbm" to wifi.wifiRssiDbm,
                                "wifiLinkMbps" to wifi.wifiLinkMbps,
                                "wifiHasInternet" to wifi.hasInternet,
                                "vpnActive" to wifi.vpnActive,
                                "vpnBlocksWifiBind" to wifi.vpnBlocksWifiBind,
                                "wifiLinks" to linksText,
                            )
                            val res = withContext(Dispatchers.IO) {
                                DiagnosticLogStore.uploadToCloudflare(
                                    serverUrl = serverUrl,
                                    roomId = roomId,
                                    appVersion = "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                                    summary = summary,
                                )
                            }
                            uploading = false
                            if (res.ok && res.id != null) {
                                uploadedId = res.id
                            } else {
                                uploadError = res.error ?: "未知错误"
                            }
                        }
                    },
                ) {
                    Text(if (uploading) "上传中…" else "上传手机诊断日志")
                }
                if (uploadedId != null) {
                    OutlinedButton(onClick = {
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("NIO Cast Log ID", uploadedId))
                        copyTip = "已复制日志 ID：$uploadedId"
                    }) {
                        Text("复制 ID")
                    }
                }
                OutlinedButton(onClick = {
                    DiagnosticLogStore.clear()
                    uploadedId = null
                    uploadError = null
                    copyTip = ""
                }) {
                    Text("清空日志")
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HotspotWifiStatusCard(
    wifi: HotspotWifiSnapshot,
    onOpenWifiSettings: () -> Unit,
    onRefreshWifi: () -> Unit,
) {
    val containerColor = if (wifi.wifiConnected) {
        MaterialTheme.colorScheme.surfaceVariant
    } else {
        MaterialTheme.colorScheme.errorContainer
    }
    val contentColor = if (wifi.wifiConnected) {
        MaterialTheme.colorScheme.onSurfaceVariant
    } else {
        MaterialTheme.colorScheme.onErrorContainer
    }

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = containerColor,
            contentColor = contentColor,
        ),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                if (wifi.wifiConnected) "车机 Wi-Fi 热点已就绪" else "请先连接车机 Wi-Fi 热点",
                style = MaterialTheme.typography.titleMedium,
            )
            if (wifi.wifiConnected) {
                val bandLabel = when (wifi.wifiBand) {
                    "5g" -> "5 GHz"
                    "6g" -> "6 GHz"
                    "2.4g" -> "2.4 GHz"
                    else -> "未知频段"
                }
                val ipLabel = wifi.wifiIp ?: "正在获取 IP"
                val radioParts = buildList {
                    add("IP: $ipLabel")
                    add("频段: $bandLabel")
                    wifi.wifiRssiDbm?.let { add("${it} dBm") }
                    wifi.wifiLinkMbps?.let { add("${it} Mbps") }
                }.joinToString(" · ")
                Text(radioParts, style = MaterialTheme.typography.bodySmall)
                if (wifi.wifiBand == "2.4g") {
                    Text(
                        "提示：当前连接 2.4 GHz 热点，可能与蓝牙产生共存抖动；建议在车机热点设置切换至 5 GHz。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            } else {
                Text(
                    "NIO Cast 采用纯车机热点局域网直连（零公网中继）。请将手机连接至车机 Wi-Fi 热点，再进行扫码或加入房间。",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!wifi.wifiConnected) {
                    Button(onClick = onOpenWifiSettings) {
                        Text("去连接车机热点")
                    }
                } else {
                    OutlinedButton(onClick = onOpenWifiSettings) {
                        Text("Wi-Fi 设置")
                    }
                }
                OutlinedButton(onClick = onRefreshWifi) {
                    Text("刷新热点状态")
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UpdateBannerSection(
    updateState: UpdateState,
    isCasting: Boolean,
    onStartDownload: (AppReleaseInfo) -> Unit,
    onCancelDownload: () -> Unit,
    onOpenDetails: () -> Unit,
    onInstallNow: () -> Unit,
) {
    when (updateState) {
        is UpdateState.UpdateAvailable -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.primaryContainer,
                    contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val tag = if (updateState.mandatory) "重要更新" else "发现新版本"
                    val sizePart = if (updateState.release.size > 0L) {
                        " · ${AppUpdatePolicy.formatBytes(updateState.release.size)}"
                    } else {
                        ""
                    }
                    Text(
                        "$tag：v${updateState.release.versionName} (Build ${updateState.release.versionCode})$sizePart",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    if (updateState.release.releaseNotes.isNotBlank()) {
                        Text(
                            updateState.release.releaseNotes,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    if (isCasting) {
                        Text(
                            "当前正在投屏，安装更新将暂时中断连接",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Button(onClick = { onStartDownload(updateState.release) }) {
                            Text(if (updateState.cachedApkReady) "立即安装" else "立即更新")
                        }
                        OutlinedButton(onClick = onOpenDetails) {
                            Text("查看详情")
                        }
                    }
                }
            }
        }

        is UpdateState.Downloading -> {
            val fraction = AppUpdatePolicy.computeProgressFraction(
                updateState.downloadedBytes,
                updateState.totalBytes,
            )
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "正在下载新版本 v${updateState.release.versionName}…",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    if (fraction != null) {
                        LinearProgressIndicator(
                            progress = { fraction },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    val pctText = fraction?.let { " (${(it * 100).toInt()}%)" }.orEmpty()
                    val totalText = if (updateState.totalBytes > 0L) {
                        " / ${AppUpdatePolicy.formatBytes(updateState.totalBytes)}"
                    } else {
                        ""
                    }
                    val speedText = AppUpdatePolicy.formatSpeed(updateState.speedBytesPerSec)
                        .takeIf { it.isNotBlank() }
                        ?.let { " · $it" }
                        .orEmpty()
                    Text(
                        "${AppUpdatePolicy.formatBytes(updateState.downloadedBytes)}$totalText$pctText$speedText",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    OutlinedButton(onClick = onCancelDownload) {
                        Text("取消下载")
                    }
                }
            }
        }

        is UpdateState.Verifying -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "正在校验 v${updateState.release.versionName} 安装包 SHA-256 与签名…",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
            }
        }

        is UpdateState.ReadyToInstall -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.primaryContainer,
                    contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        if (updateState.needsPermission) {
                            "v${updateState.release.versionName} 已就绪，需授予「安装未知应用」权限"
                        } else {
                            "✅ v${updateState.release.versionName} 安装包已校验就绪"
                        },
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Button(onClick = onInstallNow) {
                        Text(if (updateState.needsPermission) "去授权并安装" else "立即安装")
                    }
                }
            }
        }

        else -> Unit
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AppUpdateCard(
    updateState: UpdateState,
    autoCheckEnabled: Boolean,
    isCasting: Boolean,
    onToggleAutoCheck: (Boolean) -> Unit,
    onCheckNow: () -> Unit,
    onStartDownload: (AppReleaseInfo) -> Unit,
    onCancelDownload: () -> Unit,
    onOpenDetails: () -> Unit,
    onInstallNow: () -> Unit,
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("4. 应用版本与自动更新", style = MaterialTheme.typography.titleMedium)
            Text(
                "当前版本：v${BuildConfig.VERSION_NAME} (Build ${BuildConfig.VERSION_CODE})",
                style = MaterialTheme.typography.bodyMedium,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    "启动时自动检查更新",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Switch(
                    checked = autoCheckEnabled,
                    onCheckedChange = onToggleAutoCheck,
                )
            }

            when (updateState) {
                UpdateState.Idle -> {
                    Text(
                        "将通过 Cloudflare 边缘节点自动检测新版本并校验 SHA-256",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                is UpdateState.Checking -> {
                    Text("正在检查最新版本…", style = MaterialTheme.typography.bodySmall)
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }

                is UpdateState.UpToDate -> {
                    Text(
                        if (updateState.serverHasRelease) {
                            "✅ 当前已是最新版本（v${updateState.currentVersionName}）"
                        } else {
                            "服务端暂未发布新版 APK（请等待 GitHub Actions 构建发布）"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }

                is UpdateState.UpdateAvailable -> {
                    val sizeText = if (updateState.release.size > 0L) {
                        " · ${AppUpdatePolicy.formatBytes(updateState.release.size)}"
                    } else {
                        ""
                    }
                    Text(
                        "发现新版本：v${updateState.release.versionName} (Build ${updateState.release.versionCode})$sizeText",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    if (updateState.release.releaseNotes.isNotBlank()) {
                        Text(
                            "更新说明：${updateState.release.releaseNotes}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (isCasting) {
                        Text(
                            "提示：当前正在投屏，安装更新将暂时中断投屏连接",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }

                is UpdateState.Downloading -> {
                    val fraction = AppUpdatePolicy.computeProgressFraction(
                        updateState.downloadedBytes,
                        updateState.totalBytes,
                    )
                    val pctText = fraction?.let { " (${(it * 100).toInt()}%)" }.orEmpty()
                    val speedText = AppUpdatePolicy.formatSpeed(updateState.speedBytesPerSec)
                        .takeIf { it.isNotBlank() }
                        ?.let { " · $it" }
                        .orEmpty()
                    Text(
                        "正在下载 v${updateState.release.versionName}：${AppUpdatePolicy.formatBytes(updateState.downloadedBytes)}$pctText$speedText",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (fraction != null) {
                        LinearProgressIndicator(
                            progress = { fraction },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                }

                is UpdateState.Verifying -> {
                    Text(
                        "正在校验 v${updateState.release.versionName} SHA-256 与签名一致性…",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }

                is UpdateState.ReadyToInstall -> {
                    Text(
                        if (updateState.needsPermission) {
                            "v${updateState.release.versionName} 安装包已就绪，请先授予「安装未知应用」权限"
                        } else {
                            "✅ v${updateState.release.versionName} 安装包已通过校验，可随时安装"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }

                is UpdateState.Error -> {
                    Text(
                        updateState.message,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val busy = updateState is UpdateState.Checking ||
                    updateState is UpdateState.Downloading ||
                    updateState is UpdateState.Verifying

                OutlinedButton(
                    enabled = !busy,
                    onClick = onCheckNow,
                ) {
                    Text(if (updateState is UpdateState.Checking) "检查中…" else "检查更新")
                }

                when (updateState) {
                    is UpdateState.UpdateAvailable -> {
                        Button(onClick = { onStartDownload(updateState.release) }) {
                            Text(if (updateState.cachedApkReady) "立即安装" else "下载并更新")
                        }
                        TextButton(onClick = onOpenDetails) {
                            Text("更新说明")
                        }
                    }

                    is UpdateState.Downloading -> {
                        OutlinedButton(onClick = onCancelDownload) {
                            Text("取消下载")
                        }
                    }

                    is UpdateState.ReadyToInstall -> {
                        Button(onClick = onInstallNow) {
                            Text(if (updateState.needsPermission) "去授权并安装" else "立即安装")
                        }
                    }

                    is UpdateState.Error -> {
                        val rel = updateState.release
                        if (updateState.canRetryDownload && rel != null) {
                            Button(onClick = { onStartDownload(rel) }) {
                                Text("重试下载")
                            }
                        }
                    }

                    else -> Unit
                }
            }
        }
    }
}

@Composable
private fun UpdatePromptDialog(
    state: UpdateState.UpdateAvailable,
    isCasting: Boolean,
    onUpdateNow: () -> Unit,
    onSkipVersion: () -> Unit,
    onDismiss: () -> Unit,
) {
    val rel = state.release
    val title = if (state.mandatory) {
        "重要版本更新 v${rel.versionName}"
    } else {
        "发现新版本 v${rel.versionName}"
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(
                modifier = Modifier
                    .heightIn(max = 320.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "当前版本：v${BuildConfig.VERSION_NAME} (Build ${BuildConfig.VERSION_CODE})\n" +
                        "最新版本：v${rel.versionName} (Build ${rel.versionCode})",
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (rel.size > 0L || rel.abi.isNotBlank()) {
                    val sizeStr = if (rel.size > 0L) AppUpdatePolicy.formatBytes(rel.size) else "未知大小"
                    val abiStr = if (rel.abi.isNotBlank()) " · ${rel.abi}" else ""
                    Text(
                        "安装包：$sizeStr$abiStr",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (rel.releaseNotes.isNotBlank()) {
                    HorizontalDivider()
                    Text("更新内容：", style = MaterialTheme.typography.labelLarge)
                    Text(rel.releaseNotes, style = MaterialTheme.typography.bodySmall)
                }
                HorizontalDivider()
                Text(
                    "下载支持断点续传，安装前将自动核验 SHA-256 与应用签名。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (isCasting) {
                    Text(
                        "提示：当前正在投屏，安装更新将暂时中断投屏连接。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            Button(onClick = onUpdateNow) {
                Text(if (state.cachedApkReady) "立即安装" else "立即更新")
            }
        },
        dismissButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (!state.mandatory && rel.versionCode > 0) {
                    TextButton(onClick = onSkipVersion) {
                        Text("跳过此版本")
                    }
                }
                TextButton(onClick = onDismiss) {
                    Text(if (state.mandatory) "暂不" else "稍后")
                }
            }
        },
    )
}

private object NoopSignalingListener : SignalingListener {
    override fun onSignalingConnected(roomId: String) {}
    override fun onSignalingDisconnected(reason: String) {}
    override fun onPeerOnline(role: String, name: String) {}
    override fun onPeerOffline(role: String, name: String) {}
    override fun onSignalMessage(signalType: String, msg: JSONObject) {}
    override fun onCommandMessage(cmdType: String, payload: JSONObject?, negotiationId: String?) {}
}
