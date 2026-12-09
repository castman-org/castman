package com.niocast.daemon

import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.util.Log
import android.view.Surface
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Manages one of the 3 parallel screen/virtual-display encoding pipelines.
 * Produces Annex-B H.264 NALUs with live in-place VirtualDisplay resize (no app restart
 * on 1x/2x/fullscreen toggle) and runtime dynamic bitrate & on-demand IDR support.
 */
class VirtualDisplaySession(
    val slotIndex: Int,
    val displayName: String,
    val packageName: String,
    private val width: Int,
    private val height: Int,
    private val dpi: Int,
    private val initialBitrateBps: Int,
    private val maxFps: Int,
    private val onEncodedFrame: (slotIndex: Int, h264: ByteArray, ptsUs: Long) -> Unit,
) {
    private val running = AtomicBoolean(false)
    private val resizeLock = Any()

    @Volatile
    private var currentBitrateBps: Int = initialBitrateBps

    private var codec: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var mirrorToken: IBinder? = null
    private var encoderThread: Thread? = null
    private var drainRunning: AtomicBoolean? = null

    @Volatile
    var displayId: Int = 0
        private set

    @Volatile
    private var actualWidth: Int = width

    @Volatile
    private var actualHeight: Int = height

    fun start() {
        if (!running.compareAndSet(false, true)) return

        val (alignedW, alignedH) = computeAlignedSize(width, height)
        actualWidth = alignedW
        actualHeight = alignedH

        val (mc, surface) = createAndStartEncoder(alignedW, alignedH)
        Log.i("CastDaemon", "Encoder started [$displayName] ${alignedW}x${alignedH} @ ${maxFps}fps ${currentBitrateBps / 1000}kbps pkg=$packageName")

        codec = mc
        inputSurface = surface

        if (packageName == "launcher") {
            displayId = 0
            // Android 11..17: DisplayManager.createVirtualDisplay(5-arg) mirrors display 0
            val mirrorVd = HiddenApi.createMainScreenMirrorVirtualDisplay(
                "cast_$displayName",
                alignedW,
                alignedH,
                surface,
            )
            if (mirrorVd != null) {
                virtualDisplay = mirrorVd
            } else {
                mirrorToken = HiddenApi.createLegacyMainScreenMirror(
                    "cast_$displayName",
                    alignedW,
                    alignedH,
                    0,
                    surface,
                )
            }
        } else {
            val vd = HiddenApi.createIndependentVirtualDisplay(
                "cast_$displayName",
                alignedW,
                alignedH,
                dpi,
                surface,
            )
            virtualDisplay = vd
            displayId = vd?.display?.displayId ?: 0
            if (displayId > 0) {
                val (logicalW, logicalH, logicalDpi) = computeLogicalMetricsMatchingMain(alignedW, alignedH, dpi)
                HiddenApi.launchAppOnDisplay(packageName, displayId, logicalW, logicalH, logicalDpi)
            }
        }

        startDrainThread(mc)
    }

    /**
     * Resizes the live VirtualDisplay and hot-swaps the MediaCodec encoder Surface in place,
     * keeping the existing displayId and running app alive (no app restart / video interruption).
     */
    fun resize(newWidth: Int, newHeight: Int, newDpi: Int): Boolean {
        synchronized(resizeLock) {
            if (!running.get()) return false
            val vd = virtualDisplay ?: return false

            val (alignedW, alignedH) = computeAlignedSize(newWidth, newHeight)
            if (alignedW == actualWidth && alignedH == actualHeight) {
                requestKeyFrame()
                return true
            }

            return try {
                val (newCodec, newSurface) = createAndStartEncoder(alignedW, alignedH)
                val oldCodec = codec
                val oldSurface = inputSurface
                val oldDrainFlag = drainRunning
                val oldThread = encoderThread

                // 1. Hot-swap VirtualDisplay onto the new encoder Surface BEFORE releasing old codec
                vd.setSurface(newSurface)
                vd.resize(alignedW, alignedH, if (packageName == "launcher") 0 else newDpi)

                // 2. Update logical resolution & DPI matching main screen density so app reflows smoothly
                if (packageName != "launcher" && displayId > 0) {
                    val (logicalW, logicalH, logicalDpi) =
                        computeLogicalMetricsMatchingMain(alignedW, alignedH, newDpi)
                    HiddenApi.setVirtualDisplayLogicalMetrics(displayId, logicalW, logicalH, logicalDpi)
                }

                // 3. Switch active encoder references & start draining new codec
                actualWidth = alignedW
                actualHeight = alignedH
                codec = newCodec
                inputSurface = newSurface
                startDrainThread(newCodec)

                // 4. Cleanly tear down old codec & surface
                oldDrainFlag?.set(false)
                try {
                    oldThread?.interrupt()
                } catch (_: Throwable) {
                }
                try {
                    oldCodec?.stop()
                    oldCodec?.release()
                } catch (_: Throwable) {
                }
                try {
                    oldSurface?.release()
                } catch (_: Throwable) {
                }

                Log.i("CastDaemon", "In-place resized [$displayName] (d=$displayId) -> ${alignedW}x${alignedH} pkg=$packageName")
                true
            } catch (t: Throwable) {
                Log.w("CastDaemon", "In-place resize failed for [$displayName], falling back to recreate: ${t.message}")
                false
            }
        }
    }

    fun updateBitrate(newBitrateBps: Int, requestKeyFrame: Boolean = false) {
        currentBitrateBps = newBitrateBps.coerceIn(400_000, 8_000_000)
        val mc = codec ?: return
        try {
            val params = Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, currentBitrateBps)
                if (requestKeyFrame) {
                    putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
                }
            }
            mc.setParameters(params)
        } catch (_: Throwable) {
        }
    }

    fun requestKeyFrame() {
        val mc = codec ?: return
        try {
            val params = Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
            }
            mc.setParameters(params)
        } catch (_: Throwable) {
        }
    }

    fun getResolution(): Pair<Int, Int> = Pair(actualWidth, actualHeight)

    private fun computeAlignedSize(reqW: Int, reqH: Int): Pair<Int, Int> {
        // For main screen mirroring ("launcher"), lock encoder aspect ratio strictly to display 0's
        // real logical aspect ratio so DisplayManager doesn't letterbox inside the mirror surface.
        val (targetW, targetH) = if (packageName == "launcher") {
            val real = HiddenApi.getDisplayLogicalSize(0)
            if (real != null && real.first > 0 && real.second > 0) {
                val maxEdge = maxOf(reqW, reqH).coerceIn(720, 1280)
                val scale = maxEdge.toDouble() / maxOf(real.first, real.second).toDouble()
                Pair((real.first * scale).toInt(), (real.second * scale).toInt())
            } else {
                Pair(reqW, reqH)
            }
        } else {
            Pair(reqW, reqH)
        }
        val alignedW = maxOf(320, (targetW / 16) * 16)
        val alignedH = maxOf(320, (targetH / 16) * 16)
        return Pair(alignedW, alignedH)
    }

    private fun createAndStartEncoder(alignedW: Int, alignedH: Int): Pair<MediaCodec, Surface> {
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, alignedW, alignedH).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, currentBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, maxFps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
            setInteger(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000) // 100ms keepalive
            // CRITICAL on 120Hz displays (e.g. Xiaomi 15 Pro): cap Surface input FPS before encoding
            // and disable B-frames so complex apps like WeChat don't blast 120fps bursts into WebRTC.
            if (Build.VERSION.SDK_INT >= 29) {
                setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, maxFps.toFloat())
                setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                setInteger(MediaFormat.KEY_PREPEND_HEADER_TO_SYNC_FRAMES, 1)
            }
            if (Build.VERSION.SDK_INT >= 30) {
                setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            }
        }

        val mc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        mc.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = mc.createInputSurface()
        mc.start()
        return Pair(mc, surface)
    }

    private fun startDrainThread(mc: MediaCodec) {
        val flag = AtomicBoolean(true)
        drainRunning = flag
        encoderThread = Thread({ drainLoop(mc, flag) }, "enc-$displayName").apply {
            isDaemon = true
            start()
        }
    }

    /**
     * Computes a logical resolution + density matching Display 0's density (e.g. 600dpi on
     * Xiaomi 15 Pro, 440dpi on 1080p phones) with the exact same aspect ratio as the compact
     * MediaCodec encoder surface (encW x encH). SurfaceFlinger hardware-downscales logical ->
     * physical, while apps that cache Display 0's density (like WeChat) render at native scale.
     */
    private fun computeLogicalMetricsMatchingMain(encW: Int, encH: Int, fallbackDpi: Int): Triple<Int, Int, Int> {
        val main = HiddenApi.getDisplayLogicalMetrics(0) ?: return Triple(encW, encH, fallbackDpi)
        val mainShort = minOf(main.first, main.second)
        val mainLong = maxOf(main.first, main.second)
        val mainDpi = main.third.coerceIn(160, 640)

        val aspect = encW.toDouble() / encH.toDouble().coerceAtLeast(1.0)
        var scale = when {
            // Standard portrait slot (1x): match main display's exact short edge & density (e.g. 1440x3200 @ 600dpi)
            aspect < 0.72 -> mainShort.toDouble() / encW.toDouble()
            // Wide / foldable slot (2x): keep the same vertical dp scale as 1x so text stays uniform while width doubles
            aspect <= 1.25 -> mainLong.toDouble() / encH.toDouble()
            // Landscape / fullscreen slot: ~440dp vertical height at mainDpi for spacious car landscape UI
            else -> (mainShort * 1.15) / encH.toDouble()
        }

        // Prevent oversized logical framebuffers while strictly preserving aspect ratio
        val maxLogicalEdge = 3600.0
        val maxScaled = maxOf(encW * scale, encH * scale)
        if (maxScaled > maxLogicalEdge) {
            scale *= maxLogicalEdge / maxScaled
        }

        // Only upscale logical >= physical so SurfaceFlinger cleanly downscales without blur
        scale = maxOf(1.0, scale)
        val logicalW = maxOf(encW, ((encW * scale).toInt() / 2) * 2)
        val logicalH = maxOf(encH, ((encH * scale).toInt() / 2) * 2)
        return Triple(logicalW, logicalH, mainDpi)
    }

    fun stop() {
        synchronized(resizeLock) {
            if (!running.compareAndSet(true, false)) return
            drainRunning?.set(false)
            try {
                encoderThread?.interrupt()
            } catch (_: Throwable) {
            }
            try {
                if (displayId > 0) {
                    HiddenApi.clearVirtualDisplayLogicalMetrics(displayId)
                }
            } catch (_: Throwable) {
            }
            try {
                virtualDisplay?.release()
            } catch (_: Throwable) {
            }
            HiddenApi.destroyMirrorDisplay(mirrorToken)
            try {
                codec?.stop()
                codec?.release()
            } catch (_: Throwable) {
            }
            try {
                inputSurface?.release()
            } catch (_: Throwable) {
            }
            virtualDisplay = null
            mirrorToken = null
            codec = null
            inputSurface = null
            drainRunning = null
            encoderThread = null
        }
    }

    private fun drainLoop(mc: MediaCodec, loopFlag: AtomicBoolean) {
        val info = MediaCodec.BufferInfo()
        while (running.get() && loopFlag.get()) {
            try {
                val outIdx = mc.dequeueOutputBuffer(info, 20_000)
                if (outIdx >= 0) {
                    val buf = mc.getOutputBuffer(outIdx)
                    if (buf != null && info.size > 0) {
                        buf.position(info.offset)
                        buf.limit(info.offset + info.size)
                        val bytes = ByteArray(info.size)
                        buf.get(bytes)
                        onEncodedFrame(slotIndex, bytes, info.presentationTimeUs)
                    }
                    mc.releaseOutputBuffer(outIdx, false)
                }
            } catch (_: InterruptedException) {
                break
            } catch (t: Throwable) {
                if (running.get() && loopFlag.get()) {
                    System.err.println("[VirtualDisplaySession:$displayName] drain error: ${t.message}")
                }
                break
            }
        }
    }
}
