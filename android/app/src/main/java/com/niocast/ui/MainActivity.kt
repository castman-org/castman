package com.niocast.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.niocast.BuildConfig
import com.niocast.privilege.ActivationMethod
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.privilege.WirelessAdbPairingClient
import com.niocast.service.CastForegroundService
import com.niocast.service.WirelessPairingService
import com.niocast.signaling.EdgeSignalingClient
import com.niocast.signaling.SignalingListener
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    CastHomeScreen()
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CastHomeScreen() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("cast_prefs", Context.MODE_PRIVATE) }
    val privilege = remember { PrivilegeManager(context) }
    val scope = rememberCoroutineScope()

    val serviceState by CastForegroundService.state.collectAsState()
    val pairingState by WirelessPairingService.state.collectAsState()

    var serverUrl by remember {
        mutableStateOf(
            prefs.getString("server_url", null)?.takeIf { it.isNotBlank() }
                ?: BuildConfig.DEFAULT_SERVER_URL,
        )
    }
    var passcode by remember { mutableStateOf(prefs.getString("passcode", "") ?: "") }
    var pairCodeOrRoom by remember { mutableStateOf(prefs.getString("last_room", "") ?: "") }
    var activation by remember { mutableStateOf<ActivationSnapshot?>(null) }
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

    LaunchedEffect(Unit) { refreshActivation() }
    LaunchedEffect(pairingState.succeeded) {
        if (pairingState.succeeded) {
            refreshActivation()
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
        val intent = Intent(context, CastForegroundService::class.java).apply {
            action = CastForegroundService.ACTION_CONNECT
            putExtra(CastForegroundService.EXTRA_SERVER_URL, url)
            putExtra(CastForegroundService.EXTRA_ROOM_ID, roomId)
            putExtra(CastForegroundService.EXTRA_PASSCODE, pass)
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
                        statusTip = "扫码配对成功，已连接公网房间 $approvedRoom"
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
            "公网车机投屏（Cloudflare Workers + TURN 穿透）",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        // Activation Card
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("1. 虚拟屏与反控权限状态", style = MaterialTheme.typography.titleMedium)
                val act = activation ?: serviceState.activation
                val desc = when {
                    act == null -> "正在检测权限…"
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

                if (act?.xiaomiSecurityAdbInputEnabled == false) {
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
                                data = android.net.Uri.parse("package:${context.packageName}")
                            }
                            context.startActivity(intent)
                        }.onFailure {
                            runCatching {
                                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                    data = android.net.Uri.parse("package:${context.packageName}")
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

        // Public Server & Pairing Card
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("2. 连接车机 / 电脑网页", style = MaterialTheme.typography.titleMedium)
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Cloudflare Worker 服务地址") },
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
                            setPrompt("扫描车机/电脑网页上的投屏二维码")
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
                Text("3. 公网连接状态", style = MaterialTheme.typography.titleMedium)
                Text("信令：${serviceState.signalingStatus}")
                val pathSuffix = when (serviceState.transportPath) {
                    "host" -> "（LAN 直连）"
                    "srflx", "prflx" -> "（公网 P2P）"
                    "relay" -> "（TURN 中继）"
                    else -> ""
                }
                Text("WebRTC：${serviceState.webrtcState}$pathSuffix")
                Text("TURN 中继：${serviceState.turnProvider}")
                if (!serviceState.lastError.isNullOrBlank()) {
                    Text("错误：${serviceState.lastError}", color = MaterialTheme.colorScheme.error)
                }
                if (statusTip.isNotBlank()) {
                    Text(statusTip, color = MaterialTheme.colorScheme.primary)
                }
                Spacer(Modifier.height(4.dp))
                if (serviceState.running) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(onClick = {
                            val toggleIntent = Intent(context, CastForegroundService::class.java).apply {
                                action = CastForegroundService.ACTION_TOGGLE_AUDIO_ROUTE
                            }
                            context.startService(toggleIntent)
                        }) {
                            Text(
                                if (serviceState.audioToWeb) "声音：车机网页（切手机）"
                                else "声音：手机/蓝牙（切网页）",
                            )
                        }
                        OutlinedButton(onClick = {
                            val stopIntent = Intent(context, CastForegroundService::class.java).apply {
                                action = CastForegroundService.ACTION_STOP
                            }
                            context.startService(stopIntent)
                        }) {
                            Text("停止投屏")
                        }
                    }
                }
            }
        }
    }
}

private object NoopSignalingListener : SignalingListener {
    override fun onSignalingConnected(roomId: String) {}
    override fun onSignalingDisconnected(reason: String) {}
    override fun onPeerJoined(role: String, name: String) {}
    override fun onPeerLeft(role: String, name: String) {}
    override fun onSignalMessage(signalType: String, msg: JSONObject) {}
    override fun onCommandMessage(cmdType: String, payload: JSONObject?) {}
}
