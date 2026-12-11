package com.niocast.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import com.niocast.BuildConfig
import com.niocast.network.DiagnosticLogStore
import com.niocast.network.HotspotWifiSnapshot
import com.niocast.privilege.ActivationMethod
import com.niocast.privilege.ActivationSnapshot
import com.niocast.privilege.PrivilegeManager
import com.niocast.privilege.WirelessAdbPairingClient
import com.niocast.service.CastServiceState
import com.niocast.service.NioCastSessionService
import com.niocast.service.WirelessPairingService
import com.niocast.update.AppReleaseInfo
import com.niocast.update.AppUpdatePolicy
import com.niocast.update.UpdateState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ActivationGuideScreen(
    activation: ActivationSnapshot?,
    wifi: HotspotWifiSnapshot,
    notificationAccessGranted: Boolean,
    wirelessBusy: Boolean,
    wirelessTip: String,
    pairingState: com.niocast.service.WirelessPairingUiState,
    privilege: PrivilegeManager,
    onSetWirelessBusy: (Boolean) -> Unit,
    onSetWirelessTip: (String) -> Unit,
    onRefreshAll: () -> Unit,
    onLaunchWirelessPairing: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var showManualWireless by remember { mutableStateOf(false) }
    var manualPairPort by remember { mutableStateOf("") }
    var manualPairCode by remember { mutableStateOf("") }
    var manualConnectPort by remember { mutableStateOf("") }

    val notifPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { _ ->
        onLaunchWirelessPairing()
    }

    val devEnabled = remember(activation) {
        Settings.Global.getInt(
            context.contentResolver,
            Settings.Global.DEVELOPMENT_SETTINGS_ENABLED,
            0,
        ) == 1
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
            colors = CardDefaults.cardColors(
                containerColor = when {
                    activation?.activeStatus == 3 && !activation.daemonNeedsRestart ->
                        MaterialTheme.colorScheme.secondaryContainer
                    else -> MaterialTheme.colorScheme.surfaceVariant
                },
            ),
        ) {
            Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("虚拟屏与系统权限向导", style = MaterialTheme.typography.titleLarge)
                val statusDesc = when {
                    activation == null -> "正在检测系统环境…"
                    activation.activeStatus == 3 && activation.daemonNeedsRestart ->
                        "后台显示服务版本过旧，点击下方「一键无线激活」即可无缝升级重启。"
                    activation.activeStatus == 3 && activation.method == ActivationMethod.WIRELESS_ADB ->
                        "已激活（内置无线调试），支持独立多虚拟屏、触控注入与系统通知同步。"
                    activation.activeStatus == 3 && activation.method == ActivationMethod.ADB_TCPIP ->
                        "已激活（本地 ADB 5555），支持独立多虚拟屏与熄屏投屏。"
                    activation.wirelessPaired ->
                        "本机已完成无线配对。手机重启后只需在开发者选项打开「无线调试」，再点「一键无线激活」。"
                    else ->
                        "首次使用需通过手机内置无线调试完成一次本地配对（免电脑、免 root）。"
                }
                Text(statusDesc, style = MaterialTheme.typography.bodyMedium)

                val liveMsg = pairingState.message.ifBlank { wirelessTip }
                if (liveMsg.isNotBlank()) {
                    Text(
                        liveMsg,
                        color = MaterialTheme.colorScheme.primary,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }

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
                                onLaunchWirelessPairing()
                            }
                        },
                    ) {
                        Text("无线调试配对")
                    }
                    FilledTonalButton(
                        enabled = !wirelessBusy && !pairingState.busy,
                        onClick = {
                            onSetWirelessBusy(true)
                            onSetWirelessTip("正在自动搜索本机无线调试端口并激活…")
                            scope.launch {
                                val (ok, msg) = withContext(Dispatchers.IO) {
                                    privilege.activateViaWirelessAdb()
                                }
                                onSetWirelessBusy(false)
                                onSetWirelessTip(if (ok) "✓ $msg" else msg)
                                onRefreshAll()
                            }
                        },
                    ) {
                        Text(if (wirelessBusy) "激活中…" else "一键无线激活")
                    }
                    OutlinedButton(onClick = onRefreshAll) {
                        Text("刷新状态")
                    }
                }
            }
        }

        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("环境检查清单", style = MaterialTheme.typography.titleMedium)
                ChecklistRow("系统版本", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})", Build.VERSION.SDK_INT >= 30)
                ChecklistRow("开发者选项", if (devEnabled) "已开启" else "未开启（点击下方跳转开启）", devEnabled)
                ChecklistRow("Wi-Fi 连接", if (wifi.wifiConnected) "已连接 (${wifi.wifiBand})" else "无线调试需保持 Wi-Fi 连接", wifi.wifiConnected)
                ChecklistRow(
                    "系统通知转发权限",
                    if (notificationAccessGranted) "已授权（可同步微信/日程提醒至车机）" else "激活后自动尝试授权，也可手动点击授权",
                    notificationAccessGranted,
                )
                if (activation?.miuiInputAllowed == false) {
                    ChecklistRow(
                        "小米/澎湃安全触控",
                        "请在开发者选项中同时打开「USB 调试（安全设置）」",
                        false,
                    )
                }

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(onClick = {
                        runCatching {
                            context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
                        }
                    }) {
                        Text("打开开发者选项")
                    }
                    OutlinedButton(onClick = {
                        runCatching {
                            context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                        }
                    }) {
                        Text("通知使用权设置")
                    }
                    OutlinedButton(onClick = {
                        runCatching {
                            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                                data = Uri.parse("package:${context.packageName}")
                            }
                            context.startActivity(intent)
                        }.onFailure {
                            runCatching {
                                context.startActivity(
                                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                        data = Uri.parse("package:${context.packageName}")
                                    },
                                )
                            }
                        }
                    }) {
                        Text("省电策略「无限制」")
                    }
                }
            }
        }

        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TextButton(onClick = { showManualWireless = !showManualWireless }) {
                    Text(if (showManualWireless) "收起手动端口/配对码兜底 ▲" else "通知栏被折叠？展开手动输入端口/配对码 ▼")
                }
                if (showManualWireless) {
                    HorizontalDivider()
                    Text(
                        "可用分屏或小窗同时打开「开发者选项 → 无线调试」查看配对码与端口；Android 8–10 可通过电脑执行 adb tcpip 5555 激活。",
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
                                onSetWirelessTip("请填写正确的配对端口和 6 位数字配对码")
                                return@Button
                            }
                            onSetWirelessBusy(true)
                            onSetWirelessTip("正在配对端口 $port…")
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
                                            if (ok) "✓ 配对并激活成功：$msg" else "配对成功，请点击「一键无线激活」：$msg"
                                        }
                                    }
                                }
                                onSetWirelessBusy(false)
                                onSetWirelessTip(resultMsg)
                                onRefreshAll()
                            }
                        },
                    ) {
                        Text("手动配对并激活")
                    }

                    OutlinedTextField(
                        value = manualConnectPort,
                        onValueChange = { manualConnectPort = it.filter(Char::isDigit) },
                        label = { Text("无线调试连接端口（IP:端口的后半段）") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedButton(
                        enabled = !wirelessBusy,
                        onClick = {
                            val port = manualConnectPort.toIntOrNull() ?: 0
                            if (port <= 0) {
                                onSetWirelessTip("请填写无线调试界面显示的端口号")
                                return@OutlinedButton
                            }
                            onSetWirelessBusy(true)
                            onSetWirelessTip("正在连接端口 $port 并激活…")
                            scope.launch {
                                val (ok, msg) = withContext(Dispatchers.IO) {
                                    privilege.activateViaWirelessAdb(port)
                                }
                                onSetWirelessBusy(false)
                                onSetWirelessTip(if (ok) "✓ $msg" else msg)
                                onRefreshAll()
                            }
                        },
                    ) {
                        Text("用指定端口激活")
                    }
                }
            }
        }
    }
}

