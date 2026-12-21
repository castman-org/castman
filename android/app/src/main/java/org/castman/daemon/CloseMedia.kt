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

    fun pause(pkg: String) {
        if (pkg.isBlank() || pkg == CastmanProtocol.HOME_SCREEN_TARGET) return
        // Query before display teardown, while the app still owns its active session.
        runCatching {
            val context = HiddenApi.getShellContext() ?: return
            mediaReady
            val requested = runCatching { pauseSessions(context, pkg) }.getOrDefault(false)
            if (!requested && hasMediaTrack(context, pkg)) {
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

    private fun hasMediaTrack(context: Context, pkg: String): Boolean {
        val audio = context.getSystemService(AudioManager::class.java) ?: return false
        val uid = context.packageManager.getPackageUid(pkg, 0)
        val config = AudioPlaybackConfiguration::class.java
        val clientUid = config.getMethod("getClientUid")
        val active = config.getMethod("isActive")
        return audio.activePlaybackConfigurations.any {
            it.audioAttributes.usage == AudioAttributes.USAGE_MEDIA &&
                clientUid.invoke(it) == uid && active.invoke(it) == true
        }
    }
}
