package org.castman.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.castman.signaling.PairedCarInfo
import org.castman.signaling.PairingStore
import org.castman.signaling.sameRoom

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BrowserSheet(
    browserRevision: Long,
    store: PairingStore,
    current: PairedCarInfo?,
    casting: Boolean,
    onDismiss: () -> Unit,
    onSelect: (PairedCarInfo) -> Unit,
    onRename: (PairedCarInfo, String) -> Unit,
    onRemove: (PairedCarInfo) -> Unit,
    onScan: () -> Unit,
    onManual: () -> Unit,
) {
    var editing by remember { mutableStateOf<PairedCarInfo?>(null) }
    var removing by remember { mutableStateOf<PairedCarInfo?>(null) }
    var pending by remember { mutableStateOf<(() -> Unit)?>(null) }
    fun change(action: () -> Unit) {
        if (casting) pending = action else action()
    }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Text("切换浏览器", Modifier.padding(horizontal = 24.dp), style = MaterialTheme.typography.titleLarge)
        LazyColumn(Modifier.weight(1f, fill = false).padding(vertical = 12.dp)) {
            items(store.savedBrowsers()) { info ->
                val selected = current?.sameRoom(info) == true
                var menu by remember(info) { mutableStateOf(false) }
                Row(Modifier.fillMaxWidth().clickable {
                    if (selected) onDismiss() else change { onSelect(info) }
                }.padding(horizontal = 20.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    val browser = remember(browserRevision, info) {
                        browserType(store.browserKind(info), info.browserLabel)
                    }
                    BrowserIcon(browser, size = 22.dp, tint = MaterialTheme.colorScheme.primary)
                    Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                        Text(store.alias(info).ifBlank { info.browserLabel }, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${browser.title} · 房间尾号 " + info.roomId.takeLast(4), style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (selected) Text("✓ 当前", color = MaterialTheme.colorScheme.primary)
                    Box {
                        TextButton(onClick = { menu = true }) { Text("⋯", style = MaterialTheme.typography.titleLarge) }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            DropdownMenuItem(text = { Text("重命名") }, onClick = { menu = false; editing = info })
                            DropdownMenuItem(text = { Text("解除配对") }, onClick = { menu = false; removing = info })
                        }
                    }
                }
            }
        }
        HorizontalDivider()
        Row(Modifier.fillMaxWidth().padding(12.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
            TextButton(onClick = { change(onScan) }) { Text("＋ 扫码添加浏览器") }
            TextButton(onClick = { change(onManual) }) { Text("手动输入") }
        }
    }
    editing?.let { info ->
        var name by remember(info) { mutableStateOf(store.alias(info).ifBlank { info.browserLabel }) }
        AlertDialog(onDismissRequest = { editing = null }, title = { Text("重命名浏览器") },
            text = { OutlinedTextField(name, { name = it.take(64) }, singleLine = true, label = { Text("浏览器名称") }) },
            confirmButton = { TextButton(enabled = name.isNotBlank(), onClick = {
                onRename(info, name)
                editing = null
            }) { Text("保存") } },
            dismissButton = { TextButton(onClick = { editing = null }) { Text("取消") } })
    }
    removing?.let { info ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text("确认解除配对？") },
            text = { Text("解除与「${store.alias(info).ifBlank { info.browserLabel }}」的配对后，下次使用需重新配对。" +
                if (casting && current?.sameRoom(info) == true) "当前投屏也会结束。" else "") },
            confirmButton = { TextButton(onClick = { onRemove(info) }) { Text("解除配对") } },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("取消") } })
    }
    pending?.let { action ->
        AlertDialog(onDismissRequest = { pending = null }, title = { Text("结束当前投屏？") },
            text = { Text("连接其他浏览器后，当前投屏将结束。") },
            confirmButton = { TextButton(onClick = action) { Text("继续") } },
            dismissButton = { TextButton(onClick = { pending = null }) { Text("取消") } })
    }
}
