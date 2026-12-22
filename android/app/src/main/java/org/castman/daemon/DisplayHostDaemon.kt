package org.castman.daemon

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.MotionEvent
import org.castman.protocol.LoopbackFlags
import org.castman.protocol.LoopbackStreamType
import org.castman.protocol.NcCmd
import org.castman.protocol.CastmanProtocol
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

/**
 * Priority dual-queue outbound scheduler for [DisplayHostDaemon]:
 * - Assigns per-slot 16-bit `videoSeq[slot]` and `audioSeq` BEFORE enqueueing.
 * - Drains `audioQueue` strictly before `controlQueue` and round-robin `videoQueues[0..2]`.
 * - On per-slot video overflow, purges queued P-frames for that slot, sets
 *   `slotAwaitingIdr[slot] = true` (skipping subsequent P-frames until IDR), increments
 *   `daemonDrops[slot]`, and invokes [onRequestKeyFrame] for that slot only.
 */
internal class DaemonOutboundScheduler(
    private val maxAudioQueue: Int = 16,
    private val maxVideoQueuePerSlot: Int = 16,
    private val onRequestKeyFrame: (slotIndex: Int) -> Unit,
    private val onDropWarning: ((slotIndex: Int, totalDrops: Long) -> Unit)? = null,
) {
    data class QueuedFrame(
        val streamType: Int,
        val flags: Int,
        val slotId: Int,
        val seq: Int,
        val ptsUs: Long,
        val payload: ByteArray,
    )

    data class DequeuedBatchItem(
        val frame: QueuedFrame,
        val shouldFlushAfter: Boolean,
    )

    private val lock = Object()
    private val audioQueue = ArrayDeque<QueuedFrame>(maxAudioQueue)
    private val controlQueue = ArrayDeque<QueuedFrame>(16)
    private val videoQueues = Array(3) { ArrayDeque<QueuedFrame>(maxVideoQueuePerSlot) }

    private val videoSeq = IntArray(3)
    private var audioSeq = 0
    private val slotAwaitingIdr = BooleanArray(3)
    private val daemonVideoDrops = LongArray(3)
    private var daemonAudioDrops = 0L
    private val lastDropLogMs = LongArray(3)
    private var nextVideoSlotCursor = 0
    @Volatile
    private var closed = false

    fun enqueueAudio(opus: ByteArray, ptsUs: Long, flags: Int) {
        synchronized(lock) {
            if (closed) return
            val seq = audioSeq
            audioSeq = (audioSeq + 1) and 0xFFFF
            if (audioQueue.size >= maxAudioQueue) {
                audioQueue.removeFirst()
                daemonAudioDrops++
            }
            audioQueue.addLast(
                QueuedFrame(
                    streamType = LoopbackStreamType.AUDIO_OPUS,
                    flags = flags,
                    slotId = 0,
                    seq = seq,
                    ptsUs = ptsUs,
                    payload = opus,
                ),
            )
            lock.notifyAll()
        }
    }

    fun enqueueControlOrTelemetry(streamType: Int, jsonBytes: ByteArray) {
        synchronized(lock) {
            if (closed) return
            if (controlQueue.size >= 32) {
                controlQueue.removeFirst()
            }
            controlQueue.addLast(
                QueuedFrame(
                    streamType = streamType,
                    flags = LoopbackFlags.NONE,
                    slotId = 0,
                    seq = 0,
                    ptsUs = System.nanoTime() / 1_000L,
                    payload = jsonBytes,
                ),
            )
            lock.notifyAll()
        }
    }

    fun enqueueVideo(slotIndex: Int, h264: ByteArray, ptsUs: Long, flags: Int) {
        if (slotIndex !in 0..2) return
        val isKey = (flags and LoopbackFlags.KEYFRAME) != 0
        val isConfig = (flags and LoopbackFlags.CODEC_CONFIG) != 0
        var requestIdrSlot = -1
        var warnDrops = -1L

        synchronized(lock) {
            if (closed) return
            val seq = videoSeq[slotIndex]
            videoSeq[slotIndex] = (seq + 1) and 0xFFFF

            if (slotAwaitingIdr[slotIndex]) {
                if (isKey) {
                    slotAwaitingIdr[slotIndex] = false
                } else if (!isConfig) {
                    daemonVideoDrops[slotIndex]++
                    return
                }
            }

            val q = videoQueues[slotIndex]
            if (q.size >= maxVideoQueuePerSlot) {
                var purged = 0
                val iter = q.iterator()
                while (iter.hasNext()) {
                    val existing = iter.next()
                    val existingImportant = (existing.flags and (LoopbackFlags.KEYFRAME or LoopbackFlags.CODEC_CONFIG)) != 0
                    if (!existingImportant) {
                        iter.remove()
                        purged++
                    }
                }
                if (purged > 0) {
                    daemonVideoDrops[slotIndex] += purged.toLong()
                }
                if (q.size >= maxVideoQueuePerSlot) {
                    q.removeFirst()
                    daemonVideoDrops[slotIndex]++
                }

                if (!isKey && !isConfig) {
                    slotAwaitingIdr[slotIndex] = true
                    daemonVideoDrops[slotIndex]++
                    requestIdrSlot = slotIndex
                    val now = System.currentTimeMillis()
                    if (now - lastDropLogMs[slotIndex] >= 2_000L) {
                        lastDropLogMs[slotIndex] = now
                        warnDrops = daemonVideoDrops[slotIndex]
                    }
                } else {
                    if (isKey) {
                        slotAwaitingIdr[slotIndex] = false
                    }
                    q.addLast(
                        QueuedFrame(
                            streamType = slotIndex,
                            flags = flags,
                            slotId = slotIndex,
                            seq = seq,
                            ptsUs = ptsUs,
                            payload = h264,
                        ),
                    )
                    lock.notifyAll()
                }
            } else {
                q.addLast(
                    QueuedFrame(
                        streamType = slotIndex,
                        flags = flags,
                        slotId = slotIndex,
                        seq = seq,
                        ptsUs = ptsUs,
                        payload = h264,
                    ),
                )
                lock.notifyAll()
            }
        }

        if (warnDrops >= 0L) {
            onDropWarning?.invoke(slotIndex, warnDrops)
        }
        if (requestIdrSlot >= 0) {
            onRequestKeyFrame(requestIdrSlot)
        }
    }

    fun resetSlotState(slotIndex: Int) {
        if (slotIndex !in 0..2) return
        synchronized(lock) {
            videoQueues[slotIndex].clear()
            slotAwaitingIdr[slotIndex] = false
        }
    }

    fun isSlotAwaitingIdr(slotIndex: Int): Boolean {
        if (slotIndex !in 0..2) return false
        synchronized(lock) {
            return slotAwaitingIdr[slotIndex]
        }
    }

    fun snapshotVideoDrops(slotIndex: Int): Long {
        if (slotIndex !in 0..2) return 0L
        synchronized(lock) {
            return daemonVideoDrops[slotIndex]
        }
    }

    fun snapshotAudioDrops(): Long {
        synchronized(lock) {
            return daemonAudioDrops
        }
    }

    /**
     * Blocks up to [timeoutMs] for the next highest-priority frame.
     * Priority: `audioQueue` > `controlQueue` > round-robin `videoQueues[0..2]`.
     */
    fun takeNext(timeoutMs: Long = 200L): DequeuedBatchItem? {
        synchronized(lock) {
            if (!hasAnyLocked() && !closed) {
                try {
                    lock.wait(timeoutMs)
                } catch (_: InterruptedException) {
                    return null
                }
            }
            if (closed) return null

            val frame = when {
                audioQueue.isNotEmpty() -> audioQueue.removeFirst()
                controlQueue.isNotEmpty() -> controlQueue.removeFirst()
                else -> pollNextVideoLocked()
            } ?: return null

            val isUrgentSingle = frame.streamType == LoopbackStreamType.AUDIO_OPUS && audioQueue.isEmpty()
            val flushAfter = !hasAnyLocked() || isUrgentSingle ||
                frame.streamType == LoopbackStreamType.CONTROL_JSON ||
                frame.streamType == LoopbackStreamType.DAEMON_DIAGNOSTIC ||
                frame.streamType == LoopbackStreamType.DAEMON_TELEMETRY
            return DequeuedBatchItem(frame, flushAfter)
        }
    }

    fun close() {
        synchronized(lock) {
            closed = true
            audioQueue.clear()
            controlQueue.clear()
            for (q in videoQueues) q.clear()
            lock.notifyAll()
        }
    }

    private fun hasAnyLocked(): Boolean {
        return audioQueue.isNotEmpty() ||
            controlQueue.isNotEmpty() ||
            videoQueues[0].isNotEmpty() ||
            videoQueues[1].isNotEmpty() ||
            videoQueues[2].isNotEmpty()
    }

    private fun pollNextVideoLocked(): QueuedFrame? {
        for (i in 0 until 3) {
            val idx = (nextVideoSlotCursor + i) % 3
            val q = videoQueues[idx]
            if (q.isNotEmpty()) {
                nextVideoSlotCursor = (idx + 1) % 3
                return q.removeFirst()
            }
        }
        return null
    }
}

