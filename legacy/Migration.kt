package com.niocast.ui

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.niocast.R
import com.niocast.service.NioCastSessionService
import com.niocast.update.AppUpdateManager
import kotlinx.coroutines.launch

@Composable
fun MigrationPrompt() {
    val context = LocalContext.current
    val service by NioCastSessionService.state.collectAsStateWithLifecycle()
    val manager = remember { AppUpdateManager.getInstance(context) }
    var visible by rememberSaveable { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var installed by remember { mutableStateOf(context.packageManager.getLaunchIntentForPackage("org.castman")) }
    val scope = rememberCoroutineScope()
    val installer = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        installed = context.packageManager.getLaunchIntentForPackage("org.castman")
    }
    fun download() {
        busy = true
        message = ""
        scope.launch {
            try {
                val intent = manager.migrationIntent()
                if (!service.casting) installer.launch(intent)
            } catch (e: Exception) {
                message = "下载或校验失败，请重试或从 www.castman.org 下载。"
            } finally {
                busy = false
            }
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (manager.canRequestPackageInstalls()) download() else message = "请允许安装应用，或通过官网下载。"
    }
    if (!visible || service.casting) return
    val ink = Color(0xffedf9f8)
    val mint = Color(0xff77e2d0)
    Dialog(onDismissRequest = { if (!busy) visible = false }) {
        Column(Modifier.fillMaxWidth().background(Color(0xff07151c), RoundedCornerShape(28.dp))
            .verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Image(painterResource(R.drawable.ic_stat_niocast), null, Modifier.size(32.dp))
                Text(" castman", color = ink, fontSize = 25.sp, fontWeight = FontWeight.Bold)
            }
            Text("NIO Cast 已更名为 castman", color = ink, fontSize = 27.sp, lineHeight = 35.sp, fontWeight = FontWeight.Bold)
            Text("请先停止旧版投屏，再安装新版。新旧应用可同时保留，确认新版可用后再卸载旧版。", color = Color(0xffa4bdc3))
            Text("www.castman.org", color = mint, fontSize = 19.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.fillMaxWidth().background(Color(0xff11252e), RoundedCornerShape(18.dp)).padding(16.dp))
            Text("原有数据和偏好不会迁移。新版需重新授权、激活并扫码配对。", color = Color(0xffa4bdc3))
            if (message.isNotEmpty()) Text(message, color = mint)
            Button(enabled = !busy, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = mint,
                    contentColor = Color(0xff09362f),
                    disabledContainerColor = Color(0xff153e42),
                    disabledContentColor = ink,
                ),
                onClick = {
                    try {
                        val launch = installed
                        if (launch != null) {
                            if (service.running) context.startService(Intent(context, NioCastSessionService::class.java)
                                .setAction(NioCastSessionService.ACTION_STOP))
                            scope.launch {
                                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                                    com.niocast.privilege.PrivilegeManager(context).shutdownDaemon()
                                }
                                context.startActivity(launch)
                                (context as? android.app.Activity)?.finish()
                            }
                        } else if (manager.canRequestPackageInstalls()) download()
                        else permission.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
                    } catch (e: Exception) { message = "请打开 www.castman.org 安装新版。" }
                }) {
                Text(if (busy) "正在下载并校验…" else if (installed != null) "停止旧版服务并打开 castman" else "下载并安装 castman")
            }
            OutlinedButton(onClick = { visible = false }, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp)) {
                Text("稍后迁移", color = ink)
            }
        }
    }
}
