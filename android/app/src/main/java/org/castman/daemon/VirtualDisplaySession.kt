package org.castman.daemon

import android.graphics.PixelFormat
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import org.castman.protocol.LoopbackFlags
import org.castman.protocol.CastmanProtocol
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.roundToLong

data class EncodeTelemetry(
    val encodeFps: Double,
    val encodeBitrateBps: Long,
)

/**
 * Manages one of the 3 parallel screen/virtual-display encoding pipelines.
 * Produces Annex-B H.264 NALUs with:
 * - Hardware AVC selection, CBR rate control, low-latency realtime flags, High/Main profile probing,
 *   and 2-stage MediaCodec.configure() fallback
 * - Safe in-place VirtualDisplay resize & 8 s hysteresis FPS hot-swap (stops & releases old
 *   encoder+surface BEFORE allocating the replacement so 3-slot devices never exhaust HW instances)
 * - Direct MediaCodec BufferInfo flags emission (zero downstream NALU scanning) and API < 29
 *   cached SPS/PPS prepending onto IDR frames
 */
class VirtualDisplaySession(
    val slotIndex: Int,
    val stageId: String,
    val packageName: String,
    private val width: Int,
    private val height: Int,
    private val dpi: Int,
    private val initialBitrateBps: Int,
    initialMaxFps: Int = DEFAULT_MAX_FPS,
    initialLargeScreen: Boolean = false,
    carUi: Boolean = false,
    private val onCarFallback: () -> Unit = {},
    private val onDiagnostic: (String) -> Unit,
    private val onEncodedFrame: (slotIndex: Int, h264: ByteArray, ptsUs: Long, flags: Int) -> Unit,
) {
    @Volatile var carUi = carUi
        private set
    private val running = AtomicBoolean(false)
    private val resizeLock = Any()

    @Volatile
    private var largeScreen: Boolean = initialLargeScreen

    fun isLargeScreen(): Boolean = largeScreen

    @Volatile
    private var currentBitrateBps: Int = initialBitrateBps.coerceIn(MIN_BITRATE_BPS, MAX_BITRATE_BPS)

    @Volatile
    private var targetMaxFps: Int = initialMaxFps.coerceIn(MIN_FPS, MAX_FPS)

    @Volatile
    private var lastFpsReconfigMs: Long = 0L

    private var codec: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var mirrorToken: IBinder? = null
    private var encoderThread: Thread? = null
    private var drainRunning: AtomicBoolean? = null

    @Volatile
    private var cachedCodecConfig: ByteArray? = null

    private val encodedFramesCounter = AtomicLong(0L)
    private val encodedBytesCounter = AtomicLong(0L)

    @Volatile
    var displayId: Int = 0
        private set

    @Volatile
    private var actualWidth: Int = width

    @Volatile
    private var actualHeight: Int = height

    @Volatile
    private var lastLogicalDensityDpi: Int? = null

    private data class PendingIdr(val sinceMs: Long, val framesAtRequest: Long)

    private val pendingIdr = AtomicReference<PendingIdr?>(null)
    private val codecFramesSinceStart = AtomicLong(0L)

    @Volatile
    private var lastForcedIdrReconfigMs: Long = 0L

    private fun isHomeScreenMirror(): Boolean = packageName == CastmanProtocol.HOME_SCREEN_TARGET

    fun start() {
        if (!running.compareAndSet(false, true)) return

        val (alignedW, alignedH) = computeAlignedSize(width, height)
        actualWidth = alignedW
        actualHeight = alignedH
        lastFpsReconfigMs = SystemClock.elapsedRealtime()

        val (mc, surface) = createAndStartEncoder(alignedW, alignedH)
        onDiagnostic("encoder ${mc.name} ${alignedW}x${alignedH} @ ${targetMaxFps}fps")
        Log.i(
            TAG,
            "Encoder started [$stageId] ${alignedW}x${alignedH} @ ${targetMaxFps}fps ${currentBitrateBps / 1000}kbps pkg=$packageName",
        )

        codec = mc
        inputSurface = surface

        val vdName = "castman_$stageId"
        if (isHomeScreenMirror()) {
            displayId = 0
            val mirrorVd = HiddenApi.createMainScreenMirrorVirtualDisplay(
                vdName,
                alignedW,
                alignedH,
                surface,
            )
            if (mirrorVd != null) {
                virtualDisplay = mirrorVd
            } else {
                mirrorToken = HiddenApi.createLegacyMainScreenMirror(
                    vdName,
                    alignedW,
                    alignedH,
                    0,
                    surface,
                )
            }
        } else {
            val (logicalW, logicalH, logicalDpi) = computeLogicalMetricsMatchingMain(
                encW = alignedW,
                encH = alignedH,
                fallbackDpi = dpi,
                mainMetrics = HiddenApi.getDisplayLogicalMetrics(0),
                largeScreen = largeScreen,
            )
            val vd = HiddenApi.createIndependentVirtualDisplay(
                vdName,
                alignedW,
                alignedH,
                logicalDpi,
                surface,
                onDiagnostic,
            )
            virtualDisplay = vd
            displayId = vd?.display?.displayId ?: 0
            onDiagnostic(if (displayId > 0) "virtual display $displayId" else "virtual display creation failed")
            if (displayId > 0) {
                lastLogicalDensityDpi = logicalDpi
                HiddenApi.launchAppOnDisplay(
                    carUi = carUi,
                    active = { running.get() },
                    onCarFallback = {
                        carUi = false
                        onCarFallback()
                    },
                    packageName = packageName,
                    displayId = displayId,
                    logicalWidth = logicalW,
                    logicalHeight = logicalH,
                    logicalDpi = logicalDpi,
                    onDiagnostic = onDiagnostic,
                    onLogicalMetricsFailed = {
                        runCatching { vd?.resize(alignedW, alignedH, dpi) }
                    },
                )
            }
        }

        startDrainThread(mc)
    }

    /**
     * Resizes the live VirtualDisplay (or legacy mirror fallback) by cleanly stopping, joining,
     * and releasing the old encoder + Surface BEFORE allocating the new hardware encoder,
     * preventing 4-encoder concurrent exhaustion and dual-drain races.
     */
    fun resize(
        newWidth: Int,
        newHeight: Int,
        newDpi: Int,
        newBitrateBps: Int? = null,
        newMaxFps: Int? = null,
        newLargeScreen: Boolean? = null,
    ): Boolean {
        synchronized(resizeLock) {
            if (!running.get()) return false
            val vd = virtualDisplay
            val legacyMirror = mirrorToken
            if (vd == null && legacyMirror == null) return false

            val clampedBitrate = newBitrateBps?.coerceIn(MIN_BITRATE_BPS, MAX_BITRATE_BPS)
            val clampedFps = newMaxFps?.coerceIn(MIN_FPS, MAX_FPS)
            val targetLargeScreen = if (isHomeScreenMirror()) false else (newLargeScreen ?: largeScreen)
            val largeScreenChanged = targetLargeScreen != largeScreen
            val (alignedW, alignedH) = computeAlignedSize(newWidth, newHeight)
            if (alignedW == actualWidth && alignedH == actualHeight) {
                if (largeScreenChanged && !isHomeScreenMirror() && vd != null && displayId > 0) {
                    val mainMetrics = HiddenApi.getDisplayLogicalMetrics(0)
                    val (logicalW, logicalH, logicalDpi) = computeLogicalMetricsMatchingMain(
                        encW = alignedW,
                        encH = alignedH,
                        fallbackDpi = newDpi,
                        mainMetrics = mainMetrics,
                        largeScreen = targetLargeScreen,
                    )
                    val vdResizeDpi = resolveResizeDpi(
                        isHomeScreen = false,
                        logicalDpi = logicalDpi,
                        mainDpi = mainMetrics?.third,
                        fallbackDpi = newDpi,
                    )
                    vd.resize(alignedW, alignedH, vdResizeDpi)
                    val applied = HiddenApi.setVirtualDisplayLogicalMetrics(
                        displayId = displayId,
                        width = logicalW,
                        height = logicalH,
                        applyPolicy = false,
                    )
                    if (applied) {
                        lastLogicalDensityDpi = logicalDpi
                    } else if (logicalDpi != newDpi) {
                        runCatching { vd.resize(alignedW, alignedH, newDpi) }
                    }
                    largeScreen = targetLargeScreen
                    Log.i(
                        TAG,
                        "Updated largeScreen=$targetLargeScreen [$stageId] (d=$displayId) -> logical=${logicalW}x${logicalH}@${logicalDpi}dpi pkg=$packageName",
                    )
                }
                if (clampedBitrate != null || clampedFps != null) {
                    updateEncoderConfig(
                        bitrateBps = clampedBitrate ?: currentBitrateBps,
                        maxFps = clampedFps ?: targetMaxFps,
                        requestIdr = true,
                    )
                } else {
                    requestKeyFrame()
                }
                return true
            }

            val prevBitrate = currentBitrateBps
            val prevFps = targetMaxFps
            val prevLargeScreen = largeScreen
            val fpsChanged = clampedFps != null && clampedFps != prevFps

            return try {
                if (clampedBitrate != null) currentBitrateBps = clampedBitrate
                if (clampedFps != null) targetMaxFps = clampedFps
                largeScreen = targetLargeScreen

                val mainMetrics = HiddenApi.getDisplayLogicalMetrics(0)
                val logicalMetrics = if (!isHomeScreenMirror() && displayId > 0) {
                    computeLogicalMetricsMatchingMain(
                        encW = alignedW,
                        encH = alignedH,
                        fallbackDpi = newDpi,
                        mainMetrics = mainMetrics,
                        largeScreen = targetLargeScreen,
                    )
                } else {
                    null
                }

                // Swap Surface via a temporary ImageReader placeholder so VirtualDisplay never sees
                // a null Surface (which would transition Display.STATE_OFF -> STATE_ON and trigger
                // hot-start splash ads in active apps).
                val (newCodec, newSurface) = swapEncoderKeepingDisplayOn(
                    hasVirtualDisplay = vd != null && !detached,
                    acquirePlaceholder = { createPlaceholderReader() },
                    setDisplaySurface = { reader -> runCatching { vd?.setSurface(reader?.surface) } },
                    releaseOldEncoder = { detach -> stopAndReleaseEncoderLocked(detachVirtualDisplay = detach) },
                    createNewEncoder = { createAndStartEncoder(alignedW, alignedH) },
                    attachNewSurface = { (_, replacementSurface) ->
                        if (vd != null) {
                            vd.setSurface(if (detached) null else replacementSurface)
                        }
                    },
                    releasePlaceholder = { reader -> runCatching { reader.close() } },
                )

                // Resize VirtualDisplay (or recreate legacy mirror token)
                if (vd != null) {
                    val vdResizeDpi = resolveResizeDpi(
                        isHomeScreen = isHomeScreenMirror(),
                        logicalDpi = logicalMetrics?.third,
                        mainDpi = mainMetrics?.third,
                        fallbackDpi = newDpi,
                    )
                    vd.resize(alignedW, alignedH, vdResizeDpi)
                    if (logicalMetrics != null && displayId > 0) {
                        val (logicalW, logicalH, logicalDpi) = logicalMetrics
                        val applied = HiddenApi.setVirtualDisplayLogicalMetrics(
                            displayId = displayId,
                            width = logicalW,
                            height = logicalH,
                            applyPolicy = false,
                        )
                        if (applied) {
                            lastLogicalDensityDpi = logicalDpi
                        } else if (logicalDpi != newDpi) {
                            runCatching { vd.resize(alignedW, alignedH, newDpi) }
                        }
                    }
                } else if (legacyMirror != null) {
                    HiddenApi.destroyMirrorDisplay(legacyMirror)
                    mirrorToken = HiddenApi.createLegacyMainScreenMirror(
                        "castman_$stageId",
                        alignedW,
                        alignedH,
                        0,
                        newSurface,
                    )
                }

                // 4. Commit active encoder state and start new drain thread
                actualWidth = alignedW
                actualHeight = alignedH
                codec = newCodec
                inputSurface = newSurface
                if (fpsChanged) {
                    lastFpsReconfigMs = SystemClock.elapsedRealtime()
                }
                startDrainThread(newCodec)

                Log.i(
                    TAG,
                    "In-place resized [$stageId] (d=$displayId) -> ${alignedW}x${alignedH} @ ${targetMaxFps}fps ${currentBitrateBps / 1000}kbps pkg=$packageName",
                )
                true
            } catch (t: Throwable) {
                currentBitrateBps = prevBitrate
                targetMaxFps = prevFps
                largeScreen = prevLargeScreen
                Log.w(TAG, "In-place resize failed for [$stageId], falling back to recreate: ${t.message}")
                false
            }
        }
    }

    /**
     * Dynamically updates bitrate, max FPS, and optional IDR via `MediaCodec.setParameters()`
     * without tearing down the hardware encoder or VirtualDisplay Surface.
     */
    fun updateEncoderConfig(
        bitrateBps: Int,
        maxFps: Int,
        requestIdr: Boolean = false,
        staticContent: Boolean = false,
    ) {
        val clampedBitrate = bitrateBps.coerceIn(MIN_BITRATE_BPS, MAX_BITRATE_BPS)
        val clampedFps = maxFps.coerceIn(MIN_FPS, MAX_FPS)
        currentBitrateBps = clampedBitrate
        targetMaxFps = clampedFps
        if (hidden) return

        val mc = codec ?: return
        staticRate = staticContent && Build.VERSION.SDK_INT >= 29
        applyLiveEncoderParameters(mc, clampedBitrate, if (staticRate) MIN_FPS else clampedFps, requestIdr)
    }

    @Volatile private var staticRate = false

    fun resumeInteractiveRate() {
        if (staticRate) updateEncoderConfig(currentBitrateBps, targetMaxFps)
    }

    /**
     * Hot-swaps the MediaCodec encoder at the current resolution (e.g. when target FPS changes
     * between 30 fps and 60 fps), releasing the old encoder+surface before creating the new one.
     */
    fun reconfigureEncoder(): Boolean {
        synchronized(resizeLock) {
            if (!running.get()) return false
            val vd = virtualDisplay
            val legacyMirror = mirrorToken
            if (vd == null && legacyMirror == null) return false

            return try {
                val (newCodec, newSurface) = swapEncoderKeepingDisplayOn(
                    hasVirtualDisplay = vd != null && !detached,
                    acquirePlaceholder = { createPlaceholderReader() },
                    setDisplaySurface = { reader -> runCatching { vd?.setSurface(reader?.surface) } },
                    releaseOldEncoder = { detach -> stopAndReleaseEncoderLocked(detachVirtualDisplay = detach) },
                    createNewEncoder = { createAndStartEncoder(actualWidth, actualHeight) },
                    attachNewSurface = { (_, replacementSurface) ->
                        if (vd != null) {
                            vd.setSurface(if (detached) null else replacementSurface)
                        }
                    },
                    releasePlaceholder = { reader -> runCatching { reader.close() } },
                )

                if (vd == null && legacyMirror != null) {
                    HiddenApi.destroyMirrorDisplay(legacyMirror)
                    mirrorToken = HiddenApi.createLegacyMainScreenMirror(
                        "castman_$stageId",
                        actualWidth,
                        actualHeight,
                        0,
                        newSurface,
                    )
                }

                codec = newCodec
                inputSurface = newSurface
                startDrainThread(newCodec)
                Log.i(
                    TAG,
                    "Reconfigured encoder [$stageId] ${actualWidth}x${actualHeight} @ ${targetMaxFps}fps ${currentBitrateBps / 1000}kbps",
                )
                true
            } catch (t: Throwable) {
                Log.e(TAG, "Encoder reconfigure failed for [$stageId]: ${t.message}")
                false
            }
        }
    }

    fun hasVisibleDisplay(): Boolean =
        !hidden && (virtualDisplay != null || mirrorToken != null)

    @Volatile var hidden = false
        private set
    private var detached = false
    fun isDeeplySuspended() = detached

    fun setVisibility(visible: Boolean, deep: Boolean) = synchronized(resizeLock) {
        if (visible == !hidden) return@synchronized
        Log.i(TAG, "[$stageId] visibility=$visible deep=$deep")
        if (!visible) {
            hidden = true
            pendingIdr.set(null)
            detached = deep && virtualDisplay != null &&
                runCatching { virtualDisplay!!.setSurface(null) }.isSuccess
            suspendEncoder(true)
        } else {
            hidden = false
            if (detached) {
                runCatching { virtualDisplay?.setSurface(inputSurface) }.onFailure {
                    Log.w(TAG, "[$stageId] failed to restore surface", it)
                    detached = false
                    reconfigureEncoder()
                }
            }
            detached = false
            suspendEncoder(false)
            codec?.let { mc ->
                applyLiveEncoderParameters(mc, currentBitrateBps, targetMaxFps, requestIdr = false)
            }
            requestKeyFrame()
        }
    }

    private fun applyLiveEncoderParameters(
        mc: MediaCodec,
        bitrateBps: Int,
        maxFps: Int,
        requestIdr: Boolean,
    ) {
        try {
            if (requestIdr) {
                requestSyncFrameCompat(mc, bitrateBps, maxFps)
            } else {
                val params = Bundle().apply {
                    putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrateBps)
                    if (Build.VERSION.SDK_INT >= 29) {
                        putFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, maxFps.toFloat())
                    }
                }
                mc.setParameters(params)
            }
        } catch (_: Throwable) {
        }
    }

    private fun suspendEncoder(suspendInput: Boolean) {
        runCatching {
            codec?.setParameters(android.os.Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_SUSPEND, if (suspendInput) 1 else 0)
            })
        }.onFailure { Log.w(TAG, "[$stageId] encoder suspend=$suspendInput failed", it) }
    }

    private fun requestSyncFrameCompat(
        mc: MediaCodec,
        bitrateBps: Int? = null,
        maxFps: Int? = null,
    ) {
        // Work around Qualcomm Codec2 CCodecConfig caching `coding.request-sync-frame.value = 1`
        // after the first sync request: reset with `-1` (`uint32_t(false)` -> 0) before `0` (-> 1).
        val seq = syncFrameParameterSequence()
        for (idx in seq.indices) {
            val value = seq[idx]
            val isLast = idx == seq.lastIndex
            val bundle = Bundle().apply {
                if (isLast && bitrateBps != null) {
                    putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrateBps)
                }
                if (isLast && maxFps != null && Build.VERSION.SDK_INT >= 29) {
                    putFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, maxFps.toFloat())
                }
                putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, value)
            }
            if (isLast) {
                mc.setParameters(bundle)
            } else {
                runCatching { mc.setParameters(bundle) }
            }
        }
    }

    fun requestKeyFrame() {
        if (hidden) return
        val now = SystemClock.elapsedRealtime()
        val frames = codecFramesSinceStart.get()
        if (frames > 0L) {
            val pending = pendingIdr.get()
            if (pending == null) {
                pendingIdr.compareAndSet(null, PendingIdr(now, frames))
            } else if (now - pending.sinceMs >= STALLED_IDR_RECONFIG_MS) {
                // An idle Surface may have nothing to encode until the next real update.
                // A retry must not replace that Surface solely because time elapsed.
                val active = hasOutputBeyondRepeats(now - pending.sinceMs, frames - pending.framesAtRequest)
                val stalled = active && shouldForceReconfigureForStalledIdr(
                    firstUnansweredReqMs = pending.sinceMs,
                    nowMs = now,
                    framesSinceStart = frames,
                    lastForcedReconfigMs = lastForcedIdrReconfigMs,
                )
                val next = if (stalled) null else PendingIdr(now, frames)
                if (pendingIdr.compareAndSet(pending, next) && stalled) {
                    lastForcedIdrReconfigMs = now
                    Log.w(TAG, "[$stageId] stalled IDR > ${STALLED_IDR_RECONFIG_MS}ms; reconfiguring encoder")
                    reconfigureEncoder()
                    return
                }
            }
        }
        val mc = codec ?: return
        try {
            requestSyncFrameCompat(mc)
        } catch (_: Throwable) {
        }
    }

    fun getResolution(): Pair<Int, Int> = Pair(actualWidth, actualHeight)

    @Volatile var lastEncodedMs = 0L
        private set
    fun displayState() = runCatching { virtualDisplay?.display?.state }.getOrNull()

    fun getTargetMaxFps(): Int = targetMaxFps

    fun getCurrentBitrateBps(): Int = currentBitrateBps

    // Surface input has no capture callback. Track only evidence above the codec repeat budget.
    var lastBeyondRepeatsMs = 0L
        private set

    fun consumeEncodeTelemetry(elapsedMs: Long): EncodeTelemetry {
        val frames = encodedFramesCounter.getAndSet(0L)
        if (hasOutputBeyondRepeats(elapsedMs, frames)) lastBeyondRepeatsMs = lastEncodedMs
        val bytes = encodedBytesCounter.getAndSet(0L)
        val secs = (elapsedMs.coerceAtLeast(1L)) / 1000.0
        return EncodeTelemetry(
            encodeFps = frames / secs,
            encodeBitrateBps = ((bytes * 8.0) / secs).roundToLong(),
        )
    }

    private fun createPlaceholderReader(): ImageReader? = runCatching {
        ImageReader.newInstance(64, 64, PixelFormat.RGBA_8888, 4).apply {
            setOnImageAvailableListener({ reader ->
                runCatching { reader.acquireLatestImage()?.close() }
            }, null)
        }
    }.getOrNull()

    private fun stopAndReleaseEncoderLocked(detachVirtualDisplay: Boolean) {
        val oldDrainFlag = drainRunning
        val oldThread = encoderThread
        val oldCodec = codec
        val oldSurface = inputSurface

        oldDrainFlag?.set(false)
        runCatching { oldThread?.interrupt() }
        runCatching { oldThread?.join(150) }

        if (detachVirtualDisplay) {
            runCatching { virtualDisplay?.setSurface(null) }
        }
        runCatching { oldCodec?.stop() }
        runCatching { oldCodec?.release() }
        runCatching { oldSurface?.release() }

        codec = null
        inputSurface = null
        drainRunning = null
        encoderThread = null
        cachedCodecConfig = null
    }

    private fun computeAlignedSize(reqW: Int, reqH: Int): Pair<Int, Int> {
        val homeScreen = isHomeScreenMirror()
        val mainSize = if (homeScreen) HiddenApi.getDisplayLogicalSize(0) else null
        return computeAlignedSize(
            reqW = reqW,
            reqH = reqH,
            isHomeScreen = homeScreen,
            mainLogicalSize = mainSize,
        )
    }

    private data class SelectedAvcCodec(
        val name: String,
        val capabilities: MediaCodecInfo.CodecCapabilities?,
    )

    private fun selectHardwareAvcCodec(): SelectedAvcCodec? {
        return try {
            val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
            var fallbackNonSoftware: SelectedAvcCodec? = null
            for (info in list.codecInfos) {
                if (!info.isEncoder) continue
                val supportsAvc = info.supportedTypes.any {
                    it.equals(MediaFormat.MIMETYPE_VIDEO_AVC, ignoreCase = true)
                }
                if (!supportsAvc) continue
                val name = info.name
                val lower = name.lowercase()
                val isSoftwareName = lower.startsWith("c2.android.") ||
                    lower.startsWith("omx.google.") ||
                    lower.contains(".sw.")
                if (isSoftwareName) continue
                val caps = runCatching { info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC) }.getOrNull()
                val isHw = if (Build.VERSION.SDK_INT >= 29) info.isHardwareAccelerated else true
                if (isHw) {
                    return SelectedAvcCodec(name, caps)
                }
                if (fallbackNonSoftware == null) {
                    fallbackNonSoftware = SelectedAvcCodec(name, caps)
                }
            }
            fallbackNonSoftware
        } catch (t: Throwable) {
            Log.w(TAG, "Hardware AVC probe failed: ${t.message}")
            null
        }
    }

    private fun buildOptimalVideoFormat(
        alignedW: Int,
        alignedH: Int,
        caps: MediaCodecInfo.CodecCapabilities?,
    ): MediaFormat {
        val fps = targetMaxFps
        return MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, alignedW, alignedH).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, currentBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, I_FRAME_INTERVAL_SEC)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, REPEAT_FRAME_AFTER_US)
            setInteger(MediaFormat.KEY_PRIORITY, 0) // realtime
            setInteger(MediaFormat.KEY_OPERATING_RATE, maxOf(fps, 60))

            val encCaps = caps?.encoderCapabilities
            if (encCaps != null &&
                encCaps.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
            ) {
                setInteger(
                    MediaFormat.KEY_BITRATE_MODE,
                    MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR,
                )
            }

            val profileLevels = caps?.profileLevels?.map { Pair(it.profile, it.level) }.orEmpty()
            val chosenPl = selectPreferredProfileLevel(profileLevels)
            if (chosenPl != null) {
                setInteger(MediaFormat.KEY_PROFILE, chosenPl.first)
                setInteger(MediaFormat.KEY_LEVEL, chosenPl.second)
            }

            if (Build.VERSION.SDK_INT >= 29) {
                setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps.toFloat())
                setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                setInteger(MediaFormat.KEY_PREPEND_HEADER_TO_SYNC_FRAMES, 1)
            }
            if (Build.VERSION.SDK_INT >= 30) {
                setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            } else {
                // API 26-29 low-latency hint
                setInteger(MediaFormat.KEY_LATENCY, 1)
            }
        }
    }

    private fun buildMinimalSafeVideoFormat(alignedW: Int, alignedH: Int): MediaFormat {
        val fps = targetMaxFps
        return MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, alignedW, alignedH).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, currentBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, I_FRAME_INTERVAL_SEC)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, REPEAT_FRAME_AFTER_US)
            if (Build.VERSION.SDK_INT >= 29) {
                setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps.toFloat())
                setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
            }
        }
    }

    private fun createAndStartEncoder(alignedW: Int, alignedH: Int): Pair<MediaCodec, Surface> {
        val selected = selectHardwareAvcCodec()
        val chosenName = selected?.name
        val optimalFormat = buildOptimalVideoFormat(alignedW, alignedH, selected?.capabilities)

        var mc: MediaCodec? = null
        try {
            mc = if (chosenName != null) {
                Log.i(TAG, "[$stageId] Using hardware AVC encoder: $chosenName")
                MediaCodec.createByCodecName(chosenName)
            } else {
                Log.w(TAG, "[$stageId] No explicit hardware AVC codec found; using default AVC encoder")
                MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            }
            mc.configure(optimalFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            val surface = mc.createInputSurface()
            mc.start()
            return Pair(mc, surface)
        } catch (stage1Err: Throwable) {
            onDiagnostic("AVC fallback: ${stage1Err.javaClass.simpleName}")
            Log.w(
                TAG,
                "[$stageId] Optimal AVC configure failed (${chosenName ?: "default"}): ${stage1Err.message}; retrying minimal safe format",
            )
            runCatching { mc?.release() }
        }

        // Stage 2 fallback: minimal safe format (try chosen HW codec first, then generic createEncoderByType)
        val safeFormat = buildMinimalSafeVideoFormat(alignedW, alignedH)
        val fallbackCodec = runCatching {
            if (chosenName != null) {
                MediaCodec.createByCodecName(chosenName).also {
                    it.configure(safeFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                }
            } else {
                null
            }
        }.getOrNull() ?: MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC).also {
            it.configure(safeFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        }

        val surface = fallbackCodec.createInputSurface()
        fallbackCodec.start()
        return Pair(fallbackCodec, surface)
    }

    private fun startDrainThread(mc: MediaCodec) {
        pendingIdr.set(null)
        codecFramesSinceStart.set(0L)
        if (hidden) suspendEncoder(true)
        val flag = AtomicBoolean(true)
        drainRunning = flag
        encoderThread = Thread({ drainLoop(mc, flag) }, "enc-$stageId").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        synchronized(resizeLock) {
            if (!running.compareAndSet(true, false)) return
            stopAndReleaseEncoderLocked(detachVirtualDisplay = false)
            runCatching { virtualDisplay?.release() }
            HiddenApi.destroyMirrorDisplay(mirrorToken)
            virtualDisplay = null
            mirrorToken = null
            lastLogicalDensityDpi = null
        }
    }

    private fun drainLoop(mc: MediaCodec, loopFlag: AtomicBoolean) {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_DISPLAY) }
        val info = MediaCodec.BufferInfo()
        while (running.get() && loopFlag.get()) {
            try {
                val outIdx = mc.dequeueOutputBuffer(info, if (hidden) 100_000L else DEQUEUE_TIMEOUT_US)
                if (outIdx >= 0) {
                    val buf = mc.getOutputBuffer(outIdx)
                    if (buf != null && info.size > 0) {
                        buf.position(info.offset)
                        buf.limit(info.offset + info.size)
                        val rawBytes = ByteArray(info.size)
                        buf.get(rawBytes)

                        val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        val isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                        if (isKey) {
                            pendingIdr.set(null)
                        }
                        var frameFlags = LoopbackFlags.NONE
                        if (isKey) frameFlags = frameFlags or LoopbackFlags.KEYFRAME
                        if (isConfig) frameFlags = frameFlags or LoopbackFlags.CODEC_CONFIG

                        if (isConfig) {
                            cachedCodecConfig = rawBytes.copyOf()
                        }

                        val payload = if (isKey) {
                            prependCodecConfigIfNeeded(rawBytes, cachedCodecConfig)
                        } else {
                            rawBytes
                        }

                        if (!isConfig) {
                            if (codecFramesSinceStart.incrementAndGet() == 1L) onDiagnostic("first encoded frame")
                            lastEncodedMs = SystemClock.elapsedRealtime()
                            encodedFramesCounter.incrementAndGet()
                        }
                        encodedBytesCounter.addAndGet(payload.size.toLong())

                        if (!hidden) onEncodedFrame(slotIndex, payload, info.presentationTimeUs, frameFlags)
                    }
                    mc.releaseOutputBuffer(outIdx, false)
                }
            } catch (_: InterruptedException) {
                break
            } catch (t: Throwable) {
                if (running.get() && loopFlag.get()) {
                    Log.e(TAG, "[VirtualDisplaySession:$stageId] drain error: ${t.message}")
                    onDiagnostic("encoder drain failed: ${t.javaClass.simpleName}")
                }
                break
            }
        }
    }

    companion object {
        private const val TAG = "DisplayHostDaemon"
        const val DEFAULT_MAX_FPS = 60
        const val MIN_FPS = 15
        const val MAX_FPS = 60
        const val MIN_BITRATE_BPS = 400_000
        const val MAX_BITRATE_BPS = 10_000_000
        const val FPS_RECONFIG_HYSTERESIS_MS = 8_000L
        const val FPS_RECONFIG_DELTA_THRESHOLD = 10
        const val STALLED_IDR_RECONFIG_MS = 2_500L
        const val FORCED_IDR_RECONFIG_COOLDOWN_MS = 8_000L
        private const val I_FRAME_INTERVAL_SEC = 1
        // Surface-input fallback only. New frames are submitted at their normal cadence.
        internal const val REPEAT_FRAME_AFTER_US = 1_000_000L
        private const val DEQUEUE_TIMEOUT_US = 10_000L
        private const val MAX_LOGICAL_EDGE = 3600.0
        private const val TARGET_LARGE_SCREEN_SW_DP = 620.0
        private const val MIN_LARGE_SCREEN_SW_DP = 600.0

        internal fun syncFrameParameterSequence(): IntArray = intArrayOf(-1, 0)

        internal fun hasOutputBeyondRepeats(elapsedMs: Long, newFrames: Long): Boolean {
            if (elapsedMs <= 0L) return false
            // Include a possible repeat already scheduled at the start of this window.
            val repeatBudget = 1L + (elapsedMs - 1L) / (REPEAT_FRAME_AFTER_US / 1_000L)
            return newFrames > repeatBudget
        }

        internal fun shouldForceReconfigureForStalledIdr(
            firstUnansweredReqMs: Long,
            nowMs: Long,
            framesSinceStart: Long = 1L,
            lastForcedReconfigMs: Long = 0L,
            thresholdMs: Long = STALLED_IDR_RECONFIG_MS,
            cooldownMs: Long = FORCED_IDR_RECONFIG_COOLDOWN_MS,
        ): Boolean {
            if (framesSinceStart <= 0L) return false
            if (firstUnansweredReqMs <= 0L || (nowMs - firstUnansweredReqMs) < thresholdMs) return false
            if (lastForcedReconfigMs > 0L && (nowMs - lastForcedReconfigMs) < cooldownMs) return false
            return true
        }

        internal fun shouldHotSwapFps(
            currentFps: Int,
            requestedFps: Int,
            elapsedSinceLastReconfigMs: Long,
        ): Boolean {
            return abs(requestedFps - currentFps) >= FPS_RECONFIG_DELTA_THRESHOLD &&
                elapsedSinceLastReconfigMs >= FPS_RECONFIG_HYSTERESIS_MS
        }

        internal fun selectPreferredProfileLevel(
            profileLevels: List<Pair<Int, Int>>,
        ): Pair<Int, Int>? {
            if (profileLevels.isEmpty()) return null
            val preferredProfiles = listOf(
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh,
                MediaCodecInfo.CodecProfileLevel.AVCProfileMain,
            )
            val preferredLevels = listOf(
                MediaCodecInfo.CodecProfileLevel.AVCLevel42,
                MediaCodecInfo.CodecProfileLevel.AVCLevel41,
                MediaCodecInfo.CodecProfileLevel.AVCLevel4,
                MediaCodecInfo.CodecProfileLevel.AVCLevel32,
                MediaCodecInfo.CodecProfileLevel.AVCLevel31,
            )
            for (profile in preferredProfiles) {
                val levelsForProfile = profileLevels.filter { it.first == profile }.map { it.second }
                if (levelsForProfile.isEmpty()) continue
                for (lvl in preferredLevels) {
                    if (levelsForProfile.any { it >= lvl }) {
                        return Pair(profile, lvl)
                    }
                }
            }
            return null
        }

        internal fun prependCodecConfigIfNeeded(
            idrBytes: ByteArray,
            cachedConfig: ByteArray?,
        ): ByteArray {
            if (cachedConfig == null || cachedConfig.isEmpty()) return idrBytes
            if (startsWithSps(idrBytes)) return idrBytes
            val merged = ByteArray(cachedConfig.size + idrBytes.size)
            System.arraycopy(cachedConfig, 0, merged, 0, cachedConfig.size)
            System.arraycopy(idrBytes, 0, merged, cachedConfig.size, idrBytes.size)
            return merged
        }

        private fun startsWithSps(data: ByteArray): Boolean {
            if (data.size < 5) return false
            val nalIdx = when {
                data[0] == 0.toByte() && data[1] == 0.toByte() && data[2] == 1.toByte() -> 3
                data[0] == 0.toByte() && data[1] == 0.toByte() && data[2] == 0.toByte() && data[3] == 1.toByte() -> 4
                else -> return false
            }
            return (data[nalIdx].toInt() and 0x1F) == 7
        }

        private fun roundTo16(value: Double, minVal: Int, maxVal: Int): Int {
            val rounded = (((value + 8.0).toInt()) / 16) * 16
            return rounded.coerceIn(minVal, maxVal)
        }

        /**
         * Computes 16px-aligned MediaCodec encoder dimensions that minimize aspect-ratio distortion
         * so SurfaceFlinger never introduces internal black bars / letterboxing.
         */
        internal fun computeAlignedSize(
            reqW: Int,
            reqH: Int,
            isHomeScreen: Boolean,
            mainLogicalSize: Pair<Int, Int>?,
        ): Pair<Int, Int> {
            if (isHomeScreen && mainLogicalSize != null && mainLogicalSize.first > 0 && mainLogicalSize.second > 0) {
                val realW = mainLogicalSize.first
                val realH = mainLogicalSize.second
                val targetAspect = realW.toDouble() / realH.toDouble()
                val maxEdge = maxOf(reqW, reqH).coerceIn(720, 1280)
                val maxAligned = maxOf(720, (maxEdge / 16) * 16)
                val minSearch = maxOf(720, maxAligned - 96)

                var bestW = 576
                var bestH = 1280
                var bestErr = Double.POSITIVE_INFINITY

                var longEdge = maxAligned
                while (longEdge >= minSearch) {
                    val candW: Int
                    val candH: Int
                    if (realH >= realW) {
                        candH = longEdge
                        candW = roundTo16(candH * targetAspect, 320, 1280)
                    } else {
                        candW = longEdge
                        candH = roundTo16(candW / targetAspect, 320, 1280)
                    }
                    val candAspect = candW.toDouble() / candH.toDouble()
                    val relErr = abs(candAspect - targetAspect) / targetAspect
                    if (relErr + 1e-6 < bestErr) {
                        bestErr = relErr
                        bestW = candW
                        bestH = candH
                    }
                    longEdge -= 16
                }
                return Pair(bestW, bestH)
            }

            val alignedW = roundTo16(reqW.toDouble(), 320, 1280)
            val alignedH = roundTo16(reqH.toDouble(), 320, 1920)
            return Pair(alignedW, alignedH)
        }

        /**
         * Computes a logical resolution + density matching Display 0's density (`mainDpi`) with the
         * exact same aspect ratio as the compact MediaCodec encoder surface (encW x encH).
         * Always preserves `mainDpi` in standard mode (`largeScreen = false`) even when clamped to
         * `MAX_LOGICAL_EDGE` so single-process apps and the singleton IME never cache a reduced density.
         *
         * When `largeScreen = true`, expands logical dimensions (up to `MAX_LOGICAL_EDGE`) and adjusts
         * `logicalDpi` smoothly only if needed so `smallestScreenWidthDp >= 600dp` (targeting 620dp),
         * triggering Android `sw600dp` tablet/car-friendly multi-pane layouts.
         */
        internal fun computeLogicalMetricsMatchingMain(
            encW: Int,
            encH: Int,
            fallbackDpi: Int,
            mainMetrics: Triple<Int, Int, Int>?,
            largeScreen: Boolean = false,
        ): Triple<Int, Int, Int> {
            val safeFallbackDpi = fallbackDpi.coerceIn(160, 640)
            val encShort = minOf(encW, encH).toDouble().coerceAtLeast(1.0)
            val encLong = maxOf(encW, encH).toDouble().coerceAtLeast(1.0)

            val main = mainMetrics
            if (main == null) {
                if (!largeScreen) {
                    return Triple(encW, encH, safeFallbackDpi)
                }
                val desiredShortPx = (TARGET_LARGE_SCREEN_SW_DP * safeFallbackDpi) / 160.0
                var scale = maxOf(1.0, desiredShortPx / encShort)
                val maxScaled = encLong * scale
                if (maxScaled > MAX_LOGICAL_EDGE) {
                    scale = maxOf(1.0, MAX_LOGICAL_EDGE / encLong)
                }
                val logicalW = maxOf(encW, (((encW * scale) + 1.0).toInt() / 2) * 2)
                val logicalH = maxOf(encH, (((encH * scale) + 1.0).toInt() / 2) * 2)
                val actualShort = minOf(logicalW, logicalH).toDouble()
                val swDp = (actualShort * 160.0) / safeFallbackDpi
                val logicalDpi = if (swDp >= MIN_LARGE_SCREEN_SW_DP) {
                    safeFallbackDpi
                } else {
                    floor((actualShort * 160.0) / TARGET_LARGE_SCREEN_SW_DP)
                        .toInt()
                        .coerceIn(160, safeFallbackDpi)
                }
                return Triple(logicalW, logicalH, logicalDpi)
            }

            val mainShort = minOf(main.first, main.second)
            val mainLong = maxOf(main.first, main.second)
            val mainDpi = main.third.coerceIn(160, 640)

            val aspect = encW.toDouble() / encH.toDouble().coerceAtLeast(1.0)
            val baseScale = when {
                aspect < 0.72 -> mainShort.toDouble() / encW.toDouble()
                aspect <= 1.25 -> mainLong.toDouble() / encH.toDouble()
                else -> (mainShort * 1.15) / encH.toDouble()
            }
            var scale = if (largeScreen) {
                val desiredScale = (TARGET_LARGE_SCREEN_SW_DP * mainDpi) / (160.0 * encShort)
                maxOf(baseScale, desiredScale)
            } else {
                baseScale
            }

            val maxScaled = maxOf(encW * scale, encH * scale)
            if (maxScaled > MAX_LOGICAL_EDGE) {
                scale *= MAX_LOGICAL_EDGE / maxScaled
            }

            scale = maxOf(1.0, scale)
            val logicalW = maxOf(encW, (((encW * scale) + 1.0).toInt() / 2) * 2)
            val logicalH = maxOf(encH, (((encH * scale) + 1.0).toInt() / 2) * 2)

            if (!largeScreen) {
                return Triple(logicalW, logicalH, mainDpi)
            }

            val actualShort = minOf(logicalW, logicalH).toDouble()
            val achievedSwDp = (actualShort * 160.0) / mainDpi
            val logicalDpi = if (achievedSwDp >= MIN_LARGE_SCREEN_SW_DP) {
                mainDpi
            } else {
                floor((actualShort * 160.0) / TARGET_LARGE_SCREEN_SW_DP)
                    .toInt()
                    .coerceIn(160, mainDpi)
            }
            return Triple(logicalW, logicalH, logicalDpi)
        }

        /**
         * Resolves a strictly positive densityDpi for `VirtualDisplay.resize(w, h, densityDpi)`.
         */
        internal fun resolveResizeDpi(
            isHomeScreen: Boolean,
            logicalDpi: Int?,
            mainDpi: Int?,
            fallbackDpi: Int,
        ): Int {
            val raw = when {
                isHomeScreen -> mainDpi ?: fallbackDpi
                logicalDpi != null -> logicalDpi
                else -> fallbackDpi
            }
            return raw.coerceIn(160, 640)
        }

        /**
         * Swaps the active MediaCodec encoder + input Surface while keeping the VirtualDisplay
         * attached to a valid placeholder Surface so Android never transitions the display through
         * `STATE_OFF -> STATE_ON` (which would re-trigger onResume/splash ads in hosted apps).
         */
        internal inline fun <S : Any, E> swapEncoderKeepingDisplayOn(
            hasVirtualDisplay: Boolean,
            acquirePlaceholder: () -> S?,
            setDisplaySurface: (S?) -> Unit,
            releaseOldEncoder: (detachVirtualDisplay: Boolean) -> Unit,
            createNewEncoder: () -> E,
            attachNewSurface: (E) -> Unit,
            releasePlaceholder: (S) -> Unit,
        ): E {
            val placeholder = if (hasVirtualDisplay) acquirePlaceholder() else null
            if (hasVirtualDisplay && placeholder != null) {
                setDisplaySurface(placeholder)
                releaseOldEncoder(false)
            } else {
                releaseOldEncoder(hasVirtualDisplay)
            }
            return try {
                val created = createNewEncoder()
                attachNewSurface(created)
                created
            } catch (t: Throwable) {
                if (hasVirtualDisplay && placeholder != null) {
                    setDisplaySurface(null)
                }
                throw t
            } finally {
                if (placeholder != null) {
                    releasePlaceholder(placeholder)
                }
            }
        }
    }
}
