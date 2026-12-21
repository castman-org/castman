package org.castman.daemon

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.util.Log
import android.view.KeyEvent
import org.castman.protocol.CastmanProtocol
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal object CloseMedia {
    // app_process skips the Zygote media service setup on some Android releases.
    private val mediaReady by lazy {
        runCatching {
            val manager = Class.forName("android.media.MediaServiceManager")
            val initializer = Class.forName("android.media.MediaFrameworkPlatformInitializer")
            if (initializer.getMethod("getMediaServiceManager").invoke(null) == null) {
                initializer.getMethod("setMediaServiceManager", manager)
                    .invoke(null, manager.getConstructor().newInstance())
            }
        }
    }

    private class Pending(val uid: Int, val ids: Set<Int>) {
        val muted = mutableMapOf<Int, Any>()
        var task: ScheduledFuture<*>? = null
    }

    private val pending = mutableMapOf<String, Pending>()

    @Synchronized
    fun pause(pkg: String, executor: ScheduledExecutorService) {
        if (pkg.isBlank() || pkg == CastmanProtocol.HOME_SCREEN_TARGET) return
        // Query before display teardown, while the app still owns its active session.
        runCatching {
            val context = HiddenApi.getShellContext() ?: return
            mediaReady
            val audio = context.getSystemService(AudioManager::class.java)
            val uid = runCatching { context.packageManager.getPackageUid(pkg, 0) }.getOrNull()
            val ids = runCatching {
                if (audio == null || uid == null) emptySet() else players(audio, uid)
                    .filter { active.invoke(it) == true }.map { id(it) }.toSet()
            }.getOrDefault(emptySet())
            val requested = runCatching { pauseSessions(context, pkg) }.getOrDefault(false)
            if (audio == null || uid == null || ids.isEmpty()) return
            restore(pkg)
            val entry = Pending(uid, ids)
            pending[pkg] = entry
            entry.task = executor.scheduleWithFixedDelay({
                checkPlayers(pkg, entry, audio)
            }, 500, 1000, TimeUnit.MILLISECONDS)
            if (!requested) {
                // Some live players have audio but no session. Never send a global key or toggle.
                for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                    context.sendBroadcast(
                        Intent(Intent.ACTION_MEDIA_BUTTON).setPackage(pkg)
                            .putExtra(Intent.EXTRA_KEY_EVENT, KeyEvent(action, KeyEvent.KEYCODE_MEDIA_PAUSE)),
                    )
                }
                Log.i("CloseMedia", "Requested package pause")
            }
        }.onFailure { Log.w("CloseMedia", "Pause unavailable: ${it.javaClass.simpleName}") }
    }

    private fun pauseSessions(context: Context, pkg: String): Boolean {
        val manager = context.getSystemService(MediaSessionManager::class.java) ?: return false
        var requested = false
        for (controller in manager.getActiveSessions(null)) {
            if (controller.packageName != pkg) continue
            runCatching {
                // Live streams can report PLAYING with speed zero.
                if (controller.playbackState?.state == PlaybackState.STATE_PLAYING) {
                    controller.transportControls.pause()
                    requested = true
                    Log.i("CloseMedia", "Requested session pause")
                }
            }.onFailure { Log.w("CloseMedia", "Session pause failed: ${it.javaClass.simpleName}") }
        }
        return requested
    }

    private val config = AudioPlaybackConfiguration::class.java
    private val clientUid by lazy { config.getMethod("getClientUid") }
    private val active by lazy { config.getMethod("isActive") }
    private val playerId by lazy { config.getMethod("getPlayerInterfaceId") }
    private val state by lazy { config.getMethod("getPlayerState") }
    private val started by lazy { config.getField("PLAYER_STATE_STARTED").getInt(null) }
    private val proxy by lazy { config.getMethod("getPlayerProxy") }

    private fun id(player: AudioPlaybackConfiguration) = playerId.invoke(player) as Int

    private fun players(audio: AudioManager, uid: Int) = audio.activePlaybackConfigurations.filter {
        it.audioAttributes.usage == AudioAttributes.USAGE_MEDIA && clientUid.invoke(it) == uid
    }

    // PlayerProxy changes a multiplier, leaving the app's own volume and stream volume alone.
    private fun volume(player: Any, multiplier: Float) {
        player.javaClass.getMethod("setVolume", Float::class.javaPrimitiveType).invoke(player, multiplier)
    }

    @Synchronized
    private fun checkPlayers(pkg: String, entry: Pending, audio: AudioManager) {
        if (pending[pkg] !== entry) return
        runCatching {
            // isActive can become false when muted. Use the actual playback state for cleanup.
            val playing = players(audio, entry.uid).filter {
                id(it) in entry.ids && state.invoke(it) == started
            }.associateBy { id(it) }
            if (entry.muted.isEmpty()) {
                for ((key, track) in playing) {
                    if (active.invoke(track) != true) continue
                    val player = proxy.invoke(track) ?: continue
                    volume(player, 0f)
                    entry.muted[key] = player
                }
            } else {
                for (key in entry.muted.keys - playing.keys) {
                    unmute(entry.muted.remove(key)!!)
                }
            }
            if (entry.muted.isEmpty()) restore(pkg)
        }.onFailure {
            restore(pkg)
            Log.w("CloseMedia", "Player control unavailable: ${it.javaClass.simpleName}")
        }
    }

    private fun unmute(player: Any) {
        runCatching { volume(player, 1f) }
            .onFailure { Log.w("CloseMedia", "Player restore failed: ${it.javaClass.simpleName}") }
    }

    @Synchronized
    fun restore(pkg: String) {
        val entry = pending.remove(pkg) ?: return
        entry.task?.cancel(false)
        entry.muted.values.forEach(::unmute)
    }

    @Synchronized
    fun restoreAll() {
        pending.keys.toList().forEach(::restore)
    }
}
