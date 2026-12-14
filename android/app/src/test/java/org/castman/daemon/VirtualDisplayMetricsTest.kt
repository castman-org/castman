package org.castman.daemon

import android.media.MediaCodecInfo
import org.castman.protocol.LoopbackFlags
import org.castman.protocol.LoopbackStreamType
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class VirtualDisplayMetricsTest {

    @Test
    fun mainScreenMirrorAlignedSizeMatchesCommonPhoneAspectRatiosWithinHalfPercent() {
        val phones = listOf(
            Pair(1440, 3200), // Xiaomi 15 Pro (20:9)
            Pair(1200, 2670), // Xiaomi 15
            Pair(1220, 2712), // Xiaomi 14T / Redmi
            Pair(1080, 2340), // 19.5:9
            Pair(1080, 2400), // 20:9
            Pair(1080, 1920), // 16:9
            Pair(3200, 1440), // Landscape phone
        )

        for ((realW, realH) in phones) {
            val (encW, encH) = VirtualDisplaySession.computeAlignedSize(
                reqW = 576,
                reqH = 1280,
                isHomeScreen = true,
                mainLogicalSize = Pair(realW, realH),
            )
            assertEquals("Width must be 16px aligned for ${realW}x${realH}", 0, encW % 16)
            assertEquals("Height must be 16px aligned for ${realW}x${realH}", 0, encH % 16)

            val realAspect = realW.toDouble() / realH.toDouble()
            val encAspect = encW.toDouble() / encH.toDouble()
            val relErr = abs(encAspect - realAspect) / realAspect
            assertTrue(
                "Aspect error too high for ${realW}x${realH} -> ${encW}x${encH}: $relErr",
                relErr < 0.005,
            )
        }
    }

    @Test
    fun mainScreenMirrorFixes1200x2670And1080x2340TruncationBlackBars() {
        val (w1, h1) = VirtualDisplaySession.computeAlignedSize(
            reqW = 576,
            reqH = 1280,
            isHomeScreen = true,
            mainLogicalSize = Pair(1200, 2670),
        )
        assertEquals(576, w1)
        assertEquals(1280, h1)

        val (w2, h2) = VirtualDisplaySession.computeAlignedSize(
            reqW = 576,
            reqH = 1280,
            isHomeScreen = true,
            mainLogicalSize = Pair(1080, 2340),
        )
        assertEquals(576, w2)
        assertEquals(1248, h2)
    }

    @Test
    fun independentDisplayRoundsToNearest16InsteadOfFloorTruncating() {
        val (w, h) = VirtualDisplaySession.computeAlignedSize(
            reqW = 590,
            reqH = 1278,
            isHomeScreen = false,
            mainLogicalSize = null,
        )
        assertEquals(592, w)
        assertEquals(1280, h)
    }

    @Test
    fun logicalMetricsMatchMainDisplayDensityAndPreserveEncoderAspectRatio() {
        val (logW, logH, logDpi) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 576,
            encH = 1280,
            fallbackDpi = 236,
            mainMetrics = Triple(1440, 3200, 600),
        )
        assertEquals(1440, logW)
        assertEquals(3200, logH)
        assertEquals(600, logDpi)
        assertEquals(0, logW % 2)
        assertEquals(0, logH % 2)

        val encAspect = 576.0 / 1280.0
        val logAspect = logW.toDouble() / logH.toDouble()
        assertTrue(abs(logAspect - encAspect) / encAspect < 0.002)
    }

    @Test
    fun logicalMetricsKeepConsistentDpScaleAcross1x2xAndFullscreen() {
        val main = Triple(1440, 3200, 560)

        val (w2x, h2x, dpi2x) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1088,
            encH = 1280,
            fallbackDpi = 440,
            mainMetrics = main,
        )
        assertEquals(560, dpi2x)
        assertTrue(abs((w2x.toDouble() / h2x.toDouble()) - (1088.0 / 1280.0)) < 0.002)

        val (wFull, hFull, dpiFull) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1280,
            encH = 720,
            fallbackDpi = 295,
            mainMetrics = main,
        )
        assertEquals(560, dpiFull)
        assertTrue(abs((wFull.toDouble() / hFull.toDouble()) - (1280.0 / 720.0)) < 0.002)
    }

    @Test
    fun logicalMetricsPreserveMainDisplayDpiWhenClampedAtMaxEdge() {
        val (logW, logH, logDpi) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 320,
            encH = 1280,
            fallbackDpi = 160,
            mainMetrics = Triple(1440, 3200, 600),
        )
        assertEquals(900, logW)
        assertEquals(3600, logH)
        assertEquals(600, logDpi)

        val (dualW, dualH, dualDpi) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1280,
            encH = 448,
            fallbackDpi = 236,
            mainMetrics = Triple(1440, 3200, 560),
        )
        assertEquals(3600, dualW)
        assertEquals(1260, dualH)
        assertEquals(560, dualDpi)
    }

    @Test
    fun logicalMetricsFallbackCleanlyWhenMainDisplayUnavailable() {
        val (logW, logH, logDpi) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 576,
            encH = 1280,
            fallbackDpi = 236,
            mainMetrics = null,
        )
        assertEquals(576, logW)
        assertEquals(1280, logH)
        assertEquals(236, logDpi)
    }

    @Test
    fun resolveResizeDpiAlwaysReturnsPositiveDensityForHomeScreenAndIndependentDisplays() {
        assertEquals(
            560,
            VirtualDisplaySession.resolveResizeDpi(
                isHomeScreen = true,
                logicalDpi = null,
                mainDpi = 560,
                fallbackDpi = 236,
            ),
        )
        assertEquals(
            236,
            VirtualDisplaySession.resolveResizeDpi(
                isHomeScreen = true,
                logicalDpi = null,
                mainDpi = null,
                fallbackDpi = 236,
            ),
        )
        assertEquals(
            600,
            VirtualDisplaySession.resolveResizeDpi(
                isHomeScreen = false,
                logicalDpi = 600,
                mainDpi = 600,
                fallbackDpi = 236,
            ),
        )
        assertEquals(
            160,
            VirtualDisplaySession.resolveResizeDpi(
                isHomeScreen = true,
                logicalDpi = null,
                mainDpi = null,
                fallbackDpi = 0,
            ),
        )
    }

    @Test
    fun fpsHotSwapRespectsDeltaAnd8sHysteresisWindow() {
        assertFalse(VirtualDisplaySession.shouldHotSwapFps(60, 55, 10_000L))
        assertFalse(VirtualDisplaySession.shouldHotSwapFps(60, 30, 7_999L))
        assertTrue(VirtualDisplaySession.shouldHotSwapFps(60, 30, 8_000L))
        assertTrue(VirtualDisplaySession.shouldHotSwapFps(30, 60, 12_000L))
    }

    @Test
    fun preferredProfileLevelChoosesHigh42ThenMainFallback() {
        val highAndMain = listOf(
            Pair(MediaCodecInfo.CodecProfileLevel.AVCProfileMain, MediaCodecInfo.CodecProfileLevel.AVCLevel41),
            Pair(MediaCodecInfo.CodecProfileLevel.AVCProfileHigh, MediaCodecInfo.CodecProfileLevel.AVCLevel5),
        )
        val highChoice = VirtualDisplaySession.selectPreferredProfileLevel(highAndMain)
        assertEquals(
            Pair(MediaCodecInfo.CodecProfileLevel.AVCProfileHigh, MediaCodecInfo.CodecProfileLevel.AVCLevel42),
            highChoice,
        )

        val mainOnly = listOf(
            Pair(MediaCodecInfo.CodecProfileLevel.AVCProfileMain, MediaCodecInfo.CodecProfileLevel.AVCLevel41),
        )
        val mainChoice = VirtualDisplaySession.selectPreferredProfileLevel(mainOnly)
        assertEquals(
            Pair(MediaCodecInfo.CodecProfileLevel.AVCProfileMain, MediaCodecInfo.CodecProfileLevel.AVCLevel41),
            mainChoice,
        )
    }

    @Test
    fun prependCodecConfigAddsSpsPpsToRawIdrWithoutDuplicating() {
        val spsPps = byteArrayOf(0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xCE.toByte())
        val rawIdr = byteArrayOf(0, 0, 0, 1, 0x65, 0x88.toByte(), 0x11)
        val combined = VirtualDisplaySession.prependCodecConfigIfNeeded(rawIdr, spsPps)
        assertArrayEquals(spsPps + rawIdr, combined)

        // Already starts with SPS (NAL type 7): must NOT double-prepend
        val alreadyPrefixed = VirtualDisplaySession.prependCodecConfigIfNeeded(combined, spsPps)
        assertArrayEquals(combined, alreadyPrefixed)
    }

    @Test
    fun audioSilenceDetectorHandlesFullAndTailBytes() {
        val zeroBuf = ByteArray(3_840)
        assertTrue(AudioCaptureSession.isAllZeroPcm(zeroBuf))

        val nonZeroMiddle = ByteArray(3_840)
        nonZeroMiddle[1200] = 1
        assertFalse(AudioCaptureSession.isAllZeroPcm(nonZeroMiddle))

        // Unaligned tail check (size % 8 != 0)
        val tailZero = ByteArray(13)
        assertTrue(AudioCaptureSession.isAllZeroPcm(tailZero))
        tailZero[12] = 0x7F
        assertFalse(AudioCaptureSession.isAllZeroPcm(tailZero))
    }

    @Test
    fun audioBuilderAttemptsPrioritizeShellPresetAndFormatUnavailableReason() {
        val attempts = AudioCaptureSession.defaultBuilderAttempts()
        assertEquals(6, attempts.size)
        assertEquals(
            AudioCaptureSession.BuilderAttempt(
                useShellContext = true,
                useInternalPreset = true,
                shellPackageName = "com.android.shell",
            ),
            attempts.first(),
        )
        assertTrue(attempts.any { it.useShellContext && it.shellPackageName == "shell" })
        assertTrue(attempts.any { !it.useShellContext && it.useInternalPreset })

        assertEquals("REMOTE_SUBMIX_UNAVAILABLE", AudioCaptureSession.formatUnavailableReason(null))
        assertEquals("REMOTE_SUBMIX_UNAVAILABLE", AudioCaptureSession.formatUnavailableReason("   "))
        assertEquals(
            "REMOTE_SUBMIX_UNAVAILABLE (state=0)",
            AudioCaptureSession.formatUnavailableReason("state=0"),
        )
    }

    @Test
    fun daemonOutboundSchedulerPrioritizesAudioAndHandlesPerSlotOverflowTailDrop() {
        val requestedIdrSlots = mutableListOf<Int>()
        val scheduler = DaemonOutboundScheduler(
            maxAudioQueue = 4,
            maxVideoQueuePerSlot = 2,
            onRequestKeyFrame = { slot -> requestedIdrSlots.add(slot) },
        )

        // Enqueue video first, then audio -> audio MUST drain strictly before video
        scheduler.enqueueVideo(0, byteArrayOf(1), 100L, LoopbackFlags.KEYFRAME)
        scheduler.enqueueAudio(byteArrayOf(9), 105L, LoopbackFlags.NONE)

        val first = scheduler.takeNext(10L)
        assertNotNull(first)
        assertEquals(LoopbackStreamType.AUDIO_OPUS, first!!.frame.streamType)
        assertEquals(0, first.frame.seq)

        val second = scheduler.takeNext(10L)
        assertNotNull(second)
        assertEquals(LoopbackStreamType.VIDEO_0, second!!.frame.streamType)
        assertEquals(0, second.frame.seq)

        // Fill slot 1 queue (capacity 2) with P-frames, then overflow with a 3rd P-frame
        scheduler.enqueueVideo(1, byteArrayOf(10), 200L, LoopbackFlags.NONE) // seq 0
        scheduler.enqueueVideo(1, byteArrayOf(11), 216L, LoopbackFlags.NONE) // seq 1
        scheduler.enqueueVideo(1, byteArrayOf(12), 232L, LoopbackFlags.NONE) // seq 2 -> triggers overflow purge

        assertTrue(scheduler.isSlotAwaitingIdr(1))
        assertEquals(listOf(1), requestedIdrSlots)
        assertTrue(scheduler.snapshotVideoDrops(1) >= 3L)

        // Subsequent P-frame on slot 1 is skipped until IDR arrives
        scheduler.enqueueVideo(1, byteArrayOf(13), 248L, LoopbackFlags.NONE) // seq 3 skipped
        assertTrue(scheduler.isSlotAwaitingIdr(1))

        // Slot 0 remains completely unaffected by slot 1 overflow!
        scheduler.enqueueVideo(0, byteArrayOf(2), 250L, LoopbackFlags.NONE) // seq 1 on slot 0
        val slot0Frame = scheduler.takeNext(10L)
        assertNotNull(slot0Frame)
        assertEquals(0, slot0Frame!!.frame.slotId)
        assertEquals(1, slot0Frame.frame.seq)

        // Next IDR on slot 1 clears awaitingIdr and passes through with monotonic seq 4
        scheduler.enqueueVideo(1, byteArrayOf(99), 266L, LoopbackFlags.KEYFRAME)
        assertFalse(scheduler.isSlotAwaitingIdr(1))
        val idrFrame = scheduler.takeNext(10L)
        assertNotNull(idrFrame)
        assertEquals(1, idrFrame!!.frame.slotId)
        assertEquals(4, idrFrame.frame.seq)
        assertEquals(LoopbackFlags.KEYFRAME, idrFrame.frame.flags)
    }

    @Test
    fun swapEncoderKeepingDisplayOnNeverDetachesVirtualDisplayWhenPlaceholderAvailable() {
        val events = mutableListOf<String>()
        val result = VirtualDisplaySession.swapEncoderKeepingDisplayOn(
            hasVirtualDisplay = true,
            acquirePlaceholder = {
                events.add("acquirePlaceholder")
                "placeholder-surface"
            },
            setDisplaySurface = { surface -> events.add("setDisplaySurface:$surface") },
            releaseOldEncoder = { detach -> events.add("releaseOld:detach=$detach") },
            createNewEncoder = {
                events.add("createNew")
                "new-encoder"
            },
            attachNewSurface = { enc -> events.add("attachNew:$enc") },
            releasePlaceholder = { surface -> events.add("releasePlaceholder:$surface") },
        )

        assertEquals("new-encoder", result)
        assertEquals(
            listOf(
                "acquirePlaceholder",
                "setDisplaySurface:placeholder-surface",
                "releaseOld:detach=false",
                "createNew",
                "attachNew:new-encoder",
                "releasePlaceholder:placeholder-surface",
            ),
            events,
        )
        assertFalse(events.contains("setDisplaySurface:null"))
    }

    @Test
    fun swapEncoderKeepingDisplayOnDetachesBeforeReleasingPlaceholderWhenCreateThrows() {
        val events = mutableListOf<String>()
        var threw = false
        try {
            VirtualDisplaySession.swapEncoderKeepingDisplayOn(
                hasVirtualDisplay = true,
                acquirePlaceholder = {
                    events.add("acquirePlaceholder")
                    "placeholder-surface"
                },
                setDisplaySurface = { surface -> events.add("setDisplaySurface:$surface") },
                releaseOldEncoder = { detach -> events.add("releaseOld:detach=$detach") },
                createNewEncoder = {
                    events.add("createNew")
                    throw IllegalStateException("hw exhausted")
                },
                attachNewSurface = { enc -> events.add("attachNew:$enc") },
                releasePlaceholder = { surface -> events.add("releasePlaceholder:$surface") },
            )
        } catch (_: IllegalStateException) {
            threw = true
        }

        assertTrue(threw)
        assertEquals(
            listOf(
                "acquirePlaceholder",
                "setDisplaySurface:placeholder-surface",
                "releaseOld:detach=false",
                "createNew",
                "setDisplaySurface:null",
                "releasePlaceholder:placeholder-surface",
            ),
            events,
        )
    }

    @Test
    fun swapEncoderKeepingDisplayOnFallsBackToDetachWhenPlaceholderUnavailable() {
        val events = mutableListOf<String>()
        val result = VirtualDisplaySession.swapEncoderKeepingDisplayOn(
            hasVirtualDisplay = true,
            acquirePlaceholder = {
                events.add("acquirePlaceholder:null")
                null
            },
            setDisplaySurface = { surface -> events.add("setDisplaySurface:$surface") },
            releaseOldEncoder = { detach -> events.add("releaseOld:detach=$detach") },
            createNewEncoder = {
                events.add("createNew")
                "new-encoder"
            },
            attachNewSurface = { enc -> events.add("attachNew:$enc") },
            releasePlaceholder = { surface -> events.add("releasePlaceholder:$surface") },
        )

        assertEquals("new-encoder", result)
        assertEquals(
            listOf(
                "acquirePlaceholder:null",
                "releaseOld:detach=true",
                "createNew",
                "attachNew:new-encoder",
            ),
            events,
        )
    }

    @Test
    fun syncFrameSequenceAndStalledIdrFallbackBehaveDeterministically() {
        assertArrayEquals(intArrayOf(-1, 0), VirtualDisplaySession.syncFrameParameterSequence())
        assertFalse(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 0L,
                nowMs = 5_000L,
                framesSinceStart = 10L,
            ),
        )
        assertFalse(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 1_000L,
                nowMs = 6_000L,
                framesSinceStart = 0L,
            ),
        )
        assertFalse(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 4_000L,
                nowMs = 6_499L,
                framesSinceStart = 5L,
            ),
        )
        assertTrue(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 4_000L,
                nowMs = 6_500L,
                framesSinceStart = 5L,
            ),
        )
        assertFalse(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 10_000L,
                nowMs = 13_000L,
                framesSinceStart = 5L,
                lastForcedReconfigMs = 6_500L,
            ),
        )
        assertTrue(
            VirtualDisplaySession.shouldForceReconfigureForStalledIdr(
                firstUnansweredReqMs = 10_000L,
                nowMs = 14_500L,
                framesSinceStart = 5L,
                lastForcedReconfigMs = 6_500L,
            ),
        )
    }

    @Test
    fun largeScreenLogicalMetricsGuaranteeSw600dpAcrossPortraitWideAndLandscape() {
        val main = Triple(1440, 3200, 560)

        // 1. Wide 2x portrait -> unclamped, preserves mainDpi=560 while hitting >= 600dp
        val (w2x, h2x, dpi2x) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1088,
            encH = 1280,
            fallbackDpi = 280,
            mainMetrics = main,
            largeScreen = true,
        )
        assertEquals(560, dpi2x)
        assertTrue(maxOf(w2x, h2x) <= 3600)
        assertTrue((minOf(w2x, h2x) * 160.0 / dpi2x) >= 600.0)
        assertTrue(abs((w2x.toDouble() / h2x.toDouble()) - (1088.0 / 1280.0)) < 0.005)

        // 2. 1x narrow portrait -> hits 3600px logical cap so DPI steps down cleanly to hit >= 600dp
        val (w1x, h1x, dpi1x) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 576,
            encH = 1280,
            fallbackDpi = 160,
            mainMetrics = main,
            largeScreen = true,
        )
        assertEquals(3600, h1x)
        assertEquals(1620, w1x)
        assertTrue(dpi1x in 160..560)
        assertTrue((minOf(w1x, h1x) * 160.0 / dpi1x) >= 600.0)
        assertTrue(abs((w1x.toDouble() / h1x.toDouble()) - (576.0 / 1280.0)) < 0.005)

        // 3. 16:9 landscape on 440dpi phone -> unclamped, preserves mainDpi=440 while >= 600dp
        val (wLand440, hLand440, dpiLand440) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1280,
            encH = 720,
            fallbackDpi = 186,
            mainMetrics = Triple(1080, 2340, 440),
            largeScreen = true,
        )
        assertEquals(440, dpiLand440)
        assertTrue(maxOf(wLand440, hLand440) <= 3600)
        assertTrue((minOf(wLand440, hLand440) * 160.0 / dpiLand440) >= 600.0)
        assertTrue(abs((wLand440.toDouble() / hLand440.toDouble()) - (1280.0 / 720.0)) < 0.005)

        // 4. Dual stacked ultra-wide landscape -> clamped at 3600, reduces DPI to achieve >= 600dp
        val (wDual, hDual, dpiDual) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1280,
            encH = 448,
            fallbackDpi = 160,
            mainMetrics = main,
            largeScreen = true,
        )
        assertEquals(3600, wDual)
        assertEquals(1260, hDual)
        assertTrue(dpiDual in 160..560)
        assertTrue((minOf(wDual, hDual) * 160.0 / dpiDual) >= 600.0)

        // 5. Fallback when mainMetrics unavailable -> expands & adjusts DPI to guarantee >= 600dp
        val (wFb, hFb, dpiFb) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 576,
            encH = 1280,
            fallbackDpi = 236,
            mainMetrics = null,
            largeScreen = true,
        )
        assertTrue(maxOf(wFb, hFb) <= 3600)
        assertTrue((minOf(wFb, hFb) * 160.0 / dpiFb) >= 600.0)
        assertTrue(abs((wFb.toDouble() / hFb.toDouble()) - (576.0 / 1280.0)) < 0.005)
    }
}