internal class OrientationTransitionTracker {
    private val lastObservedLandscape = ConcurrentHashMap<String, Boolean>()

    fun recordAndDetectChange(
        stageId: String,
        requestedLandscape: Boolean?,
        currentDisplayLandscape: Boolean,
    ): Boolean? {
        if (requestedLandscape == null) return null
        val prev = lastObservedLandscape[stageId]
        lastObservedLandscape[stageId] = requestedLandscape
        if (prev == requestedLandscape) return null
        if (requestedLandscape == currentDisplayLandscape) return null
        return requestedLandscape
    }

    fun syncCurrentOrientation(stageId: String, landscape: Boolean) {
        lastObservedLandscape[stageId] = landscape
    }

    fun clear(stageId: String) {
        lastObservedLandscape.remove(stageId)
    }

    fun clearAll() {
        lastObservedLandscape.clear()
    }
}

/**
 * Privileged display host daemon executed under UID 2000 (shell) via:
 *   CLASSPATH=<apk> app_process / org.castman.daemon.DisplayHostDaemon
 */
object DisplayHostDaemon {

    private const val TAG = "DisplayHostDaemon"
    const val DAEMON_PORT = 39482
    private const val APP_PACKAGE_NAME = org.castman.BuildConfig.APPLICATION_ID
    private const val NOTIFICATION_LISTENER_COMPONENT =
        "$APP_PACKAGE_NAME/org.castman.service.CastNotificationListenerService"
    private const val DEFAULT_BITRATE_BPS = 5_000_000
    private const val DEFAULT_MAX_FPS = 60
    private const val DISPLAY_ZERO_SIZE_CACHE_TTL_MS = 2_000L
    private const val TELEMETRY_INTERVAL_MS = 1_000L

    private data class CachedDisplaySize(
        val width: Int,
        val height: Int,
        val fetchedAtMs: Long,
    )

    private val sessions = ConcurrentHashMap<String, VirtualDisplaySession>()
    private val orientationTracker = OrientationTransitionTracker()
    private val touchDownTimes = ConcurrentHashMap<String, Long>()
    private val displaySizeCache = ConcurrentHashMap<Int, CachedDisplaySize>()

