package org.castman.ui

import android.Manifest
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import org.castman.service.BluetoothDeviceSnapshot
import org.castman.service.CarBluetoothMonitor
import org.castman.service.CarBluetoothPolicy
import org.castman.signaling.PairingStore
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import org.castman.BuildConfig
import org.castman.network.DiagnosticLogStore
import org.castman.network.HotspotWifiSnapshot
import org.castman.privilege.ActivationSnapshot
import org.castman.privilege.PrivilegeManager
import org.castman.privilege.WirelessAdbPairingClient
import org.castman.service.CastServiceState
import org.castman.service.CastmanSessionService
import org.castman.service.WirelessPairingService
import org.castman.service.WirelessPairingUiState
import org.castman.update.AppReleaseInfo
import org.castman.update.AppUpdatePolicy
import org.castman.update.UpdateState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun CompactUpdateBanner(
    updateState: UpdateState,
    onOpenVersion: () -> Unit,
    onStartDownload: (AppReleaseInfo) -> Unit,
    onInstallNow: () -> Unit,
) {
    when (updateState) {
        is UpdateState.UpdateAvailable -> {
            val rel = updateState.release
            val containerColor = if (updateState.mandatory) {
                MaterialTheme.colorScheme.errorContainer
            } else {
                MaterialTheme.colorScheme.secondaryContainer
            }
            val contentColor = if (updateState.mandatory) {
                MaterialTheme.colorScheme.onErrorContainer
            } else {
                MaterialTheme.colorScheme.onSecondaryContainer
            }
            val ctaContainer = if (updateState.mandatory) {
                MaterialTheme.colorScheme.error
            } else {
                MaterialTheme.colorScheme.primary
            }
            val ctaContent = if (updateState.mandatory) {
                MaterialTheme.colorScheme.onError
            } else {
                MaterialTheme.colorScheme.onPrimary
            }
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .clickable(onClick = onOpenVersion),
                shape = RoundedCornerShape(20.dp),
                color = containerColor,
                contentColor = contentColor,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = if (updateState.mandatory) {
                                "发现重要更新 v${rel.versionName}"
                            } else {
                                "发现新版本 v${rel.versionName}"
                            },
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        val sizeSuffix = if (rel.size > 0L) {
                            " · ${AppUpdatePolicy.formatBytes(rel.size)}"
                        } else {
                            ""
                        }
                        val subtitle = if (rel.releaseNotes.isNotBlank()) {
                            rel.releaseNotes
                        } else {
                            "当前 v${BuildConfig.VERSION_NAME} → 最新 v${rel.versionName}$sizeSuffix"
                        }
                        Text(
                            text = subtitle,
                            fontSize = 11.sp,
                            lineHeight = 15.sp,
                            color = contentColor.copy(alpha = 0.8f),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable { onStartDownload(rel) },
                        shape = CircleShape,
                        color = ctaContainer,
                        contentColor = ctaContent,
                    ) {
                        Text(
                            text = if (updateState.cachedApkReady) "立即安装" else "立即更新",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }
        }

        is UpdateState.Downloading -> {
            val rel = updateState.release
            val fraction = AppUpdatePolicy.computeProgressFraction(
                updateState.downloadedBytes,
                updateState.totalBytes,
            )
            val pctText = fraction?.let { " ${(it * 100).toInt()}%" }.orEmpty()
            val speedText = AppUpdatePolicy.formatSpeed(updateState.speedBytesPerSec)
                .takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .clickable(onClick = onOpenVersion),
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.secondaryContainer,
                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "正在下载 v${rel.versionName}$pctText$speedText",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    if (fraction != null) {
                        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }

        is UpdateState.Verifying -> {
            val rel = updateState.release
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .clickable(onClick = onOpenVersion),
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.secondaryContainer,
                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "正在校验 v${rel.versionName} 安装包…",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
            }
        }

        is UpdateState.ReadyToInstall -> {
            val rel = updateState.release
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .clickable(onClick = onOpenVersion),
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.secondaryContainer,
                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (updateState.needsPermission) {
                            "v${rel.versionName} 已就绪，需授权安装"
                        } else {
                            "v${rel.versionName} 安装包已就绪"
                        },
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(8.dp))
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(onClick = onInstallNow),
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.primary,
                        contentColor = MaterialTheme.colorScheme.onPrimary,
                    ) {
                        Text(
                            text = if (updateState.needsPermission) "去授权" else "立即安装",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }
        }

        is UpdateState.Error -> {
            val rel = updateState.release
            if (rel != null) {
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(20.dp))
                        .clickable(onClick = onOpenVersion),
                    shape = RoundedCornerShape(20.dp),
                    color = MaterialTheme.colorScheme.errorContainer,
                    contentColor = MaterialTheme.colorScheme.onErrorContainer,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = updateState.message,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (updateState.canRetryDownload) {
                            Surface(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable { onStartDownload(rel) },
                                shape = CircleShape,
                                color = MaterialTheme.colorScheme.error,
                                contentColor = MaterialTheme.colorScheme.onError,
                            ) {
                                Text(
                                    text = "重试",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        else -> Unit
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ActivationGuideScreen(
    activation: ActivationSnapshot?,
    wifi: HotspotWifiSnapshot,
    notificationAccessGranted: Boolean,
    wirelessBusy: Boolean,
    wirelessTip: String,
    pairingState: WirelessPairingUiState,
    privilege: PrivilegeManager,
    onSetWirelessBusy: (Boolean) -> Unit,
    onSetWirelessTip: (String) -> Unit,
    onRefreshAll: () -> Unit,
    onLaunchWirelessPairing: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val semantic = LocalCastmanPhoneColors.current
    val scope = rememberCoroutineScope()

    val initialStep = remember {
        when {
            activation?.activeStatus == 3 && !activation.daemonNeedsRestart -> 3
            activation?.wirelessPaired == true -> 3
            else -> 1
        }
    }
    var guideStep by remember { mutableIntStateOf(initialStep) }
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

    fun triggerWirelessPairing() {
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
    }

    fun triggerOneTapActivate() {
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
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Card 1: Environment Auto Check (1:1 prototype layout)
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "本机环境自动检测",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = "刷新",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.clickable(onClick = onRefreshAll),
                    )
                }

                EnvCheckRow(
                    label = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
                    status = if (Build.VERSION.SDK_INT >= 30) "支持免电脑无线激活" else "需电脑 adb tcpip 5555",
                    ok = Build.VERSION.SDK_INT >= 30,
                )
                EnvCheckRow(
                    label = "开发者选项",
                    status = if (devEnabled) "已开启" else "未开启 · 去设置",
                    ok = devEnabled,
                    onClick = if (!devEnabled) {
                        {
                            runCatching {
                                context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
                            }
                        }
                    } else null,
                )
                EnvCheckRow(
                    label = "Wi-Fi 连接",
                    status = if (wifi.wifiConnected) "已连接 (${wifi.wifiBand})" else "未连接",
                    ok = wifi.wifiConnected,
                    onClick = if (!wifi.wifiConnected) {
                        {
                            runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
                        }
                    } else null,
                )
                EnvCheckRow(
                    label = "通知快捷回复权限",
                    status = if (notificationAccessGranted) "已授予" else "未授予 · 去授权",
                    ok = notificationAccessGranted,
                    onClick = if (!notificationAccessGranted) {
                        {
                            runCatching {
                                context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                            }
                        }
                    } else null,
                )
                EnvCheckRow(
                    label = "配对码悬浮弹窗",
                    status = "检查「浮动通知」 · 去设置",
                    ok = false,
                    onClick = { openPairingNotifications(context) },
                )
                if (activation?.miuiInputAllowed == false) {
                    EnvCheckRow(
                        label = "小米/澎湃安全触控",
                        status = "需打开 USB 调试（安全设置）",
                        ok = false,
                    )
                }

                val rawLiveMsg = pairingState.message.ifBlank { wirelessTip }
                val liveMsg = rawLiveMsg.trimStart('✅', '✓', ' ')
                if (liveMsg.isNotBlank()) {
                    val isSuccessBanner = rawLiveMsg.startsWith("✅") ||
                        rawLiveMsg.startsWith("✓") ||
                        pairingState.succeeded
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp),
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surface,
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (isSuccessBanner) {
                                PhoneIconCheck(
                                    size = 14.dp,
                                    tint = semantic.successText,
                                )
                            }
                            Text(
                                text = liveMsg,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                                color = if (isSuccessBanner) {
                                    semantic.successText
                                } else {
                                    MaterialTheme.colorScheme.primary
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }

        // Card 2: Interactive 3-step illustrated wizard (1:1 prototype)
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(1, 2, 3).forEach { stepIdx ->
                        val selected = guideStep == stepIdx
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .clip(CircleShape)
                                .background(
                                    if (selected) MaterialTheme.colorScheme.primary
                                    else MaterialTheme.colorScheme.surface,
                                )
                                .clickable { guideStep = stepIdx }
                                .padding(vertical = 7.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = "步骤 $stepIdx",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (selected) {
                                    MaterialTheme.colorScheme.onPrimary
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                            )
                        }
                    }
                }

                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.surface,
                ) {
                    Box(modifier = Modifier.padding(8.dp)) {
                        ActivationStepIllustration(step = guideStep)
                    }
                }

                val stepTitle = when (guideStep) {
                    1 -> "1. 开启开发者选项与无线调试"
                    2 -> "2. 自动发现并回复 6 位配对码"
                    else -> "3. 自动拉起服务并授权通知"
                }
                val stepDesc = when (guideStep) {
                    1 -> "打开系统「设置 → 关于手机」，连续点击版本号 7 次开启开发者模式；进入「开发者选项」打开「无线调试」。"
                    2 -> "点击「开始无线调试配对」，App 自动通过 mDNS 发现本地端口并弹出通知，在通知栏回复 6 位数字即可。"
                    else -> "配对成功后点击下方「一键无线激活」启动守护进程，并自动授予系统通知读取权限，无需繁琐手动勾选。"
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = stepTitle,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = stepDesc,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    when (guideStep) {
                        1 -> {
                            Surface(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable {
                                        runCatching {
                                            context.startActivity(
                                                Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS),
                                            )
                                        }
                                    },
                                shape = CircleShape,
                                color = MaterialTheme.colorScheme.surface,
                            ) {
                                Box(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "打开开发者选项",
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                }
                            }
                            Button(
                                onClick = { guideStep = 2 },
                                modifier = Modifier.weight(1f),
                                shape = CircleShape,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.primary,
                                    contentColor = MaterialTheme.colorScheme.onPrimary,
                                ),
                            ) {
                                Text(
                                    text = "下一步示意 →",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }

                        2 -> {
                            Button(
                                enabled = !wirelessBusy && !pairingState.busy,
                                onClick = { triggerWirelessPairing() },
                                modifier = Modifier.weight(1f),
                                shape = CircleShape,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.primary,
                                    contentColor = MaterialTheme.colorScheme.onPrimary,
                                ),
                            ) {
                                Text(
                                    text = if (pairingState.busy) "配对监听中…" else "开始无线调试配对",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                            Surface(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable { guideStep = 3 },
                                shape = CircleShape,
                                color = MaterialTheme.colorScheme.surface,
                            ) {
                                Box(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "下一步 →",
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                }
                            }
                        }

                        else -> {
                            Button(
                                enabled = !wirelessBusy && !pairingState.busy,
                                onClick = { triggerOneTapActivate() },
                                modifier = Modifier.weight(1f),
                                shape = CircleShape,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = semantic.successAction,
                                    contentColor = Color.White,
                                ),
                            ) {
                                Text(
                                    text = if (wirelessBusy) "正在激活…" else "一键无线激活",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }
        }

        // Card 3: System Permissions & Manual Wireless ADB Fallback
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable {
                                runCatching {
                                    context.startActivity(
                                        Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS),
                                    )
                                }
                            },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.surface,
                    ) {
                        Text(
                            text = "通知使用权设置",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                        )
                    }
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable {
                                runCatching {
                                    val intent = Intent(
                                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    ).apply {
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
                            },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.surface,
                    ) {
                        Text(
                            text = "省电策略「无限制」",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                        )
                    }
                }

                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { showManualWireless = !showManualWireless }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = if (showManualWireless) {
                            "收起手动端口/配对码兜底"
                        } else {
                            "通知栏被折叠？展开手动输入端口/配对码"
                        },
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    PhoneIconChevronRight(
                        size = 14.dp,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.rotate(if (showManualWireless) -90f else 90f),
                    )
                }

                if (showManualWireless) {
                    HorizontalDivider(color = semantic.outlineHairline)
                    Text(
                        text = "可用分屏或小窗同时打开「开发者选项 → 无线调试」查看配对码与端口；Android 8–10 可通过电脑执行 adb tcpip 5555 激活。",
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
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
                        shape = CircleShape,
                    ) {
                        Text("手动配对并激活", fontSize = 12.sp)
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
                        shape = CircleShape,
                    ) {
                        Text("用指定端口激活", fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
private fun EnvCheckRow(
    label: String,
    status: String,
    ok: Boolean,
    onClick: (() -> Unit)? = null,
) {
    val semantic = LocalCastmanPhoneColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Text(
            text = status,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = if (ok) semantic.successText else semantic.dangerText,
        )
    }
}

@Composable
private fun ActivationStepIllustration(step: Int) {
    val onSurface = MaterialTheme.colorScheme.onSurface
    val primary = MaterialTheme.colorScheme.primary
    val onSurfaceVariant = MaterialTheme.colorScheme.onSurfaceVariant
    val emerald = Color(0xFF16A34A)

    when (step) {
        1 -> {
            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(84.dp),
            ) {
                val w = size.width
                val h = size.height
                drawRoundRect(
                    color = onSurface.copy(alpha = 0.07f),
                    topLeft = Offset(w * 0.04f, h * 0.08f),
                    size = Size(w * 0.92f, h * 0.84f),
                    cornerRadius = CornerRadius(14.dp.toPx(), 14.dp.toPx()),
                )
                drawRoundRect(
                    color = onSurface.copy(alpha = 0.24f),
                    topLeft = Offset(w * 0.12f, h * 0.26f),
                    size = Size(w * 0.45f, h * 0.14f),
                    cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx()),
                )
                drawRoundRect(
                    color = onSurface.copy(alpha = 0.15f),
                    topLeft = Offset(w * 0.12f, h * 0.52f),
                    size = Size(w * 0.34f, h * 0.12f),
                    cornerRadius = CornerRadius(5.dp.toPx(), 5.dp.toPx()),
                )
                val toggleW = w * 0.20f
                val toggleH = h * 0.24f
                val toggleX = w * 0.68f
                val toggleY = h * 0.38f
                drawRoundRect(
                    color = primary,
                    topLeft = Offset(toggleX, toggleY),
                    size = Size(toggleW, toggleH),
                    cornerRadius = CornerRadius(toggleH / 2f, toggleH / 2f),
                )
                drawCircle(
                    color = Color.White,
                    radius = toggleH * 0.34f,
                    center = Offset(toggleX + toggleW - toggleH * 0.48f, toggleY + toggleH / 2f),
                )
            }
        }

        2 -> {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(84.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(onSurface.copy(alpha = 0.07f))
                    .padding(horizontal = 16.dp, vertical = 10.dp),
            ) {
                Column(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.SpaceBetween,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(primary.copy(alpha = 0.16f))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Text(
                            text = "输入配对码: 482910",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = onSurface,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(emerald.copy(alpha = 0.20f))
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text(
                            text = "自动配对中",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            color = emerald,
                        )
                    }
                }
            }
        }

        else -> {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(84.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(emerald.copy(alpha = 0.14f))
                    .padding(horizontal = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(emerald),
                    contentAlignment = Alignment.Center,
                ) {
                    Canvas(modifier = Modifier.size(18.dp)) {
                        val path = Path().apply {
                            moveTo(size.width * 0.18f, size.height * 0.52f)
                            lineTo(size.width * 0.42f, size.height * 0.76f)
                            lineTo(size.width * 0.84f, size.height * 0.26f)
                        }
                        drawPath(
                            path = path,
                            color = Color.White,
                            style = Stroke(width = 2.6.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
                        )
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = "虚拟屏权限就绪",
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = onSurface,
                    )
                    Text(
                        text = "通知同步已自动授权",
                        fontSize = 12.sp,
                        color = onSurfaceVariant,
                    )
                }
            }
        }
    }
}

private fun openPairingNotifications(context: android.content.Context) {
    WirelessPairingService.ensureChannels(context)
    val enabled = context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
    val action = if (enabled) Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS else Settings.ACTION_APP_NOTIFICATION_SETTINGS
    runCatching {
        context.startActivity(Intent(action).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            putExtra(Settings.EXTRA_CHANNEL_ID, WirelessPairingService.PROMPT_CHANNEL_ID)
        })
    }.onFailure {
        context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${context.packageName}")))
    }
}

@Composable
private fun BackgroundSettings(serviceState: CastServiceState) {
    val context = LocalContext.current
    val semantic = LocalCastmanPhoneColors.current
    val store = remember(context) { PairingStore(context) }
    var minutes by remember { mutableIntStateOf(store.backgroundMinutes) }
    var choosing by remember { mutableStateOf(false) }

    var carBtKeepAlive by remember { mutableStateOf(store.carBluetoothKeepAlive) }
    var selectedAddresses by remember { mutableStateOf(store.carBluetoothDeviceAddresses) }
    var selectedNames by remember { mutableStateOf(store.getCarBluetoothDeviceNames()) }
    var btPermGranted by remember { mutableStateOf(CarBluetoothMonitor.hasBluetoothPermission(context)) }
    var pickingCarDevice by remember { mutableStateOf(false) }
    var bondedDevices by remember { mutableStateOf<List<BluetoothDeviceSnapshot>>(emptyList()) }
    val batteryExempt = remember(carBtKeepAlive, serviceState.carBluetoothKeepAliveActive) {
        runCatching {
            context.getSystemService(PowerManager::class.java)
                ?.isIgnoringBatteryOptimizations(context.packageName) == true
        }.getOrDefault(true)
    }

    val btPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        btPermGranted = granted || CarBluetoothMonitor.hasBluetoothPermission(context)
        if (btPermGranted) {
            runCatching {
                context.startService(
                    Intent(context, CastmanSessionService::class.java).apply {
                        action = CastmanSessionService.ACTION_REFRESH_CAR_BLUETOOTH
                    },
                )
            }
        }
    }

    fun requestBtPermissionOrOpenSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            btPermLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
        }
    }

    fun label(value: Int) = if (value == 0) "立即离线" else "${value} 分钟后"

    val carBtSubtitle = when {
        !carBtKeepAlive -> "已关闭（仅按后台离线倒计时休眠）"
        !btPermGranted -> "需要「附近设备」权限以识别车载蓝牙"
        serviceState.carBluetoothKeepAliveActive -> {
            val name = serviceState.carBluetoothDeviceName.ifBlank { "车载蓝牙" }
            "已连接「$name」· 保持在线"
        }
        serviceState.carBluetoothConnected -> {
            val name = serviceState.carBluetoothDeviceName.ifBlank { "车载蓝牙" }
            "已连接「$name」"
        }
        selectedAddresses.isNotEmpty() -> {
            val count = selectedAddresses.size
            val firstName = selectedAddresses.firstNotNullOfOrNull { selectedNames[it] }
            if (count == 1 && !firstName.isNullOrBlank()) {
                "等待「$firstName」连接后自动上线"
            } else {
                "已指定 $count 个蓝牙设备，连接后自动上线"
            }
        }
        else -> "自动识别车载蓝牙，连接后自动上线"
    }

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { choosing = true }
                    .padding(vertical = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("后台离线", style = MaterialTheme.typography.titleMedium)
                Text("${label(minutes)} ›", color = MaterialTheme.colorScheme.primary)
            }

            HorizontalDivider(color = semantic.outlineHairline)

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = "车载蓝牙保持在线",
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = carBtSubtitle,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        color = if (serviceState.carBluetoothKeepAliveActive) {
                            semantic.successText
                        } else if (carBtKeepAlive && !btPermGranted) {
                            semantic.dangerText
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
                Switch(
                    checked = carBtKeepAlive,
                    onCheckedChange = { enabled ->
                        carBtKeepAlive = enabled
                        store.carBluetoothKeepAlive = enabled
                        if (enabled && !btPermGranted) {
                            requestBtPermissionOrOpenSettings()
                        } else {
                            runCatching {
                                context.startService(
                                    Intent(context, CastmanSessionService::class.java).apply {
                                        action = CastmanSessionService.ACTION_REFRESH_CAR_BLUETOOTH
                                    },
                                )
                            }
                        }
                    },
                )
            }

            if (carBtKeepAlive && !btPermGranted) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "授予权限后即可后台检测车载蓝牙连接",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { requestBtPermissionOrOpenSettings() }) {
                        Text("去授权 ›")
                    }
                }
            } else if (carBtKeepAlive) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .clickable {
                            bondedDevices = CarBluetoothMonitor.listBondedDevices(
                                context = context,
                                connectedAddresses = CastmanSessionService.connectedBluetoothAddresses(),
                            )
                            pickingCarDevice = true
                        }
                        .padding(vertical = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "车载蓝牙设备",
                        fontSize = 13.sp,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    val devLabel = if (selectedAddresses.isEmpty()) {
                        "自动识别 ›"
                    } else {
                        "已选 ${selectedAddresses.size} 个 ›"
                    }
                    Text(
                        text = devLabel,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }

                if (!batteryExempt) {
                    Text(
                        text = "开启省电策略「无限制」，支持 App 未打开时自动上线 ›",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable {
                                runCatching {
                                    val intent = Intent(
                                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    ).apply {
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
                            }
                            .padding(vertical = 2.dp),
                    )
                }
            }

            HorizontalDivider(color = semantic.outlineHairline)

            TextButton(
                onClick = { openPairingNotifications(context) },
                contentPadding = PaddingValues(horizontal = 0.dp, vertical = 2.dp),
            ) {
                Text("无线调试 · 浮动通知设置 ›")
            }
        }
    }
    if (choosing) {
        AlertDialog(
            onDismissRequest = { choosing = false },
            title = { Text("后台离线时间") },
            text = {
                Column {
                    Text("投屏期间或已连接车载蓝牙时保持在线，返回前台取消倒计时。")
                    PairingStore.timeoutOptions.forEach { value ->
                        TextButton(modifier = Modifier.fillMaxWidth(), onClick = {
                            store.backgroundMinutes = value
                            minutes = value
                            choosing = false
                        }) {
                            Text(if (minutes == value) "✓  ${label(value)}" else label(value))
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { choosing = false }) { Text("取消") } },
        )
    }
    if (pickingCarDevice) {
        var draftSelected by remember(selectedAddresses) {
            mutableStateOf(selectedAddresses)
        }
        AlertDialog(
            onDismissRequest = { pickingCarDevice = false },
            title = { Text("选择车载蓝牙设备") },
            text = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 360.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "默认自动识别车载蓝牙；也可手动指定 1 个或多个车机蓝牙（如车机名未含车标关键词）。",
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(4.dp))
                    TextButton(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { draftSelected = emptySet() },
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = if (draftSelected.isEmpty()) "✓ 自动识别车载蓝牙（默认）" else "自动识别车载蓝牙（默认）",
                                fontWeight = if (draftSelected.isEmpty()) FontWeight.SemiBold else FontWeight.Normal,
                            )
                        }
                    }
                    if (bondedDevices.isEmpty()) {
                        Text(
                            text = "暂无已配对蓝牙设备，请先在系统蓝牙中连接车机。",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    } else {
                        bondedDevices.forEach { dev ->
                            val addr = CarBluetoothPolicy.normalizeAddress(dev.address)
                            val checked = addr in draftSelected
                            val isAutoCar = CarBluetoothPolicy.matchDevice(
                                device = dev,
                                selectedAddresses = emptySet(),
                                uiModeCar = false,
                            ) != null
                            val tags = buildList {
                                if (dev.connected) add("已连接")
                                if (isAutoCar) add("车载音频")
                            }.joinToString(" · ")
                            val title = dev.name.ifBlank { addr }
                            val display = if (tags.isNotEmpty()) "$title（$tags）" else title
                            TextButton(
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    draftSelected = if (checked) {
                                        draftSelected - addr
                                    } else {
                                        draftSelected + addr
                                    }
                                },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = if (checked) "✓ $display" else display,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val nameMap = bondedDevices
                            .filter { CarBluetoothPolicy.normalizeAddress(it.address) in draftSelected }
                            .associate { CarBluetoothPolicy.normalizeAddress(it.address) to it.name.ifBlank { it.address } }
                        store.setCarBluetoothDevices(nameMap)
                        selectedAddresses = store.carBluetoothDeviceAddresses
                        selectedNames = store.getCarBluetoothDeviceNames()
                        pickingCarDevice = false
                        runCatching {
                            context.startService(
                                Intent(context, CastmanSessionService::class.java).apply {
                                    action = CastmanSessionService.ACTION_REFRESH_CAR_BLUETOOTH
                                },
                            )
                        }
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { pickingCarDevice = false }) { Text("取消") }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SettingsHubScreen(
    serverUrl: String,
    passcode: String,
    paired: Boolean,
    serviceState: CastServiceState,
    updateState: UpdateState,
    onOpenDiagnostics: () -> Unit,
    onOpenActivationGuide: () -> Unit,
    onOpenVersion: () -> Unit,
    onOpenManualPair: () -> Unit,
    onSaveServerConfig: (String, String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var draftUrl by remember(serverUrl) { mutableStateOf(serverUrl) }
    var draftPass by remember(passcode) { mutableStateOf(passcode) }
    var savedTip by remember { mutableStateOf("") }
    var editingSignaling by remember { mutableStateOf(false) }

    val versionSubtitle = when (updateState) {
        is UpdateState.UpdateAvailable -> "当前 v${BuildConfig.VERSION_NAME} · 新版 v${updateState.release.versionName} 可用"
        is UpdateState.ReadyToInstall -> "当前 v${BuildConfig.VERSION_NAME} · 新版安装包已就绪"
        else -> "当前 v${BuildConfig.VERSION_NAME} · 点击检查更新"
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SettingsNavRow(
            title = "连接与热点诊断日志",
            subtitle = "ICE 候选路径、本地 IP、上传诊断日志",
            onClick = onOpenDiagnostics,
        )
        SettingsNavRow(
            title = "激活管理与图文向导",
            subtitle = "无线调试配对、手动端口兜底、品牌设置",
            onClick = onOpenActivationGuide,
        )
        BackgroundSettings(serviceState = serviceState)
        SettingsNavRow(
            title = "版本信息与更新",
            subtitle = versionSubtitle,
            onClick = onOpenVersion,
        )

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "高级信令配置",
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = if (editingSignaling) "收起" else "修改",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.clickable { editingSignaling = !editingSignaling },
                    )
                }
                Text(
                    text = "信令服务: ${serverUrl.ifBlank { "未配置" }}",
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "访问口令: ${if (passcode.isBlank()) "可选配置" else "已设置"}",
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                if (editingSignaling) {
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
                        Button(
                            onClick = {
                                onSaveServerConfig(draftUrl, draftPass)
                                savedTip = if (paired) "已保存设置并同步刷新连接" else "已保存服务配置"
                            },
                            shape = CircleShape,
                        ) {
                            Text("保存配置", fontSize = 12.sp)
                        }
                        if (BuildConfig.DEFAULT_SERVER_URL.isNotBlank() &&
                            draftUrl.trim().trimEnd('/') != BuildConfig.DEFAULT_SERVER_URL
                        ) {
                            OutlinedButton(
                                onClick = {
                                    draftUrl = BuildConfig.DEFAULT_SERVER_URL
                                    onSaveServerConfig(BuildConfig.DEFAULT_SERVER_URL, draftPass)
                                    savedTip = "已恢复默认域名"
                                },
                                shape = CircleShape,
                            ) {
                                Text("恢复默认域名", fontSize = 12.sp)
                            }
                        }
                    }
                    if (savedTip.isNotBlank()) {
                        Text(
                            text = savedTip,
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }

                Surface(
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .clip(CircleShape)
                        .clickable(onClick = onOpenManualPair),
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surface,
                ) {
                    Text(
                        text = "手动输入配对码或房间号",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun SettingsNavRow(
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = title,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = subtitle,
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.width(8.dp))
            PhoneIconChevronRight(
                size = 18.dp,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DiagnosticsScreen(
    serverUrl: String,
    activation: ActivationSnapshot?,
    serviceState: CastServiceState,
    wifi: HotspotWifiSnapshot,
    onRefreshWifi: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val semantic = LocalCastmanPhoneColors.current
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
    val linksSummaryText = remember(wifi) {
        val ipv4Links = wifi.links.filter { it.address is java.net.Inet4Address }
        val ipv6Count = wifi.links.count { it.address is java.net.Inet6Address }
        when {
            ipv4Links.isNotEmpty() -> {
                val ipv4Str = ipv4Links.joinToString(", ") { "${it.address.hostAddress}/${it.prefix}" }
                if (ipv6Count > 0) "$ipv4Str (+$ipv6Count IPv6)" else ipv4Str
            }
            ipv6Count > 0 -> "$ipv6Count 个 IPv6 地址"
            else -> "无"
        }
    }
    val logScroll = rememberScrollState()
    val recentText = remember(entries) {
        if (entries.recent.isEmpty()) "等待连接与 ICE 诊断事件…"
        else entries.recent.joinToString("\n") { it.formatShort() }
    }

    LaunchedEffect(entries) {
        logScroll.scrollTo(logScroll.maxValue)
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // KV summary card (1:1 prototype)
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val pathLabel = when (serviceState.transportPath) {
                    "lan-udp" -> "Zero-TURN Host LAN UDP"
                    "lan-tcp" -> "LAN TCP 直连"
                    "lan-prflx" -> "LAN Prflx 直连"
                    else -> serviceState.webrtcState
                }
                val wifiValue = if (wifi.wifiConnected) {
                    val band = when (wifi.wifiBand) {
                        "5g" -> "5 GHz"
                        "6g" -> "6 GHz"
                        "2.4g" -> "2.4 GHz"
                        else -> wifi.wifiBand
                    }
                    "$band · ${wifi.wifiIp ?: "-"}/${wifi.prefixLength}"
                } else {
                    "未连接"
                }

                DiagnosticKvRow("Android 版本", "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                DiagnosticKvRow("Android 构建", "${BuildConfig.GIT_COMMIT.take(12)} · ${BuildConfig.BUILD_TYPE}")
                DiagnosticKvRow("构建时间", BuildConfig.BUILD_TIME)
                if (serviceState.casting) {
                    CastmanSessionService.protocolSummary()?.let { protocol ->
                        val version = protocol["webVersion"]?.let { "v$it" } ?: "未上报"
                        val commit = protocol["webCommit"]?.toString()?.take(12)
                        DiagnosticKvRow("Web 版本", listOfNotNull(version, commit).joinToString(" · "))
                        protocol["webBuildTime"]?.let { DiagnosticKvRow("Web 构建时间", it.toString()) }
                        DiagnosticKvRow("通信协议", "v${protocol["negotiatedVersion"]}" +
                            if (protocol["compatibilityMode"] == true) " · 兼容模式" else "")
                    }
                }
                DiagnosticKvRow("信令连接", serviceState.signalingStatus)
                val carBtDiagText = when {
                    !CarBluetoothMonitor.hasBluetoothPermission(context) -> "未授权附近设备权限"
                    serviceState.carBluetoothKeepAliveActive -> {
                        val name = serviceState.carBluetoothDeviceName.ifBlank { "车载蓝牙" }
                        "已连接（$name）· 保持在线"
                    }
                    serviceState.carBluetoothConnected -> {
                        val name = serviceState.carBluetoothDeviceName.ifBlank { "车载蓝牙" }
                        "已连接（$name · 未开启保活）"
                    }
                    else -> "未连接"
                }
                DiagnosticKvRow("车载蓝牙", carBtDiagText)
                DiagnosticKvRow("WebRTC 路径", pathLabel)
                val lastTouch = serviceState.liveMetrics.touchAccepted.takeIf {
                    serviceState.casting && serviceState.webrtcState == "CONNECTED"
                }
                DiagnosticKvRow("模拟点击", when (lastTouch) {
                    true -> "最近按下已受理"
                    false -> "最近按下未受理，请核对开发者选项"
                    null -> "待在投屏窗口中点击验证"
                })
                if (activation?.brand?.lowercase() in listOf("xiaomi", "redmi", "poco")) {
                    DiagnosticKvRow("USB 调试（安全设置）", when (activation?.miuiInputAllowed) {
                        true -> "已开启"
                        false -> "未开启"
                        null -> "请在开发者选项核对"
                    })
                }
                DiagnosticKvRow("热点地址", wifiValue)
                DiagnosticKvRow(
                    "实时 RTT",
                    serviceState.liveMetrics.rttMs?.let { "$it ms" } ?: "--",
                )
                DiagnosticKvRow("网卡接口", "${wifi.interfaceName ?: "-"} · $linksSummaryText")

                if (wifi.vpnActive) {
                    Text(
                        text = if (wifi.vpnBlocksWifiBind) {
                            "检测到 VPN 已开启且禁止绕过：请在 VPN（如 Clash）中开启「允许应用绕过 VPN」或将 castman 加入绕过名单"
                        } else {
                            "检测到 VPN 已开启（已允许绕过物理 Wi-Fi）"
                        },
                        fontSize = 12.sp,
                        color = if (wifi.vpnBlocksWifiBind) semantic.dangerText else MaterialTheme.colorScheme.primary,
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable {
                                runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
                            },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.surface,
                    ) {
                        Text(
                            text = if (wifi.wifiConnected) "Wi-Fi 设置" else "去连接车机热点",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                    Surface(
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(onClick = onRefreshWifi),
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.surface,
                    ) {
                        Text(
                            text = "刷新状态",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }
        }

        // Monospace Log Card (1:1 prototype)
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "实时日志 (${entries.size} 条)",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = "清空日志",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.clickable {
                            DiagnosticLogStore.clear()
                            uploadedId = null
                            uploadError = null
                            copyTip = ""
                        },
                    )
                }
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 110.dp, max = 200.dp)
                        .clip(RoundedCornerShape(12.dp)),
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.surface,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .verticalScroll(logScroll)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    ) {
                        Text(
                            text = recentText,
                            modifier = Modifier.fillMaxWidth(),
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            lineHeight = 16.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        if (uploadedId != null) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.tertiaryContainer,
                contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "诊断日志已上传 (ID: $uploadedId)",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = "复制 ID",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.clickable {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            cm.setPrimaryClip(ClipData.newPlainText("castman Log ID", uploadedId))
                            copyTip = "已复制日志 ID：$uploadedId"
                        },
                    )
                }
            }
        } else if (uploadError != null) {
            Text(
                text = "上传失败：$uploadError",
                fontSize = 12.sp,
                color = semantic.dangerText,
            )
        }

        if (copyTip.isNotBlank()) {
            Text(
                text = copyTip,
                fontSize = 12.sp,
                color = MaterialTheme.colorScheme.primary,
            )
        }

        Button(
            enabled = !uploading,
            onClick = {
                uploading = true
                uploadedId = null
                uploadError = null
                copyTip = ""
                scope.launch {
                    CastmanSessionService.captureIceStatsForUpload()
                    delay(250)
                    val summary = mapOf(
                        "androidBuild" to org.castman.AndroidBuild.details,
                        "protocol" to CastmanSessionService.protocolSummary(),
                        "signalingStatus" to serviceState.signalingStatus,
                        "webrtcState" to serviceState.webrtcState,
                        "transportPath" to serviceState.transportPath,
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
                        "carBluetoothConnected" to serviceState.carBluetoothConnected,
                        "carBluetoothKeepAliveActive" to serviceState.carBluetoothKeepAliveActive,
                    )
                    val res = withContext(Dispatchers.IO) {
                        DiagnosticLogStore.uploadToCloudflare(
                            serverUrl = serverUrl,
                            roomId = serviceState.roomId,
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
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp),
            shape = CircleShape,
            colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
            ),
        ) {
            Text(
                text = if (uploading) "上传中…" else "一键上传诊断日志",
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

@Composable
private fun DiagnosticKvRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(1f),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun VersionAndUpdateScreen(
    onSwitchChannel: () -> Unit,
    isCasting: Boolean,
    updateState: UpdateState,
    autoCheckEnabled: Boolean,
    onToggleAutoCheck: (Boolean) -> Unit,
    onCheckNow: () -> Unit,
    onStartDownload: (AppReleaseInfo) -> Unit,
    onCancelDownload: () -> Unit,
    onOpenDetails: () -> Unit,
    onInstallNow: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val semantic = LocalCastmanPhoneColors.current

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "当前版本：v${BuildConfig.VERSION_NAME}",
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface,
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "启动时自动检查更新",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Switch(checked = autoCheckEnabled, onCheckedChange = onToggleAutoCheck)
                }

                ChannelSelector(isCasting, updateState, onSwitchChannel)
                when (updateState) {
                    UpdateState.Idle -> Text(
                        text = "通过 Cloudflare 边缘节点检测新版本并校验 SHA-256",
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    is UpdateState.Checking -> {
                        Text(
                            text = "正在检查最新版本…",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }

                    is UpdateState.UpToDate -> Text(
                        text = if (updateState.serverHasRelease) {
                            "当前已是最新版本"
                        } else {
                            "服务端暂未发布新版 APK"
                        },
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = semantic.successText,
                    )

                    is UpdateState.UpdateAvailable -> {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(12.dp),
                            color = MaterialTheme.colorScheme.secondaryContainer,
                            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                val sizeText = if (updateState.release.size > 0L) {
                                    " · ${AppUpdatePolicy.formatBytes(updateState.release.size)}"
                                } else {
                                    ""
                                }
                                Text(
                                    text = "发现最新版本：v${updateState.release.versionName}$sizeText",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                if (updateState.release.releaseNotes.isNotBlank()) {
                                    Text(
                                        text = updateState.release.releaseNotes,
                                        fontSize = 12.sp,
                                        lineHeight = 18.sp,
                                    )
                                }
                            }
                        }
                        if (isCasting) {
                            Text(
                                text = "提示：当前正在投屏，安装更新将暂时中断连接",
                                fontSize = 12.sp,
                                color = semantic.dangerText,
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
                            text = "正在下载 v${updateState.release.versionName}：${AppUpdatePolicy.formatBytes(updateState.downloadedBytes)}$pctText$speedText",
                            fontSize = 12.sp,
                        )
                        if (fraction != null) {
                            LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                        } else {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        }
                    }

                    is UpdateState.Verifying -> {
                        Text(
                            text = "正在校验 v${updateState.release.versionName} SHA-256 与签名一致性…",
                            fontSize = 12.sp,
                        )
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }

                    is UpdateState.ReadyToInstall -> Text(
                        text = if (updateState.needsPermission) {
                            "v${updateState.release.versionName} 已就绪，请先授予「安装未知应用」权限"
                        } else {
                            "✓ v${updateState.release.versionName} 安装包已通过校验，可随时安装"
                        },
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = semantic.successText,
                    )

                    is UpdateState.Error -> Text(
                        text = updateState.message,
                        fontSize = 12.sp,
                        color = semantic.dangerText,
                    )
                }

                when (updateState) {
                    is UpdateState.UpdateAvailable -> {
                        Button(
                            onClick = { onStartDownload(updateState.release) },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                            shape = CircleShape,
                        ) {
                            Text(
                                text = if (updateState.cachedApkReady) "立即安装更新" else "立即下载并安装更新",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(
                                onClick = onCheckNow,
                                shape = CircleShape,
                            ) {
                                Text("重新检查", fontSize = 12.sp)
                            }
                            TextButton(onClick = onOpenDetails) {
                                Text("完整更新说明", fontSize = 12.sp)
                            }
                        }
                    }

                    is UpdateState.Downloading -> {
                        OutlinedButton(
                            onClick = onCancelDownload,
                            modifier = Modifier.fillMaxWidth(),
                            shape = CircleShape,
                        ) {
                            Text("取消下载", fontSize = 12.sp)
                        }
                    }

                    is UpdateState.ReadyToInstall -> {
                        Button(
                            onClick = onInstallNow,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                            shape = CircleShape,
                        ) {
                            Text(
                                text = if (updateState.needsPermission) "去授权并安装" else "立即安装",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }

                    else -> {
                        val busy = updateState is UpdateState.Checking || updateState is UpdateState.Verifying
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                enabled = !busy,
                                onClick = onCheckNow,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(46.dp),
                                shape = CircleShape,
                            ) {
                                Text(
                                    text = if (updateState is UpdateState.Checking) "检查中…" else "检查更新",
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                            if (updateState is UpdateState.Error &&
                                updateState.canRetryDownload &&
                                updateState.release != null
                            ) {
                                OutlinedButton(
                                    onClick = { onStartDownload(updateState.release) },
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(42.dp),
                                    shape = CircleShape,
                                ) {
                                    Text("重试下载", fontSize = 12.sp)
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
        properties = DialogProperties(
            dismissOnBackPress = !state.mandatory,
            dismissOnClickOutside = false,
        ),
        title = { Text(title) },
        text = {
            Column(
                modifier = Modifier
                    .heightIn(max = 320.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "当前版本：v${BuildConfig.VERSION_NAME}\n" +
                        "最新版本：v${rel.versionName}",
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
            Button(onClick = onUpdateNow, shape = CircleShape) {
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

@Composable
internal fun PreviewBadge() {
    Text(
        "预览版", color = Color(0xFF352000), fontSize = 12.sp, fontWeight = FontWeight.Bold,
        modifier = Modifier.background(Color(0xFFFFBF47), RoundedCornerShape(6.dp))
            .padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

@Composable
private fun ChannelSelector(casting: Boolean, state: UpdateState, switch: () -> Unit) {
    val preview = org.castman.Channel.PREVIEW
    var confirm by remember { mutableStateOf(false) }
    val target = if (preview) "正式版" else "预览版"
    val busy = state is UpdateState.Downloading || state is UpdateState.Checking || state is UpdateState.Verifying
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("更新渠道", fontSize = 14.sp)
        if (preview) PreviewBadge()
    }
    Row(Modifier.fillMaxWidth().clip(CircleShape).background(MaterialTheme.colorScheme.surface)) {
        listOf("正式版", "预览版").forEachIndexed { index, label ->
            val selected = (index == 1) == preview
            Text(
                if (selected) "✓  $label" else label,
                modifier = Modifier.weight(1f)
                    .background(if (selected) MaterialTheme.colorScheme.primaryContainer else Color.Transparent)
                    .clickable(enabled = !selected && !busy && !casting) { confirm = true }.padding(13.dp),
                color = if (selected) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurface,
                textAlign = TextAlign.Center, fontSize = 14.sp,
            )
        }
    }
    Text(if (casting) "请先停止投屏再切换渠道" else "车机访问 ${org.castman.Channel.site}，仅支持同渠道配对",
        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text("切换到$target？") },
        text = { Text("将下载并安装$target。安装完成前仍使用当前渠道。两个渠道的配对记录独立保存，首次使用需重新扫码。") },
        confirmButton = { TextButton(enabled = !casting && !busy, onClick = { confirm = false; switch() }) { Text("下载并切换") } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("取消") } },
    )
}