@Composable
private fun ChecklistRow(title: String, detail: String, ok: Boolean) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.labelLarge)
            Text(
                detail,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            if (ok) "已就绪" else "待处理",
            style = MaterialTheme.typography.labelMedium,
            color = if (ok) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
        )
    }
}

@Composable
internal fun DiagnosticsScreen(
    serverUrl: String,
    serviceState: CastServiceState,
    wifi: HotspotWifiSnapshot,
    onRefreshWifi: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        HotspotWifiStatusCard(
            wifi = wifi,
            onOpenWifiSettings = {
                runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
            },
            onRefreshWifi = onRefreshWifi,
        )

        DiagnosticLogCard(
            serverUrl = serverUrl,
            roomId = serviceState.roomId,
            signalingStatus = serviceState.signalingStatus,
            webrtcState = serviceState.webrtcState,
            transportPath = serviceState.transportPath,
            wifi = wifi,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SettingsAndUpdatesScreen(
    serverUrl: String,
    passcode: String,
    paired: Boolean,
    isCasting: Boolean,
    updateState: UpdateState,
    autoCheckEnabled: Boolean,
    onSaveServerConfig: (String, String) -> Unit,
    onToggleAutoCheck: (Boolean) -> Unit,
    onCheckNow: () -> Unit,
    onStartDownload: (AppReleaseInfo) -> Unit,
    onCancelDownload: () -> Unit,
    onOpenDetails: () -> Unit,
    onInstallNow: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var draftUrl by remember(serverUrl) { mutableStateOf(serverUrl) }
    var draftPass by remember(passcode) { mutableStateOf(passcode) }
    var savedTip by remember { mutableStateOf("") }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("信令服务与访问口令", style = MaterialTheme.typography.titleMedium)
                OutlinedTextField(
                    value = draftUrl,
                    onValueChange = { draftUrl = it },
                    label = { Text("Cloudflare 信令服务地址") },
                    placeholder = {
                        if (BuildConfig.DEFAULT_SERVER_URL.isNotBlank()) {
                            Text(BuildConfig.DEFAULT_SERVER_URL)
                        }
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = draftPass,
                    onValueChange = { draftPass = it },
                    label = { Text("访问口令（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(onClick = {
                        onSaveServerConfig(draftUrl, draftPass)
                        savedTip = if (paired) "已保存设置并同步刷新连接" else "已保存服务配置"
                    }) {
                        Text("保存配置")
                    }
                    if (BuildConfig.DEFAULT_SERVER_URL.isNotBlank() &&
                        draftUrl.trim().trimEnd('/') != BuildConfig.DEFAULT_SERVER_URL
                    ) {
                        OutlinedButton(onClick = {
                            draftUrl = BuildConfig.DEFAULT_SERVER_URL
                            onSaveServerConfig(BuildConfig.DEFAULT_SERVER_URL, draftPass)
                            savedTip = "已恢复默认域名"
                        }) {
                            Text("恢复默认域名")
                        }
                    }
                }
                if (savedTip.isNotBlank()) {
                    Text(
                        savedTip,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }

        AppUpdateCard(
            updateState = updateState,
            autoCheckEnabled = autoCheckEnabled,
            isCasting = isCasting,
            onToggleAutoCheck = onToggleAutoCheck,
            onCheckNow = onCheckNow,
            onStartDownload = onStartDownload,
            onCancelDownload = onCancelDownload,
            onOpenDetails = onOpenDetails,
            onInstallNow = onInstallNow,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DiagnosticLogCard(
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

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(20.dp),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                "实时连接诊断与日志上传 (${entries.size} 条)",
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
                        "检测到 VPN 已开启且禁止绕过：请在 VPN（如 Clash）中开启「允许应用绕过 VPN」或将 NIO Cast 加入绕过名单"
                    } else {
                        "检测到 VPN 已开启（已允许绕过物理 Wi-Fi）"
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
                    .heightIn(min = 120.dp, max = 260.dp),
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
                    "✓ 手机诊断日志已上传，日志 ID：$uploadedId",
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
                    Text(if (uploading) "上传中…" else "上传诊断日志")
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
internal fun HotspotWifiStatusCard(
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
        shape = RoundedCornerShape(20.dp),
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
                    "NIO Cast 采用纯车机热点局域网直连（零公网中继）。投屏前请确保手机连接至车机 Wi-Fi 热点。",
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
                    Text("刷新状态")
                }
            }
        }
    }
}

@Composable
internal fun CompactUpdateBanner(
    updateState: UpdateState,
    onOpenSettings: () -> Unit,
    onInstallNow: () -> Unit,
) {
    when (updateState) {
        is UpdateState.UpdateAvailable -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.primaryContainer,
                    contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                ),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            if (updateState.mandatory) "重要更新 v${updateState.release.versionName}"
                            else "发现新版本 v${updateState.release.versionName}",
                            style = MaterialTheme.typography.titleSmall,
                        )
                        Text(
                            "点击查看更新日志并一键下载安装",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    FilledTonalButton(onClick = onOpenSettings) {
                        Text(if (updateState.cachedApkReady) "去安装" else "查看")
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
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                ),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("正在下载 v${updateState.release.versionName}…", style = MaterialTheme.typography.labelLarge)
                    if (fraction != null) {
                        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
        is UpdateState.ReadyToInstall -> {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.primaryContainer,
                ),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "v${updateState.release.versionName} 安装包已就绪",
                        style = MaterialTheme.typography.titleSmall,
                        modifier = Modifier.weight(1f),
                    )
                    Button(onClick = onInstallNow) {
                        Text("立即安装")
                    }
                }
            }
        }
        else -> Unit
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AppUpdateCard(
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
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(20.dp),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("应用版本与自动更新", style = MaterialTheme.typography.titleMedium)
            Text(
                "当前版本：v${BuildConfig.VERSION_NAME} (Build ${BuildConfig.VERSION_CODE})",
                style = MaterialTheme.typography.bodyMedium,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("启动时自动检查更新", style = MaterialTheme.typography.bodyMedium)
                Switch(checked = autoCheckEnabled, onCheckedChange = onToggleAutoCheck)
            }

            when (updateState) {
                UpdateState.Idle -> Text(
                    "通过 Cloudflare 边缘节点自动检测新版本并校验 SHA-256",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                is UpdateState.Checking -> {
                    Text("正在检查最新版本…", style = MaterialTheme.typography.bodySmall)
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                is UpdateState.UpToDate -> Text(
                    if (updateState.serverHasRelease) "✓ 当前已是最新版本（v${updateState.currentVersionName}）"
                    else "服务端暂未发布新版 APK",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                is UpdateState.UpdateAvailable -> {
                    val sizeText = if (updateState.release.size > 0L) {
                        " · ${AppUpdatePolicy.formatBytes(updateState.release.size)}"
                    } else ""
                    Text(
                        "发现新版本：v${updateState.release.versionName} (Build ${updateState.release.versionCode})$sizeText",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    if (updateState.release.releaseNotes.isNotBlank()) {
                        Text(
                            updateState.release.releaseNotes,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (isCasting) {
                        Text(
                            "提示：当前正在投屏，安装更新将暂时中断连接",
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
                        .takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
                    Text(
                        "正在下载 v${updateState.release.versionName}：${AppUpdatePolicy.formatBytes(updateState.downloadedBytes)}$pctText$speedText",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (fraction != null) {
                        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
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
                is UpdateState.ReadyToInstall -> Text(
                    if (updateState.needsPermission) "v${updateState.release.versionName} 已就绪，请先授予「安装未知应用」权限"
                    else "✓ v${updateState.release.versionName} 安装包已通过校验，可随时安装",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                is UpdateState.Error -> Text(
                    updateState.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val busy = updateState is UpdateState.Checking ||
                    updateState is UpdateState.Downloading ||
                    updateState is UpdateState.Verifying

                OutlinedButton(enabled = !busy, onClick = onCheckNow) {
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
internal fun UpdatePromptDialog(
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
