package com.niocast.service

import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * Android Control Center Quick Settings Tile ("NIO Cast 声音"):
 * Tap to instantaneously toggle audio output between Car/Web (`REMOTE_SUBMIX`)
 * and Phone Speaker / Bluetooth (`REMOTE_SUBMIX` released) while screen casting continues.
 */
class AudioRouteTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val st = CastForegroundService.state.value
        if (!st.running) {
            refreshTile()
            return
        }
        val intent = Intent(this, CastForegroundService::class.java).apply {
            action = CastForegroundService.ACTION_TOGGLE_AUDIO_ROUTE
        }
        startService(intent)
        // Optimistically update tile right away; service will also trigger requestListeningState
        updateTileUi(running = true, audioToWeb = !st.audioToWeb)
    }

    private fun refreshTile() {
        val st = CastForegroundService.state.value
        updateTileUi(running = st.running, audioToWeb = st.audioToWeb)
    }

    private fun updateTileUi(running: Boolean, audioToWeb: Boolean) {
        val tile = qsTile ?: return
        tile.label = "NIO Cast 声音"
        if (!running) {
            tile.state = Tile.STATE_UNAVAILABLE
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = "未投屏"
            }
        } else if (audioToWeb) {
            tile.state = Tile.STATE_ACTIVE
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = "车机/网页播放"
            }
        } else {
            tile.state = Tile.STATE_INACTIVE
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = "手机/蓝牙播放"
            }
        }
        tile.updateTile()
    }
}
