package org.castman.poc

import okhttp3.OkHttpClient
import org.webrtc.DataChannel
import java.io.Closeable
import java.net.InetAddress
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** One same-phone renderer per paired connection. Each URI owns a fresh channel. */
internal class PairedRenderer(private val open: () -> DataChannel?) : Closeable {
    private data class Snapshot(val state: String = "STOPPED", val seconds: Int = 0, val duration: Int = 0)
    private var uri: String? = null
    private var pendingTitle: String = ""
    @Volatile private var volume: Int = 100
    @Volatile private var muted: Boolean = false
    private var current: Playback? = null
    private var closed = false
    private val listener = Renderer({}, ::action)

    private fun time(n: Int) = String.format(Locale.ROOT, "%02d:%02d:%02d", n / 3600, n / 60 % 60, n % 60)

    private fun load(url: String, title: String): Playback? {
        val channel = open() ?: return null
        current?.close()
        uri = url
        return Playback(
            dc = channel,
            url = url,
            samePhoneIp = listener.localAddress(),
            title = title,
            initialVolume = volume,
            initialMuted = muted,
            onAudioState = { v, m ->
                volume = v
                muted = m
            },
        ).also { current = it }
    }

    @Synchronized
    private fun action(action: String, value: String): String? {
        if (closed) return null
        val player = current
        val snapshot = player?.snapshot ?: Snapshot()
        val length = time(snapshot.duration)
        val pos = time(snapshot.seconds)
        when (action) {
            "SetTitle" -> pendingTitle = value
            "SetAVTransportURI" -> {
                val next = runCatching { validateSafeUrl(value, listener.localAddress()).toString() }.getOrNull()
                    ?: return null
                val title = pendingTitle
                pendingTitle = ""
                if (load(next, title) == null) return null
            }
            "Play" -> {
                val active = player?.takeUnless { it.finished.get() } ?: load(uri ?: return null, pendingTitle) ?: return null
                active.command("play")
            }
            "Pause" -> (player ?: return null).command("pause")
            "Stop" -> {
                player?.close()
                current = null
            }
            "Seek" -> {
                val target = value.substringBefore('.')
                if (!Regex("[0-9]{1,3}:[0-5][0-9]:[0-5][0-9]").matches(target)) return null
                val seconds = target.split(':').fold(0) { acc, part -> acc * 60 + part.toInt() }
                (player ?: return null).command("seek $seconds")
            }
            "GetVolume" -> return "<CurrentVolume>$volume</CurrentVolume>"
            "SetVolume" -> {
                val parsed = value.toIntOrNull()?.coerceIn(0, 100) ?: return null
                volume = parsed
                player?.command("vol $parsed")
            }
            "GetMute" -> return "<CurrentMute>${if (muted) 1 else 0}</CurrentMute>"
            "SetMute" -> {
                val nextMute = when (value.trim().lowercase(Locale.ROOT)) {
                    "1", "true" -> true
                    "0", "false" -> false
                    else -> return null
                }
                muted = nextMute
                player?.command("mute ${if (nextMute) 1 else 0}")
            }
            "GetTransportInfo" -> return "<CurrentTransportState>${snapshot.state}</CurrentTransportState>" +
                "<CurrentTransportStatus>OK</CurrentTransportStatus><CurrentSpeed>1</CurrentSpeed>"
            "GetPositionInfo" -> return "<Track>1</Track><TrackDuration>$length</TrackDuration>" +
                "<TrackMetaData/><TrackURI/><RelTime>$pos</RelTime><AbsTime>$pos</AbsTime>" +
                "<RelCount>2147483647</RelCount><AbsCount>2147483647</AbsCount>"
            "GetMediaInfo" -> return "<NrTracks>1</NrTracks><MediaDuration>$length</MediaDuration>" +
                "<CurrentURI/><CurrentURIMetaData/><NextURI/><NextURIMetaData/>" +
                "<PlayMedium>NETWORK</PlayMedium><RecordMedium>NOT_IMPLEMENTED</RecordMedium><WriteStatus>NOT_IMPLEMENTED</WriteStatus>"
            "GetCurrentTransportActions" -> return "<Actions>Play,Pause,Stop,Seek</Actions>"
            else -> return null
        }
        return ""
    }

    @Synchronized
    override fun close() {
        closed = true
        listener.close()
        current?.close()
        current = null
        uri = null
    }