    private val textInputExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-text-input").apply { isDaemon = true }
    }
    private val gestureExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-gesture").apply { isDaemon = true }
    }
    private val appKeepAliveExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "daemon-app-keepalive").apply { isDaemon = true }
    }
    private val telemetryExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "daemon-telemetry").apply { isDaemon = true }
    }
    private val daemonManagedWhitelistPackages = ConcurrentHashMap.newKeySet<String>()
    private val preExistingWhitelistPackages = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var activeGestureCancel: AtomicBoolean? = null
    @Volatile
    private var activeGestureFuture: Future<*>? = null

    @Volatile
    private var currentBitrateBps = DEFAULT_BITRATE_BPS

    @Volatile
    private var currentMaxFps = DEFAULT_MAX_FPS

    @Volatile
    private var shutdownRequested = false

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var touchAccepted: Boolean? = null
    private var screenLock: android.os.PowerManager.WakeLock? = null
    private val panel = PanelLease(
        now = SystemClock::elapsedRealtime,
        acquire = {
            screenLock = HiddenApi.acquireShellScreenDimWakeLock(wakeIfAsleep = false)
            screenLock?.isHeld == true
        },
        power = HiddenApi::setPhysicalScreenPower,
        release = {
            HiddenApi.releaseShellWakeLock(screenLock)
            screenLock = null
        },
    )

    private fun sendPowerAck(scheduler: DaemonOutboundScheduler, poweredOn: Boolean, applied: Boolean) {
        val ack = JSONObject().apply {
            put("cmd", NcCmd.DEVICE_SCREEN_POWER_ACK)
            put("poweredOn", poweredOn)
            put("applied", applied)
        }
        scheduler.enqueueControlOrTelemetry(
            LoopbackStreamType.CONTROL_JSON,
            ack.toString().toByteArray(Charsets.UTF_8),
        )
    }

    @JvmStatic
    fun main(args: Array<String>) {
        @Suppress("DEPRECATION")
        Looper.prepareMainLooper()
        Log.i(TAG, "Starting DisplayHostDaemon on 127.0.0.1:$DAEMON_PORT")
        runCatching {
            Runtime.getRuntime().addShutdownHook(
                Thread({
                    panel.restore()
                    releaseAllManagedPackageProtectionsSync()
                }, "daemon-screen-restore-hook"),
            )
        }

        // Best-effort UID-2000 Doze whitelist & notification listener auto-grant for the companion app
        runCatching { HiddenApi.addPowerSaveWhitelistApp(APP_PACKAGE_NAME) }
        runCatching { HiddenApi.addPowerSaveWhitelistApp("com.android.shell") }
        runCatching { HiddenApi.allowNotificationListener(NOTIFICATION_LISTENER_COMPONENT) }

        val server = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), DAEMON_PORT), 5)
        }
        serverSocket = server
        Log.i(TAG, "DisplayHostDaemon listening on 127.0.0.1:$DAEMON_PORT")

        while (!shutdownRequested) {
            try {
                val client = server.accept()
                client.tcpNoDelay = true
                client.sendBufferSize = 512 * 1024
                client.receiveBufferSize = 128 * 1024
                handleClient(client)
            } catch (t: Throwable) {
                if (!shutdownRequested) {
                    Log.e(TAG, "accept error: ${t.message}")
                }
            }
        }
        runCatching { server.close() }
        Log.i(TAG, "DisplayHostDaemon exiting cleanly on shutdown request")
        System.exit(0)
    }

    private fun handleClient(client: Socket) {
        Log.i(TAG, "Session service connected via loopback TCP")
        runCatching { HiddenApi.addPowerSaveWhitelistApp(APP_PACKAGE_NAME) }
        runCatching { HiddenApi.addPowerSaveWhitelistApp("com.android.shell") }
        runCatching { HiddenApi.allowNotificationListener(NOTIFICATION_LISTENER_COMPONENT) }
        val shellWakeLock = runCatching {
            HiddenApi.acquireShellPartialWakeLock("castman:daemon_wakelock")
        }.getOrNull()

        touchAccepted = null
        val clientAlive = AtomicBoolean(true)
        val bufferedOut = BufferedOutputStream(client.outputStream, 65_536)
        val dataIn = DataInputStream(BufferedInputStream(client.inputStream, 65_536))

        val scheduler = DaemonOutboundScheduler(
            maxAudioQueue = 16,
            maxVideoQueuePerSlot = 16,
            onRequestKeyFrame = { slotIndex ->
                val stageId = CastmanProtocol.slotIndexToStageId(slotIndex)
                sessions[stageId]?.requestKeyFrame()
            },
            onDropWarning = { slotIndex, totalDrops ->
                Log.w(TAG, "Video slot $slotIndex queue overflow; awaiting IDR (daemonDrops=$totalDrops)")
            },
        )

        val writerThread = Thread({
            val headerBuf = ByteArray(CastmanProtocol.LOOPBACK_HEADER_SIZE)
            try {
                while (clientAlive.get()) {
                    val item = scheduler.takeNext(200L) ?: continue
                    val f = item.frame
                    CastmanProtocol.writeLoopbackHeader(
                        out = headerBuf,
                        streamType = f.streamType,
                        flags = f.flags,
                        slotId = f.slotId,
                        seq = f.seq,
                        ptsUs = f.ptsUs,
                        payloadLen = f.payload.size,
                    )
                    bufferedOut.write(headerBuf, 0, CastmanProtocol.LOOPBACK_HEADER_SIZE)
                    if (f.payload.isNotEmpty()) {
                        bufferedOut.write(f.payload)
                    }
                    if (item.shouldFlushAfter) {
                        bufferedOut.flush()
                    }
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

        val audioCapture = AudioCaptureSession { opusBytes, ptsUs, flags ->
            if (clientAlive.get()) {
                scheduler.enqueueAudio(opusBytes, ptsUs, flags)
            }
        }
        val audioRoute = CastAudioRoute(audioCapture::start, audioCapture::stop)
        fun hasVisibleDisplay() = sessions.values.any { it.hasVisibleDisplay() }

        val lastTelemetryMs = AtomicLong(SystemClock.elapsedRealtime())
        // The daemon's main looper is prepared but does not loop. Deliver callbacks on a
        // dedicated handler and coalesce display changes before querying activity requests.
        val orientationDirty = AtomicBoolean(false)
        val displayThread = android.os.HandlerThread("display-events").apply { start() }
        val listener = object : android.hardware.display.DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) = onDisplayChanged(displayId)
            override fun onDisplayRemoved(displayId: Int) = Unit
            override fun onDisplayChanged(displayId: Int) {
                if (sessions.values.any { it.displayId == displayId }) orientationDirty.set(true)
            }
        }
        val manager = runCatching {
            HiddenApi.getShellContext()?.getSystemService(android.hardware.display.DisplayManager::class.java)
                ?.also { it.registerDisplayListener(listener, android.os.Handler(displayThread.looper)) }
        }.getOrNull()
        var lastOrientationMs = 0L
        var lastAppKeepAliveMs = 0L
        var previouslyActive = false
        val telemetryTask: ScheduledFuture<*> = telemetryExecutor.scheduleAtFixedRate({
            if (!clientAlive.get()) return@scheduleAtFixedRate
            try {
                val now = SystemClock.elapsedRealtime()
                panel.expire()?.let { sendPowerAck(scheduler, true, it) }
                val active = sessions.values.any { !it.hidden }
                if (!active && !previouslyActive && now - lastTelemetryMs.get() < 4_900L) {
                    return@scheduleAtFixedRate
                }
                val elapsed = (now - lastTelemetryMs.getAndSet(now)).coerceAtLeast(100L)
                val payload = buildDaemonTelemetryJson(elapsed, scheduler, audioCapture)
                scheduler.enqueueControlOrTelemetry(
                    LoopbackStreamType.DAEMON_TELEMETRY,
                    payload.toString().toByteArray(Charsets.UTF_8),
                )
                // Fixed rotation can suppress display events for app orientation requests.
                // Keep one shared, low-rate fallback even on devices with a working listener.
                if (active && (orientationDirty.getAndSet(false) || !previouslyActive ||
                        now - lastOrientationMs >= 10_000L)) {
                    lastOrientationMs = now
                    checkVirtualDisplayOrientations(scheduler)
                }
                if (active && now - lastAppKeepAliveMs >= 20_000L) {
                    lastAppKeepAliveMs = now
                    sessions.values
                        .asSequence()
                        .filter { !it.hidden }
                        .map { it.packageName }
                        .distinct()
                        .forEach { protectActiveCastPackageAsync(it) }
                }
                previouslyActive = active
            } catch (t: Throwable) {
                Log.w(TAG, "telemetry emit failed: ${t.message}")
            }
        }, TELEMETRY_INTERVAL_MS, TELEMETRY_INTERVAL_MS, TimeUnit.MILLISECONDS)

        val readHeaderBuf = ByteArray(CastmanProtocol.LOOPBACK_HEADER_SIZE)
        try {
            while (clientAlive.get()) {
                val frame = CastmanProtocol.readLoopbackFrame(dataIn, readHeaderBuf) ?: break
                if (frame.header.streamType == LoopbackStreamType.CONTROL_JSON) {
                    val json = JSONObject(String(frame.payload, Charsets.UTF_8))
                    if (json.optString("cmd") == NcCmd.DAEMON_SHUTDOWN) {
                        Log.i(TAG, "Received daemon.shutdown; terminating DisplayHostDaemon")
                        shutdownRequested = true
                        clientAlive.set(false)
                        runCatching { serverSocket?.close() }
                        break
                    }
                    val command = json.optString("cmd")
                    if (command == NcCmd.AUDIO_OUTPUT) {
                        audioRoute.sync(hasVisibleDisplay(), json.optString("route") == "car")
                        continue
                    }
                    handleControlCommand(json, scheduler)
                    when (command) {
                        NcCmd.SURFACE_OPEN, NcCmd.SURFACE_RELAUNCH,
                        NcCmd.SURFACE_LAYOUT, NcCmd.SURFACE_FULLSCREEN, NcCmd.SURFACE_ORIENTATION,
                        NcCmd.SURFACE_CLOSE, NcCmd.SLOT_VISIBILITY -> audioRoute.sync(hasVisibleDisplay())
                    }
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "client loop ended: ${t.message}")
        } finally {
            clientAlive.set(false)
            telemetryTask.cancel(false)
            CloseMedia.restoreAll()
            // Restore before codec drains or OEM cleanup can block.
            panel.restore()
            runCatching { manager?.unregisterDisplayListener(listener) }
            displayThread.quitSafely()
            audioCapture.stop()
            scheduler.close()
            writerThread.interrupt()
            runCatching { writerThread.join(200) }
            cancelActiveGesture()
            sessions.values.forEach { it.stop() }
            sessions.clear()
            orientationTracker.clearAll()
            displaySizeCache.clear()
            touchDownTimes.clear()
            releaseAllManagedPackageProtectionsSync()
            panel.restore() // one retry on hardware failure
            HiddenApi.releaseShellWakeLock(shellWakeLock)
            runCatching { client.close() }
        }
    }

    private val taskProbe = Executors.newSingleThreadExecutor { r -> Thread(r, "cast-task-diagnostics").apply { isDaemon = true } }
    private val probing = AtomicBoolean(false)
    private var nextProbeMs = 0L
    @Volatile private var taskStates = emptyMap<VirtualDisplaySession, String>()

    private fun buildDaemonTelemetryJson(
        elapsedMs: Long,
        scheduler: DaemonOutboundScheduler,
        audioCapture: AudioCaptureSession,
    ): JSONObject {
        val now = SystemClock.elapsedRealtime()
        if (now >= nextProbeMs && probing.compareAndSet(false, true)) {
            nextProbeMs = now + 5000
            val targets = sessions.values.filter { !it.hidden && it.displayId > 0 }
            taskProbe.execute {
                try {
                    taskStates = if (targets.isEmpty()) emptyMap() else
                        runCatching { HiddenApi.castTaskStates(targets) }.getOrDefault(emptyMap())
                } finally {
                    probing.set(false)
                }
            }
        }
        val slotsArr = JSONArray()
        for (slotIdx in 0 until 3) {
            val stageId = CastmanProtocol.slotIndexToStageId(slotIdx)
            val session = sessions[stageId]
            val enc = session?.consumeEncodeTelemetry(elapsedMs)
            slotsArr.put(
                JSONObject().apply {
                    put("slot", slotIdx)
                    put("active", session != null && !session.hidden)
                    if (session != null) {
                        put("displayId", session.displayId)
                        put("displayState", session.displayState())
                        put("task", taskStates[session] ?: "unknown")
                        put("lastEncodedMs", session.lastEncodedMs)
                        put("lastBeyondRepeatsMs", session.lastBeyondRepeatsMs)
                    }
                    put("encodeFps", ((enc?.encodeFps ?: 0.0) * 10.0).roundToInt() / 10.0)
                    put("encodeBitrateBps", enc?.encodeBitrateBps ?: 0L)
                    put("daemonDrops", scheduler.snapshotVideoDrops(slotIdx))
                },
            )
        }
        val audioStats = audioCapture.snapshotStats()
        val audioObj = JSONObject().apply {
            put("captured", audioStats.captured)
            put("silenceSkipped", audioStats.silenceSkipped)
            put("dropped", audioStats.dropped + scheduler.snapshotAudioDrops())
            if (!audioStats.unsupportedReason.isNullOrBlank()) {
                put("unsupportedReason", audioStats.unsupportedReason)
            }
        }
        return JSONObject().apply {
            touchAccepted?.let { put("touchAccepted", it) }
            put("slots", slotsArr)
            put("audio", audioObj)
        }
    }

    private fun handleControlCommand(
        cmd: JSONObject,
        scheduler: DaemonOutboundScheduler,
    ) {
        when (cmd.optString("cmd")) {
            NcCmd.SLOT_VISIBILITY -> {
                val stage = cmd.optString("stageId")
                val visible = cmd.optBoolean("visible", true)
                val session = sessions[stage] ?: return
                session.setVisibility(visible, cmd.optString("policy") == "deep")
                if (!visible) {
                    scheduler.resetSlotState(session.slotIndex)
                } else {
                    protectActiveCastPackageAsync(session.packageName)
                }
            }
            NcCmd.SURFACE_OPEN -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val pkg = cmd.optString("packageName", CastmanProtocol.HOME_SCREEN_TARGET)
                val width = cmd.optInt("width", 576).coerceIn(320, 1280)
                val height = cmd.optInt("height", 1280).coerceIn(320, 1920)
                val largeScreen = cmd.optBoolean("largeScreen", false)
                val dpi = cmd.optInt("dpi", computeAdaptiveDpi(width, height, largeScreen))
                val targetBitrate = if (cmd.has("targetBitrateBps")) {
                    cmd.optInt("targetBitrateBps", currentBitrateBps)
                        .coerceIn(VirtualDisplaySession.MIN_BITRATE_BPS, VirtualDisplaySession.MAX_BITRATE_BPS)
                } else {
                    currentBitrateBps
                }
                val maxFps = if (cmd.has("maxFps")) {
                    cmd.optInt("maxFps", currentMaxFps)
                        .coerceIn(VirtualDisplaySession.MIN_FPS, VirtualDisplaySession.MAX_FPS)
                } else {
                    currentMaxFps
                }
                openDisplaySlot(
                    stageId, pkg, width, height, dpi, targetBitrate, maxFps, scheduler,
                    largeScreen, cmd.optString("uiMode") == "car",
                )
            }
            NcCmd.SURFACE_CLOSE -> {
                val stageId = cmd.optString("stageId")
                val removed = sessions.remove(stageId)
                if (removed != null && sessions.isEmpty()) {
                    touchAccepted = null
                    panel.restore()?.let { sendPowerAck(scheduler, true, it) }
                }
                orientationTracker.clear(stageId)
                if (removed != null) {
                    invalidateDisplaySizeCache(removed.displayId)
                    scheduler.resetSlotState(removed.slotIndex)
                    if (sessions.values.none { it.packageName == removed.packageName }) {
                        CloseMedia.pause(removed.packageName, telemetryExecutor)
                    }
                    removed.stop()
                    releaseCastPackageProtectionIfUnusedAsync(removed.packageName)
                }
            }
            NcCmd.SURFACE_RELAUNCH -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val existing = sessions[stageId]
                val pkg = cmd.optString("packageName", existing?.packageName ?: CastmanProtocol.HOME_SCREEN_TARGET)
                val (w, h) = existing?.getResolution() ?: Pair(576, 1280)
                val bitrate = existing?.getCurrentBitrateBps() ?: currentBitrateBps
                val fps = existing?.getTargetMaxFps() ?: currentMaxFps
                val largeScreen = if (cmd.has("largeScreen")) {
                    cmd.optBoolean("largeScreen", existing?.isLargeScreen() ?: false)
                } else {
                    existing?.isLargeScreen() ?: false
                }
                openDisplaySlot(
                    stageId,
                    pkg,
                    w,
                    h,
                    computeAdaptiveDpi(w, h, largeScreen),
                    bitrate,
                    fps,
                    scheduler,
                    largeScreen,
                    cmd.optString("uiMode") == "car",
                )
            }
            NcCmd.SURFACE_LAYOUT, NcCmd.SURFACE_FULLSCREEN -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val existing = sessions[stageId] ?: return
                val (curW, curH) = existing.getResolution()
                val width = cmd.optInt("width", curW).coerceIn(320, 1280)
                val height = cmd.optInt("height", curH).coerceIn(320, 1920)
                val hasLargeScreen = cmd.has("largeScreen")
                val reqLargeScreen = if (hasLargeScreen) {
                    cmd.optBoolean("largeScreen", existing.isLargeScreen())
                } else {
                    existing.isLargeScreen()
                }
                val dpi = cmd.optInt("dpi", computeAdaptiveDpi(width, height, reqLargeScreen))
                val hasBitrate = cmd.has("targetBitrateBps")
                val hasFps = cmd.has("maxFps")
                val reqBitrate = if (hasBitrate) {
                    cmd.optInt("targetBitrateBps", existing.getCurrentBitrateBps())
                } else {
                    existing.getCurrentBitrateBps()
                }
                val reqFps = if (hasFps) {
                    cmd.optInt("maxFps", existing.getTargetMaxFps())
                } else {
                    existing.getTargetMaxFps()
                }
                invalidateDisplaySizeCache(existing.displayId)
                if (existing.resize(
                        newWidth = width,
                        newHeight = height,
                        newDpi = dpi,
                        newBitrateBps = if (hasBitrate) reqBitrate else null,
                        newMaxFps = if (hasFps) reqFps else null,
                        newLargeScreen = if (hasLargeScreen) reqLargeScreen else null,
                    )
                ) {
                    invalidateDisplaySizeCache(existing.displayId)
                } else {
                    openDisplaySlot(
                        stageId,
                        existing.packageName,
                        width,
                        height,
                        dpi,
                        reqBitrate,
                        reqFps,
                        scheduler,
                        reqLargeScreen,
                        existing.carUi,
                    )
                }
            }
            NcCmd.SURFACE_ORIENTATION -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val existing = sessions[stageId] ?: return
                val landscape = cmd.optBoolean("landscape", false)
                orientationTracker.syncCurrentOrientation(stageId, landscape)
                val (curW, curH) = existing.getResolution()
                val needSwap = (landscape && curW < curH) || (!landscape && curW > curH)
                if (needSwap) {
                    val newW = curH.coerceIn(320, 1280)
                    val newH = curW.coerceIn(320, 1920)
                    val largeScreen = existing.isLargeScreen()
                    val dpi = computeAdaptiveDpi(newW, newH, largeScreen)
                    invalidateDisplaySizeCache(existing.displayId)
                    if (!existing.resize(newW, newH, dpi)) {
                        openDisplaySlot(
                            stageId,
                            existing.packageName,
                            newW,
                            newH,
                            dpi,
                            existing.getCurrentBitrateBps(),
                            existing.getTargetMaxFps(),
                            scheduler,
                            largeScreen,
                            existing.carUi,
                        )
                    } else {
                        invalidateDisplaySizeCache(existing.displayId)
                    }
                }
            }
            NcCmd.INPUT_POINTER -> handlePointerEvent(cmd)
            NcCmd.INPUT_KEY -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val keyCode = cmd.optInt("keyCode", 0)
                val displayId = resolveTargetDisplayId(stageId)
                if (keyCode > 0 && displayId != null) {
                    HiddenApi.injectKeyCode(displayId, keyCode)
                }
            }
            NcCmd.INPUT_TEXT -> {
                val stageId = cmd.optString("stageId", "stage-0")
                val text = cmd.optString("text", "")
                val displayId = resolveTargetDisplayId(stageId)
                if (text.isNotEmpty() && displayId != null) {
                    textInputExecutor.execute {
                        HiddenApi.injectText(displayId, text)
                    }
                } else if (text.isNotEmpty()) {
                    Log.w(TAG, "Ignoring input.text for inactive stage [$stageId]")
                }
            }
            NcCmd.DAEMON_PANEL_RENEW -> panel.renew()
            NcCmd.DEVICE_SCREEN_POWER -> {
                val on = cmd.optBoolean("poweredOn", true)
                val applied = if (on) {
                    panel.restore() ?: true
                } else {
                    val active = sessions.values.any {
                        !it.hidden && (it.displayId > 0 || it.packageName == CastmanProtocol.HOME_SCREEN_TARGET)
                    }
                    panel.blank(active, active && HiddenApi.isInteractive())
                }
                sendPowerAck(scheduler, on, applied)
            }
            NcCmd.STREAM_QUALITY -> handleStreamQuality(cmd)
        }
    }

    private fun handleStreamQuality(cmd: JSONObject) {
        val slotsArr = cmd.optJSONArray("slots")
        if (slotsArr != null && slotsArr.length() > 0) {
            for (i in 0 until slotsArr.length()) {
                val entry = slotsArr.optJSONObject(i) ?: continue
                val stageId = entry.optString("stageId", "")
                if (stageId.isBlank()) continue
                val session = sessions[stageId] ?: continue
                val bitrate = entry.optInt("bitrateBps", session.getCurrentBitrateBps())
                val fps = entry.optInt("maxFps", session.getTargetMaxFps())
                session.updateEncoderConfig(bitrate, fps, requestIdr = false,
                    staticContent = entry.optBoolean("staticContent", false))
            }
        }

        val targetStage = cmd.optString("stageId", "")
        val hasBitrate = cmd.has("bitrateBps")
        val hasFps = cmd.has("maxFps")
        val needIdr = cmd.optBoolean("requestKeyFrame", false)

        if (targetStage.isNotBlank()) {
            val session = sessions[targetStage] ?: return
            if (hasBitrate || hasFps) {
                val bitrate = cmd.optInt("bitrateBps", session.getCurrentBitrateBps())
                val fps = cmd.optInt("maxFps", session.getTargetMaxFps())
                session.updateEncoderConfig(bitrate, fps, requestIdr = needIdr)
            } else if (needIdr) {
                session.requestKeyFrame()
            }
            return
        }

        if (hasBitrate) {
            currentBitrateBps = cmd.optInt("bitrateBps", currentBitrateBps)
                .coerceIn(VirtualDisplaySession.MIN_BITRATE_BPS, VirtualDisplaySession.MAX_BITRATE_BPS)
        }
        if (hasFps) {
            currentMaxFps = cmd.optInt("maxFps", currentMaxFps)
                .coerceIn(VirtualDisplaySession.MIN_FPS, VirtualDisplaySession.MAX_FPS)
        }

        if (slotsArr == null || slotsArr.length() == 0) {
            if (hasBitrate || hasFps) {
                sessions.values.forEach {
                    it.updateEncoderConfig(currentBitrateBps, currentMaxFps, requestIdr = needIdr)
                }
            } else if (needIdr) {
                sessions.values.forEach { it.requestKeyFrame() }
            }
        }
    }

    internal fun resolveTargetDisplayId(
        stageId: String,
        activeDisplayIds: Map<String, Int> = sessions.filterValues {
            it.displayId > 0 || it.packageName == CastmanProtocol.HOME_SCREEN_TARGET
        }.mapValues { it.value.displayId },
    ): Int? = activeDisplayIds[stageId]

    private fun computeAdaptiveDpi(
        width: Int,
        height: Int,
        largeScreen: Boolean = false,
    ): Int {
        val shortEdge = minOf(width, height)
        val targetSwDp = if (largeScreen) 620.0 else 390.0
        return ((shortEdge * 160.0) / targetSwDp).toInt().coerceIn(160, 440)
    }

    private fun openDisplaySlot(
        stageId: String,
        pkg: String,
        width: Int,
        height: Int,
        dpi: Int,
        bitrateBps: Int,
        maxFps: Int,
        scheduler: DaemonOutboundScheduler,
        largeScreen: Boolean = false,
        carUi: Boolean = false,
    ) {
        val slotIndex = CastmanProtocol.stageIdToSlotIndex(stageId)
        CloseMedia.restore(pkg)
        orientationTracker.syncCurrentOrientation(stageId, width > height)
        val old = sessions.remove(stageId)
        val oldPkg = old?.packageName
        if (old != null) {
            invalidateDisplaySizeCache(old.displayId)
            old.stop()
        }
        scheduler.resetSlotState(slotIndex)

        val session = VirtualDisplaySession(
            slotIndex = slotIndex,
            stageId = stageId,
            packageName = pkg,
            width = width,
            height = height,
            dpi = dpi,
            initialBitrateBps = bitrateBps,
            initialMaxFps = maxFps,
            initialLargeScreen = largeScreen,
            carUi = carUi && org.castman.apps.CarUi.entry(pkg) != null,
            onCarFallback = {
                val event = JSONObject().put("cmd", NcCmd.SURFACE_UI_FALLBACK)
                    .put("stageId", stageId).put("packageName", pkg)
                scheduler.enqueueControlOrTelemetry(LoopbackStreamType.CONTROL_JSON, event.toString().toByteArray())
            },
            onDiagnostic = { message ->
                val event = JSONObject().put("stageId", stageId).put("packageName", pkg)
                    .put("message", message.take(400))
                scheduler.enqueueControlOrTelemetry(
                    LoopbackStreamType.DAEMON_DIAGNOSTIC, event.toString().toByteArray(),
                )
            },
            onEncodedFrame = { slot, h264, ptsUs, flags ->
                scheduler.enqueueVideo(slot, h264, ptsUs, flags)
            },
        )
        sessions[stageId] = session
        if (oldPkg != null && oldPkg != pkg) {
            releaseCastPackageProtectionIfUnusedAsync(oldPkg)
        }
        protectActiveCastPackageAsync(pkg)
        session.start()
        if (old?.hidden == true && old.packageName == pkg) {
            session.setVisibility(false, old.isDeeplySuspended())
        }
        invalidateDisplaySizeCache(session.displayId)
    }

    private fun isUserCastAppPackage(pkg: String?): Boolean {
        return !pkg.isNullOrBlank() &&
            pkg != CastmanProtocol.HOME_SCREEN_TARGET &&
            pkg != APP_PACKAGE_NAME &&
            pkg != "com.android.shell"
    }

    private fun protectActiveCastPackageAsync(pkg: String) {
        if (!isUserCastAppPackage(pkg)) return
        appKeepAliveExecutor.execute {
            runCatching { protectActiveCastPackage(pkg) }
                .onFailure { Log.w(TAG, "protectActiveCastPackage($pkg) failed: ${it.message}") }
        }
    }

    private fun protectActiveCastPackage(pkg: String) {
        if (!isUserCastAppPackage(pkg)) return
        if (!daemonManagedWhitelistPackages.contains(pkg) && !preExistingWhitelistPackages.contains(pkg)) {
            val existing = HiddenApi.isPowerSaveWhitelisted(pkg)
            if (existing == true) {
                preExistingWhitelistPackages.add(pkg)
            } else {
                val added = HiddenApi.addPowerSaveWhitelistApp(pkg)
                if (added && existing == false) {
                    daemonManagedWhitelistPackages.add(pkg)
                }
            }
        }
        HiddenApi.addPowerSaveTempWhitelistApp(pkg, 300_000L)
        HiddenApi.setAppStandbyBucketActive(pkg)
    }

    private fun releaseCastPackageProtectionIfUnusedAsync(pkg: String) {
        if (!isUserCastAppPackage(pkg)) return
        appKeepAliveExecutor.execute {
            runCatching {
                if (sessions.values.any { it.packageName == pkg }) return@execute
                if (daemonManagedWhitelistPackages.remove(pkg)) {
                    HiddenApi.removePowerSaveWhitelistApp(pkg)
                }
                preExistingWhitelistPackages.remove(pkg)
            }.onFailure { Log.w(TAG, "releaseCastPackageProtection($pkg) failed: ${it.message}") }
        }
    }

    private fun releaseAllManagedPackageProtectionsSync() {
        val toRemove = daemonManagedWhitelistPackages.toList()
        for (pkg in toRemove) {
            if (daemonManagedWhitelistPackages.remove(pkg)) {
                runCatching { HiddenApi.removePowerSaveWhitelistApp(pkg) }
            }
        }
        preExistingWhitelistPackages.clear()
    }

    private fun checkVirtualDisplayOrientations(scheduler: DaemonOutboundScheduler) {
        val snapshot by lazy { HiddenApi.windowDisplaySnapshot() }
        for ((stageId, session) in sessions) {
            if (session.hidden) continue
            if (session.packageName == CastmanProtocol.HOME_SCREEN_TARGET) continue
            val dId = session.displayId
            if (dId <= 0) continue
            val requestedLandscape = HiddenApi.parseRequestedLandscapeFromDumpsys(snapshot ?: return, dId) ?: continue
            val (w, h) = session.getResolution()
            val changedTo = orientationTracker.recordAndDetectChange(
                stageId = stageId,
                requestedLandscape = requestedLandscape,
                currentDisplayLandscape = w > h,
            ) ?: continue
            val event = JSONObject().apply {
                put("cmd", NcCmd.SURFACE_ORIENTATION_CHANGED)
                put("stageId", stageId)
                put("packageName", session.packageName)
                put("landscape", changedTo)
                put("source", "app")
            }
            scheduler.enqueueControlOrTelemetry(
                LoopbackStreamType.CONTROL_JSON,
                event.toString().toByteArray(Charsets.UTF_8),
            )
            Log.i(TAG, "Emitted surface.orientationChanged [$stageId] pkg=${session.packageName} landscape=$changedTo")
        }
    }

    private fun invalidateDisplaySizeCache(displayId: Int) {
        displaySizeCache.remove(displayId)
    }

    private fun getCachedDisplayLogicalSize(session: VirtualDisplaySession): Pair<Int, Int> {
        val displayId = session.displayId
        val now = SystemClock.elapsedRealtime()
        val cached = displaySizeCache[displayId]
        if (cached != null) {
            val valid = if (displayId == 0) {
                (now - cached.fetchedAtMs) < DISPLAY_ZERO_SIZE_CACHE_TTL_MS
            } else {
                true
            }
            if (valid) return Pair(cached.width, cached.height)
        }
        val queried = HiddenApi.getDisplayLogicalSize(displayId) ?: session.getResolution()
        displaySizeCache[displayId] = CachedDisplaySize(queried.first, queried.second, now)
        return queried
    }

    private fun cancelActiveGesture() {
        activeGestureCancel?.set(true)
        activeGestureCancel = null
        runCatching { activeGestureFuture?.cancel(true) }
        activeGestureFuture = null
    }

    private fun handlePointerEvent(cmd: JSONObject) {
        val stageId = cmd.optString("stageId", "stage-0")
        val session = sessions[stageId] ?: return
        if (session.displayId <= 0 && session.packageName != CastmanProtocol.HOME_SCREEN_TARGET) return
        val (targetW, targetH) = getCachedDisplayLogicalSize(session)
        val viewportW = cmd.optDouble("viewportW", targetW.toDouble()).coerceAtLeast(1.0)
        val viewportH = cmd.optDouble("viewportH", targetH.toDouble()).coerceAtLeast(1.0)
        val x = (cmd.optDouble("x", 0.0) * targetW / viewportW)
            .toFloat().coerceIn(0f, (targetW - 1).coerceAtLeast(0).toFloat())
        val y = (cmd.optDouble("y", 0.0) * targetH / viewportH)
            .toFloat().coerceIn(0f, (targetH - 1).coerceAtLeast(0).toFloat())
        val action = cmd.optString("action")

        when (action) {
            "down" -> {
                cancelActiveGesture()
                session.resumeInteractiveRate()
                val now = SystemClock.uptimeMillis()
                touchDownTimes[stageId] = now
                touchAccepted = HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_DOWN, x, y, now, now)
            }
            "move" -> {
                val down = touchDownTimes[stageId] ?: SystemClock.uptimeMillis()
                HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_MOVE, x, y, down)
            }
            "up" -> {
                val down = touchDownTimes.remove(stageId) ?: SystemClock.uptimeMillis()
                HiddenApi.injectMotionEvent(session.displayId, MotionEvent.ACTION_UP, x, y, down)
            }
            "swipe", "scroll" -> {
                val (x2, y2) = resolveGestureEndPoint(cmd, action, x, y, targetW, targetH, viewportW, viewportH)
                val displayId = session.displayId
                val steps = if (action == "swipe") 8 else 12
                cancelActiveGesture()
                val myCancel = AtomicBoolean(false)
                activeGestureCancel = myCancel
                activeGestureFuture = gestureExecutor.submit {
                    try {
                        val down = SystemClock.uptimeMillis()
                        HiddenApi.injectMotionEvent(displayId, MotionEvent.ACTION_DOWN, x, y, down, down)
                        for (i in 1..steps) {
                            if (myCancel.get() || Thread.currentThread().isInterrupted) {
                                HiddenApi.injectMotionEvent(displayId, MotionEvent.ACTION_CANCEL, x, y, down)
                                return@submit
                            }
                            Thread.sleep(14)
                            val t = i.toFloat() / steps
                            val cx = x + (x2 - x) * t
                            val cy = y + (y2 - y) * t
                            HiddenApi.injectMotionEvent(displayId, MotionEvent.ACTION_MOVE, cx, cy, down)
                        }
                        HiddenApi.injectMotionEvent(displayId, MotionEvent.ACTION_UP, x2, y2, down)
                    } catch (_: InterruptedException) {
                        val now = SystemClock.uptimeMillis()
                        HiddenApi.injectMotionEvent(displayId, MotionEvent.ACTION_CANCEL, x, y, now, now)
                    }
                }
            }
        }
    }

    private fun resolveGestureEndPoint(
        cmd: JSONObject,
        action: String,
        startX: Float,
        startY: Float,
        targetW: Int,
        targetH: Int,
        viewportW: Double,
        viewportH: Double,
    ): Pair<Float, Float> {
        val maxX = (targetW - 1).coerceAtLeast(0).toFloat()
        val maxY = (targetH - 1).coerceAtLeast(0).toFloat()
        if (cmd.has("endX") || cmd.has("endY")) {
            val ex = (cmd.optDouble("endX", cmd.optDouble("x", 0.0)) * targetW / viewportW)
                .toFloat().coerceIn(0f, maxX)
            val ey = (cmd.optDouble("endY", cmd.optDouble("y", 0.0)) * targetH / viewportH)
                .toFloat().coerceIn(0f, maxY)
            return Pair(ex, ey)
        }
        val deltaX = targetW * 0.25f
        val deltaY = targetH * 0.25f
        return when (cmd.optString("axisDir")) {
            "up" -> Pair(startX, (startY - deltaY).coerceIn(0f, maxY))
            "down" -> Pair(startX, (startY + deltaY).coerceIn(0f, maxY))
            "left" -> Pair((startX - deltaX).coerceIn(0f, maxX), startY)
            "right" -> Pair((startX + deltaX).coerceIn(0f, maxX), startY)
            else -> if (action == "scroll") {
                Pair(startX, (startY - deltaY).coerceIn(0f, maxY))
            } else {
                Pair(startX, startY)
            }
        }
    }
}
