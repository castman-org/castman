package com.niocast.daemon

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.MotionEvent
import com.niocast.protocol.CtrlCmd
import com.niocast.protocol.PacketProtocol
import com.niocast.protocol.PacketType
import org.json.JSONObject
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Privileged server process executed under UID 2000 (shell) via:
 *   CLASSPATH=<apk> app_process / com.niocast.daemon.CastDaemon
 *
 * Uses a bounded drop-oldest outbound queue per connected client so MediaCodec
 * encoders and command handling NEVER deadlock even if the main app pauses or
 * WebRTC experiences temporary congestion.
 */
object CastDaemon {

    private const val TAG = "CastDaemon"
    const val DAEMON_PORT = 27183
    private const val MAX_OUTBOUND_QUEUE = 28

    private val sessions = ConcurrentHashMap<String, VirtualDisplaySession>()
    private val touchDownTimes = ConcurrentHashMap<String, Long>()
    private val textInputExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-text-input").apply { isDaemon = true }
    }

    @Volatile
    private var currentBitrateBps = 2_000_000

    @Volatile
    private var currentMaxFps = 30

    private data class OutboundFrame(val packet: ByteArray, val isKey: Boolean)

    @JvmStatic
    fun main(args: Array<String>) {
        @Suppress("DEPRECATION")
        Looper.prepareMainLooper()
        Log.i(TAG, "Starting CastDaemon on 127.0.0.1:$DAEMON_PORT")

        val server = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), DAEMON_PORT), 5)
        }
        Log.i(TAG, "CastDaemon listening on 127.0.0.1:$DAEMON_PORT")

        while (true) {
            try {
                val client = server.accept()
                client.tcpNoDelay = true
                client.sendBufferSize = 256 * 1024
                handleClient(client)
            } catch (t: Throwable) {
                Log.e(TAG, "accept error: ${t.message}")
            }
        }
    }

    private fun handleClient(client: Socket) {
        Log.i(TAG, "Main app connected via loopback TCP")
        val input = client.inputStream
        val output = client.outputStream
        val parser = PacketProtocol.StreamParser()
        val clientAlive = AtomicBoolean(true)
        val outboundQueue = LinkedBlockingDeque<OutboundFrame>(MAX_OUTBOUND_QUEUE)

        val writerThread = Thread({
            try {
                while (clientAlive.get()) {
                    val item = outboundQueue.pollFirst(200, TimeUnit.MILLISECONDS) ?: continue
                    output.write(item.packet)
                }
            } catch (t: Throwable) {
                if (clientAlive.get()) {
                    Log.w(TAG, "writer thread ended: ${t.message}")
                }
                clientAlive.set(false)
            }
        }, "daemon-writer").apply {
            isDaemon = true
            start()
        }

        val enqueueFrame: (Int, ByteArray, Long) -> Unit = { pktType, data, ptsUs ->
            if (clientAlive.get()) {
                val isPriority = pktType == PacketType.AUDIO_OPUS || isIdrOrParamSet(data)
                val payload = ByteArray(8 + data.size)
                ByteBuffer.wrap(payload, 0, 8).order(ByteOrder.BIG_ENDIAN).putLong(ptsUs)
                System.arraycopy(data, 0, payload, 8, data.size)
                val packet = PacketProtocol.encodeInnerPacket(pktType, payload)

                if (outboundQueue.remainingCapacity() == 0) {
                    // Shed oldest non-priority video P-frame first so audio & IDR frames stay smooth
                    val iter = outboundQueue.iterator()
                    var dropped = false
                    while (iter.hasNext()) {
                        if (!iter.next().isKey) {
                            iter.remove()
                            dropped = true
                            break
                        }
                    }
                    if (!dropped) outboundQueue.pollFirst()
                }
                outboundQueue.offerLast(OutboundFrame(packet, isPriority))
            }
        }

        val audioCapture = AudioCaptureSession { opusBytes, ptsUs ->
            enqueueFrame(PacketType.AUDIO_OPUS, opusBytes, ptsUs)
        }
        audioCapture.start()

        val buf = ByteArray(16_384)
        try {
            while (clientAlive.get()) {
                val read = input.read(buf)
                if (read <= 0) break
                val packets = parser.push(buf.copyOf(read))
                for (pkt in packets) {
                    if (pkt.type == PacketType.CONTROL) {
                        val json = JSONObject(String(pkt.data, Charsets.UTF_8))
                        handleControlCommand(json, enqueueFrame, audioCapture)
                    }
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "client loop ended: ${t.message}")
        } finally {
            clientAlive.set(false)
            audioCapture.stop()
            writerThread.interrupt()
            outboundQueue.clear()
            sessions.values.forEach { it.stop() }
            sessions.clear()
            HiddenApi.setPhysicalScreenPower(true)
            try {
                client.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun handleControlCommand(
        cmd: JSONObject,
        enqueueFrame: (Int, ByteArray, Long) -> Unit,
        audioCapture: AudioCaptureSession,
    ) {
        when (cmd.optString("type")) {
            CtrlCmd.AUDIO_ROUTE -> {
                val target = cmd.optString("target", "web")
                if (target == "phone") {
                    Log.i(TAG, "Audio route -> phone speaker/Bluetooth (stopping REMOTE_SUBMIX)")
                    audioCapture.stop()
                } else {
                    Log.i(TAG, "Audio route -> web/car (starting REMOTE_SUBMIX)")
                    audioCapture.start()
                }
            }
            CtrlCmd.OPEN_APP -> {
                val displayName = cmd.optString("displayName", "display_0")
                val pkg = cmd.optString("packageName", "launcher")
                val width = cmd.optInt("width", 576).coerceIn(320, 1280)
                val height = cmd.optInt("height", 1280).coerceIn(320, 1920)
                val dpi = cmd.optInt("dpi", computeAdaptiveDpi(width, height))
                openDisplaySlot(displayName, pkg, width, height, dpi, enqueueFrame)
            }
            CtrlCmd.CLOSE_APP -> {
                val displayName = cmd.optString("displayName")
                sessions.remove(displayName)?.stop()
            }
            CtrlCmd.RESTART_APP -> {
                val displayName = cmd.optString("displayName", "display_0")
                val existing = sessions[displayName]
                val pkg = cmd.optString("packageName", existing?.packageName ?: "launcher")
                val (w, h) = existing?.getResolution() ?: Pair(576, 1280)
                openDisplaySlot(displayName, pkg, w, h, computeAdaptiveDpi(w, h), enqueueFrame)
            }
            CtrlCmd.DOUBLE_APP, CtrlCmd.DISPLAY_FULL -> {
                val displayName = cmd.optString("displayName", "display_0")
                val existing = sessions[displayName] ?: return
                val width = cmd.optInt("width", 1088).coerceIn(320, 1280)
                val height = cmd.optInt("height", 1280).coerceIn(320, 1920)
                val dpi = computeAdaptiveDpi(width, height)
                // Prefer in-place VirtualDisplay resize so the running app/video does NOT restart
                if (!existing.resize(width, height, dpi)) {
                    openDisplaySlot(displayName, existing.packageName, width, height, dpi, enqueueFrame)
                }
            }
            CtrlCmd.EVENT_DATA -> handleTouchEvent(cmd)
            CtrlCmd.KEY_CODE -> {
                val displayName = cmd.optString("displayName", "display_0")
                val keyCode = cmd.optInt("keycode", 0)
                val displayId = resolveTargetDisplayId(displayName)
                if (keyCode > 0 && displayId != null) {
                    HiddenApi.injectKeyCode(displayId, keyCode)
                }
            }
            CtrlCmd.INJECT_TEXT -> {
                val displayName = cmd.optString("displayName", "display_0")
                val text = cmd.optString("textString", "")
                val displayId = resolveTargetDisplayId(displayName)
                if (text.isNotEmpty() && displayId != null) {
                    textInputExecutor.execute {
                        HiddenApi.injectText(displayId, text)
                    }
                } else if (text.isNotEmpty()) {
                    Log.w(TAG, "Ignoring INJECT_TEXT for inactive slot [$displayName]")
                }
            }
            CtrlCmd.SCREEN_SWITCH -> {
                val screenOn = cmd.optBoolean("screenOn", true)
                HiddenApi.setPhysicalScreenPower(screenOn)
            }
            CtrlCmd.BITRATE_CONTROL -> {
                val bitrate = cmd.optInt("targetBitrateBps", currentBitrateBps)
                val fps = cmd.optInt("maxFps", currentMaxFps)
                val needIdr = cmd.optBoolean("requestKeyFrame", false)
                currentBitrateBps = bitrate
                currentMaxFps = fps
                val targetName = cmd.optString("displayName", "")
                if (targetName.isNotEmpty()) {
                    sessions[targetName]?.updateBitrate(bitrate, needIdr)
                } else {
                    sessions.values.forEach { it.updateBitrate(bitrate, needIdr) }
                }
            }
        }
    }

    internal fun resolveTargetDisplayId(
        displayName: String,
        activeDisplayIds: Map<String, Int> = sessions.mapValues { it.value.displayId },
    ): Int? {
        activeDisplayIds[displayName]?.let { return it }
        return if (displayName == "display_0") 0 else null
    }

    /**
     * Computes DPI so the short edge matches a standard modern flagship phone (~390dp),
     * preventing giant zoomed-in UI on 576x1280 virtual displays while keeping 2x/landscape crisp.
     */
    private fun computeAdaptiveDpi(width: Int, height: Int): Int {
        val shortEdge = minOf(width, height)
        return ((shortEdge * 160.0) / 390.0).toInt().coerceIn(160, 440)
    }

    private fun openDisplaySlot(
        displayName: String,
        pkg: String,
        width: Int,
        height: Int,
        dpi: Int,
        enqueueFrame: (Int, ByteArray, Long) -> Unit,
    ) {
        val slotIndex = when (displayName) {
            "display_0" -> PacketType.VIDEO_0
            "display_1" -> PacketType.VIDEO_1
            "display_2" -> PacketType.VIDEO_2
            else -> PacketType.VIDEO_0
        }
        sessions.remove(displayName)?.stop()

        val session = VirtualDisplaySession(
            slotIndex = slotIndex,
            displayName = displayName,
            packageName = pkg,
            width = width,
            height = height,
            dpi = dpi,
            initialBitrateBps = currentBitrateBps,
            maxFps = currentMaxFps,
            onEncodedFrame = enqueueFrame,
        )
        sessions[displayName] = session
        session.start()
    }

    private fun handleTouchEvent(cmd: JSONObject) {
        val displayName = cmd.optString("displayName", "display_0")
        val session = sessions[displayName] ?: return
        // Map touch coordinates onto the target display's TRUE logical resolution
        // (e.g. 1440x3200 for display 0, or exact VirtualDisplay size for display_1/2).
        val (targetW, targetH) = HiddenApi.getDisplayLogicalSize(session.displayId)
            ?: session.getResolution()
        val webW = cmd.optDouble("webWidth", targetW.toDouble()).coerceAtLeast(1.0)
        val webH = cmd.optDouble("webHeight", targetH.toDouble()).coerceAtLeast(1.0)
        val x = (cmd.optDouble("x", 0.0) * targetW / webW).toFloat().coerceIn(0f, targetW.toFloat() - 1f)
        val y = (cmd.optDouble("y", 0.0) * targetH / webH).toFloat().coerceIn(0f, targetH.toFloat() - 1f)
        val eventType = cmd.optString("event_type")

        when (eventType) {
            "touchstart" -> {
                val now = SystemClock.uptimeMillis()
                touchDownTimes[displayName] = now
                HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_DOWN, x, y, now, now)
            }
            "touchmove" -> {
                val down = touchDownTimes[displayName] ?: SystemClock.uptimeMillis()
                HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_MOVE, x, y, down)
            }
            "touchend" -> {
                val down = touchDownTimes.remove(displayName) ?: SystemClock.uptimeMillis()
                HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_UP, x, y, down)
            }
            "swipe", "pagescroll" -> {
                val x2 = (cmd.optDouble("x2", cmd.optDouble("x", 0.0)) * targetW / webW)
                    .toFloat().coerceIn(0f, targetW.toFloat() - 1f)
                val y2 = (cmd.optDouble("y2", cmd.optDouble("y", 0.0)) * targetH / webH)
                    .toFloat().coerceIn(0f, targetH.toFloat() - 1f)
                Thread {
                    val steps = if (eventType == "swipe") 8 else 12
                    val down = SystemClock.uptimeMillis()
                    HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_DOWN, x, y, down, down)
                    for (i in 1..steps) {
                        Thread.sleep(14)
                        val t = i.toFloat() / steps
                        val cx = x + (x2 - x) * t
                        val cy = y + (y2 - y) * t
                        HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_MOVE, cx, cy, down)
                    }
                    HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_UP, x2, y2, down)
                }.start()
            }
        }
    }

    private fun isIdrOrParamSet(data: ByteArray): Boolean {
        var i = 0
        while (i + 4 < data.size) {
            val startLen = when {
                data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 1.toByte() -> 3
                data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte() -> 4
                else -> 0
            }
            if (startLen > 0) {
                val nal = data[i + startLen].toInt() and 0x1F
                if (nal == 5 || nal == 7 || nal == 8) return true
                i += startLen
            } else {
                i++
            }
        }
        return false
    }
}
