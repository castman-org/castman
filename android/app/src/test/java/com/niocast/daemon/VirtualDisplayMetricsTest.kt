package com.niocast.daemon

import org.junit.Assert.assertEquals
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
                isLauncher = true,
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
        // Previously 1200x2670 scaled to 575.3x1280 and truncated to 560x1280 (2.66% aspect error)
        val (w1, h1) = VirtualDisplaySession.computeAlignedSize(
            reqW = 576,
            reqH = 1280,
            isLauncher = true,
            mainLogicalSize = Pair(1200, 2670),
        )
        assertEquals(576, w1)
        assertEquals(1280, h1)

        // Previously 1080x2340 scaled to 590.7x1280 and truncated to 576x1280 (2.5% aspect error)
        val (w2, h2) = VirtualDisplaySession.computeAlignedSize(
            reqW = 576,
            reqH = 1280,
            isLauncher = true,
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
            isLauncher = false,
            mainLogicalSize = null,
        )
        assertEquals(592, w)
        assertEquals(1280, h)
    }

    @Test
    fun logicalMetricsMatchMainDisplayDensityAndPreserveEncoderAspectRatio() {
        // Xiaomi 15 Pro (1440x3200 @ 600dpi) with 1x portrait 576x1280 slot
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

        // 2x wide slot (1088x1280)
        val (w2x, h2x, dpi2x) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 1088,
            encH = 1280,
            fallbackDpi = 440,
            mainMetrics = main,
        )
        assertEquals(560, dpi2x)
        assertTrue(abs((w2x.toDouble() / h2x.toDouble()) - (1088.0 / 1280.0)) < 0.002)

        // Fullscreen landscape slot (1280x720)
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
    fun logicalMetricsScaleDpiProportionallyWhenClampedAtMaxEdge() {
        // Very narrow slot (320x1280) on 1440x3200 @ 600dpi would desire 1440x5760 -> clamped to 3600 long edge
        val (logW, logH, logDpi) = VirtualDisplaySession.computeLogicalMetricsMatchingMain(
            encW = 320,
            encH = 1280,
            fallbackDpi = 160,
            mainMetrics = Triple(1440, 3200, 600),
        )
        assertEquals(900, logW)
        assertEquals(3600, logH)
        // Clamped ratio 3600/5760 = 0.625 -> 600 * 0.625 = 375dpi, keeping sw = 900/(375/160) = 384dp!
        assertEquals(375, logDpi)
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
    fun resolveResizeDpiAlwaysReturnsPositiveDensityForLauncherAndIndependentDisplays() {
        // Launcher mirror uses Display 0 DPI when available, never 0
        assertEquals(
            560,
            VirtualDisplaySession.resolveResizeDpi(
                isLauncher = true,
                logicalDpi = null,
                mainDpi = 560,
                fallbackDpi = 236,
            ),
        )
        // Launcher mirror falls back to positive DPI when Display 0 metrics are unavailable
        assertEquals(
            236,
            VirtualDisplaySession.resolveResizeDpi(
                isLauncher = true,
                logicalDpi = null,
                mainDpi = null,
                fallbackDpi = 236,
            ),
        )
        // Independent display uses logicalDpi matching Display 0
        assertEquals(
            600,
            VirtualDisplaySession.resolveResizeDpi(
                isLauncher = false,
                logicalDpi = 600,
                mainDpi = 600,
                fallbackDpi = 236,
            ),
        )
        // Guard against invalid <= 0 inputs
        assertEquals(
            160,
            VirtualDisplaySession.resolveResizeDpi(
                isLauncher = true,
                logicalDpi = null,
                mainDpi = null,
                fallbackDpi = 0,
            ),
        )
    }
}