    private class Playback(
        private val dc: DataChannel,
        url: String,
        samePhoneIp: InetAddress,
        title: String,
        initialVolume: Int,
        initialMuted: Boolean,
        private val onAudioState: (Int, Boolean) -> Unit,
    ) : DataChannel.Observer, Closeable {
        private val http = OkHttpClient.Builder().followRedirects(false).build()
        private val reads = ArrayBlockingQueue<String>(4)
        private val hello = CountDownLatch(1)
        private val pending = ArrayDeque<String>()
        private var ready = false
        val finished = AtomicBoolean()
        @Volatile var snapshot = Snapshot("TRANSITIONING")
            private set

        init {
            dc.registerObserver(this)
            thread(name = "paired-media") {
                try {
                    check(hello.await(15, TimeUnit.SECONDS) && !finished.get())
                    synchronized(pending) {
                        ready = true
                        if (initialVolume != 100) dc.sendText("vol $initialVolume")
                        if (initialMuted) dc.sendText("mute 1")
                        pending.forEach { dc.sendText(it) }
                        pending.clear()
                    }
                    val (resolvedUrl, isHls) = probeMediaFormat(url, samePhoneIp)
                    if (isHls) {
                        HlsRelay(http, dc, reads).run("DLNA", null, resolvedUrl, samePhoneIp, title)
                    } else {
                        RangeRelay(http, dc, reads).run("DLNA", null, resolvedUrl, samePhoneIp, title)
                    }
                } catch (e: Exception) {
                    if (!finished.get()) {
                        val reason = e.message?.takeIf { it.isNotBlank() && it.length <= 64 } ?: "媒体读取失败"
                        runCatching { dc.sendText("error $reason") }
                    }
                } finally {
                    close()
                    dc.unregisterObserver()
                    dc.close()
                    dc.dispose()
                }
            }
        }

        private fun probeMediaFormat(url: String, samePhoneIp: InetAddress): Pair<String, Boolean> {
            val (finalUrl, response) = http.fetchSafeMedia(url, 0L, 4095L, samePhoneIp)
            return response.use { resp ->
                val ct = resp.header("Content-Type").orEmpty().lowercase(Locale.ROOT)
                val pathLooksHls = finalUrl.encodedPath.endsWith(".m3u8", ignoreCase = true)
                val ctLooksHls = ct.contains("mpegurl") || ct.contains("x-mpegurl")
                val head = ByteArray(16)
                val n = resp.body!!.byteStream().read(head)
                val textHead = if (n > 0) String(head, 0, n, Charsets.UTF_8).trimStart() else ""
                val magicHls = textHead.startsWith("#EXTM3U")
                finalUrl.toString() to (pathLooksHls || ctLooksHls || magicHls)
            }
        }

        fun command(value: String) = synchronized(pending) {
            if (!finished.get()) {
                if (ready) dc.sendText(value)
                else if (pending.size < 16) pending.addLast(value)
            }
        }

        override fun onBufferedAmountChange(previousAmount: Long) = Unit
        override fun onStateChange() {
            if (dc.state() == DataChannel.State.CLOSED) close()
        }

        override fun onMessage(buffer: DataChannel.Buffer) {
            if (finished.get() || buffer.binary || buffer.data.remaining() > 96) return
            val msg = Charsets.UTF_8.decode(buffer.data).toString()
            when {
                msg == "hello 1" -> hello.countDown()
                msg.startsWith("read ") || msg.startsWith("seg ") -> reads.offer(msg)
                msg.startsWith("vol ") -> {
                    val fields = msg.split(' ')
                    if (fields.size == 3) {
                        val vol = fields[1].toIntOrNull()?.coerceIn(0, 100) ?: return
                        val mute = fields[2] == "1"
                        onAudioState(vol, mute)
                    }
                }
                msg.startsWith("state ") -> {
                    val fields = msg.split(' ')
                    if (fields.size != 4 || fields[1] !in setOf("PLAYING", "PAUSED_PLAYBACK", "STOPPED", "TRANSITIONING")) return
                    val duration = fields[3].toIntOrNull()?.takeIf { it in 0..86400 } ?: return
                    val pos = fields[2].toIntOrNull()?.takeIf { it in 0..duration } ?: return
                    snapshot = Snapshot(fields[1], pos, duration)
                }
            }
        }

        override fun close() {
            if (finished.compareAndSet(false, true)) {
                synchronized(pending) {
                    ready = false
                    pending.clear()
                }
                snapshot = Snapshot()
                hello.countDown()
                http.dispatcher.cancelAll()
                reads.clear()
                reads.offer("close")
            }
        }
    }
}
