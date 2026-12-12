package com.niocast.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdatePolicyTest {

    private fun sampleRelease(
        versionName: String = "1.0.5",
        versionCode: Int = 105,
        minVersionCode: Int = 0,
        fileName: String = "niocast-v1.0.5.apk",
        downloadUrl: String = "/download/niocast-latest.apk",
        versionedDownloadUrl: String = "/download/niocast-v1.0.5.apk",
    ) = AppReleaseInfo(
        versionName = versionName,
        versionCode = versionCode,
        minVersionCode = minVersionCode,
        fileName = fileName,
        abi = "arm64-v8a / armeabi-v7a",
        size = 12_345_678L,
        sha256 = "a".repeat(64),
        releaseNotes = "Bug fixes",
        updatedAt = "2026-12-09T12:00:00.000Z",
        downloadUrl = downloadUrl,
        versionedDownloadUrl = versionedDownloadUrl,
    )

    @Test
    fun normalizeAndResolveEndpointsHandleTrailingSlashesAndInvalidSchemes() {
        assertEquals(
            "https://nio-cast.wnli.cc",
            AppUpdatePolicy.normalizeBaseUrl("  HTTPS://nio-cast.wnli.cc/// "),
        )
        assertNull(AppUpdatePolicy.normalizeBaseUrl(""))
        assertNull(AppUpdatePolicy.normalizeBaseUrl("nio-cast.wnli.cc"))
        assertNull(AppUpdatePolicy.normalizeBaseUrl("ftp://nio-cast.wnli.cc"))
        assertNull(AppUpdatePolicy.normalizeBaseUrl("https://"))

        assertEquals(
            "https://nio-cast.wnli.cc/api/app/latest",
            AppUpdatePolicy.resolveApiLatestUrl("https://nio-cast.wnli.cc/"),
        )
        assertEquals(
            "https://nio-cast.wnli.cc/api/app/latest?fresh=1",
            AppUpdatePolicy.resolveApiLatestUrl("https://nio-cast.wnli.cc/", forceFresh = true),
        )
    }

    @Test
    fun resolveApkDownloadUrlPrefersVersionedPathAndSupportsAbsoluteUrl() {
        val rel = sampleRelease()
        assertEquals(
            "https://nio-cast.wnli.cc/download/niocast-v1.0.5.apk",
            AppUpdatePolicy.resolveApkDownloadUrl("https://nio-cast.wnli.cc/", rel),
        )

        val noVersioned = sampleRelease(versionedDownloadUrl = "", downloadUrl = "download/niocast-latest.apk")
        assertEquals(
            "https://nio-cast.wnli.cc/download/niocast-latest.apk",
            AppUpdatePolicy.resolveApkDownloadUrl("https://nio-cast.wnli.cc", noVersioned),
        )

        val absolute = sampleRelease(versionedDownloadUrl = "https://cdn.example.com/app.apk")
        assertEquals(
            "https://cdn.example.com/app.apk",
            AppUpdatePolicy.resolveApkDownloadUrl("", absolute),
        )
    }

    @Test
    fun shouldAutoCheckRespectsToggleServerUrlAndCooldown() {
        val base = "https://nio-cast.wnli.cc"
        val now = 10_000_000L

        assertEquals(2 * 60 * 1000L, AppUpdatePolicy.AUTO_CHECK_COOLDOWN_MS)
        assertFalse(AppUpdatePolicy.shouldAutoCheck(false, base, 0L, now))
        assertFalse(AppUpdatePolicy.shouldAutoCheck(true, "", 0L, now))
        assertTrue(AppUpdatePolicy.shouldAutoCheck(true, base, 0L, now))
        assertFalse(
            AppUpdatePolicy.shouldAutoCheck(
                autoCheckEnabled = true,
                serverBaseUrl = base,
                lastCheckedAtMs = now - AppUpdatePolicy.AUTO_CHECK_COOLDOWN_MS + 1_000L,
                nowMs = now,
            ),
        )
        assertTrue(
            AppUpdatePolicy.shouldAutoCheck(
                autoCheckEnabled = true,
                serverBaseUrl = base,
                lastCheckedAtMs = now - AppUpdatePolicy.AUTO_CHECK_COOLDOWN_MS + 1_000L,
                nowMs = now,
                bypassCooldown = true,
            ),
        )
        assertFalse(
            AppUpdatePolicy.shouldAutoCheck(
                autoCheckEnabled = false,
                serverBaseUrl = base,
                lastCheckedAtMs = now - 1_000L,
                nowMs = now,
                bypassCooldown = true,
            ),
        )
        assertFalse(
            AppUpdatePolicy.shouldAutoCheck(
                autoCheckEnabled = true,
                serverBaseUrl = "",
                lastCheckedAtMs = now - 1_000L,
                nowMs = now,
                bypassCooldown = true,
            ),
        )
        assertTrue(
            AppUpdatePolicy.shouldAutoCheck(
                autoCheckEnabled = true,
                serverBaseUrl = base,
                lastCheckedAtMs = now - AppUpdatePolicy.AUTO_CHECK_COOLDOWN_MS,
                nowMs = now,
            ),
        )
        // Clock moved backwards should still allow check
        assertTrue(AppUpdatePolicy.shouldAutoCheck(true, base, now + 60_000L, now))
    }

    @Test
    fun evaluateUpdateComparesVersionCodeSkipAndMandatoryRules() {
        val remote = sampleRelease(versionName = "1.0.5", versionCode = 105, minVersionCode = 0)

        assertTrue(
            AppUpdatePolicy.evaluateUpdate(105, "1.0.5", remote, 0) is UpdateAvailability.UpToDate,
        )
        assertTrue(
            AppUpdatePolicy.evaluateUpdate(106, "1.0.6", remote, 0) is UpdateAvailability.UpToDate,
        )
        assertTrue(
            AppUpdatePolicy.evaluateUpdate(100, "1.0.0", null, 0) is UpdateAvailability.UpToDate,
        )

        val avail = AppUpdatePolicy.evaluateUpdate(104, "1.0.4", remote, skippedVersionCode = 0)
        assertTrue(avail is UpdateAvailability.Available)
        avail as UpdateAvailability.Available
        assertFalse(avail.mandatory)
        assertFalse(avail.skipped)

        val skipped = AppUpdatePolicy.evaluateUpdate(104, "1.0.4", remote, skippedVersionCode = 105)
        assertTrue(skipped is UpdateAvailability.Available && skipped.skipped && !skipped.mandatory)

        // Mandatory update overrides skipped state
        val mandatoryRemote = sampleRelease(versionName = "2.0.0", versionCode = 200, minVersionCode = 150)
        val mandatoryRes = AppUpdatePolicy.evaluateUpdate(140, "1.0.40", mandatoryRemote, skippedVersionCode = 200)
        assertTrue(mandatoryRes is UpdateAvailability.Available)
        mandatoryRes as UpdateAvailability.Available
        assertTrue(mandatoryRes.mandatory)
        assertFalse(mandatoryRes.skipped)

        // Fallback to semver only when remote versionCode is absent/0
        val semverOnly = sampleRelease(versionName = "1.2.0", versionCode = 0)
        assertTrue(
            AppUpdatePolicy.evaluateUpdate(100, "1.1.9", semverOnly, 0) is UpdateAvailability.Available,
        )
        assertTrue(
            AppUpdatePolicy.evaluateUpdate(100, "1.2.0", semverOnly, 0) is UpdateAvailability.UpToDate,
        )
    }

    @Test
    fun compareSemverOrdersNumericAndPrereleaseCorrectly() {
        assertTrue(AppUpdatePolicy.compareSemver("1.2.10", "1.2.3") > 0)
        assertEquals(0, AppUpdatePolicy.compareSemver("v1.2.0", "1.2"))
        assertTrue(AppUpdatePolicy.compareSemver("1.0.0", "1.0.0-beta.1") > 0)
        assertTrue(AppUpdatePolicy.compareSemver("1.0.0-alpha", "1.0.0-beta") < 0)
    }

    @Test
    fun sanitizeApkFileNameBlocksTraversalAndEnsuresApkSuffix() {
        assertEquals(
            "niocast-v1.0.5.apk",
            AppUpdatePolicy.sanitizeApkFileName("../../etc/niocast-v1.0.5.apk", 105),
        )
        assertEquals(
            "my_apk_1.apk",
            AppUpdatePolicy.sanitizeApkFileName("my apk 1", 105),
        )
        assertEquals(
            "niocast-build-105.apk",
            AppUpdatePolicy.sanitizeApkFileName("...", 105),
        )
    }

    @Test
    fun checksumRangeAndFormattingHelpersWorkAsExpected() {
        val hex = "0123456789abcdef".repeat(4)
        assertTrue(AppUpdatePolicy.isChecksumValid(hex.uppercase(), hex))
        assertTrue(AppUpdatePolicy.isChecksumValid("anything", ""))
        assertFalse(AppUpdatePolicy.isChecksumValid("short", hex))
        assertFalse(AppUpdatePolicy.isChecksumValid("f".repeat(64), hex))

        assertEquals(1024L, AppUpdatePolicy.parseContentRangeStart("bytes 1024-2047/2048"))
        assertEquals(0L, AppUpdatePolicy.parseContentRangeStart("bytes 0-99/*"))
        assertNull(AppUpdatePolicy.parseContentRangeStart("invalid"))
        assertNull(AppUpdatePolicy.parseContentRangeStart(null))

        assertEquals(0.5f, AppUpdatePolicy.computeProgressFraction(50L, 100L)!!, 0.0001f)
        assertNull(AppUpdatePolicy.computeProgressFraction(50L, 0L))

        assertEquals("0 B", AppUpdatePolicy.formatBytes(0))
        assertEquals("512 B", AppUpdatePolicy.formatBytes(512))
        assertEquals("2.0 KB", AppUpdatePolicy.formatBytes(2048))
        assertEquals("1.50 MB", AppUpdatePolicy.formatBytes(1572864))

        assertEquals("", AppUpdatePolicy.formatSpeed(0))
        assertEquals("500 KB/s", AppUpdatePolicy.formatSpeed(500 * 1024L))
        assertEquals("2.5 MB/s", AppUpdatePolicy.formatSpeed((2.5 * 1024 * 1024).toLong()))
    }

    @Test
    fun resolveShowUpdateDialogPreservesLiveDialogStateAndManualOverride() {
        val rel105 = sampleRelease(versionName = "1.0.5", versionCode = 105)
        val rel106 = sampleRelease(versionName = "1.0.6", versionCode = 106)
        val hidden105 = UpdateState.UpdateAvailable(
            release = rel105,
            mandatory = false,
            showDialog = false,
            cachedApkReady = false,
        )
        val shown105 = hidden105.copy(showDialog = true)

        // Manual check always shows dialog
        assertTrue(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = true,
                isCasting = true,
                skipped = true,
                releaseVersionCode = 105,
                priorState = hidden105,
                liveState = hidden105,
            ),
        )

        // In-flight reopenDialog (liveState.showDialog = true) must not be clobbered by priorState.showDialog = false
        assertTrue(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = false,
                releaseVersionCode = 105,
                priorState = hidden105,
                liveState = shown105,
            ),
        )

        // In-flight dismissDialog (liveState.showDialog = false) must be respected
        assertFalse(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = false,
                releaseVersionCode = 105,
                priorState = shown105,
                liveState = hidden105,
            ),
        )

        // When liveState is Checking, fall back to priorState.showDialog for same version
        assertFalse(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = false,
                releaseVersionCode = 105,
                priorState = hidden105,
                liveState = UpdateState.Checking(manual = false),
            ),
        )
        assertTrue(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = false,
                releaseVersionCode = 105,
                priorState = shown105,
                liveState = UpdateState.Checking(manual = false),
            ),
        )

        // Newer release ignores prior version's hidden dialog and evaluates skipped/casting flags
        assertTrue(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = false,
                releaseVersionCode = 106,
                priorState = hidden105,
                liveState = hidden105,
            ),
        )
        assertFalse(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = false,
                skipped = true,
                releaseVersionCode = 106,
                priorState = UpdateState.Idle,
                liveState = UpdateState.Idle,
            ),
        )
        assertFalse(
            AppUpdatePolicy.resolveShowUpdateDialog(
                manual = false,
                isCasting = true,
                skipped = false,
                releaseVersionCode = 106,
                priorState = UpdateState.Idle,
                liveState = UpdateState.Idle,
            ),
        )
        // Unused variable check guard: ensure rel106 referenced cleanly
        assertEquals(106, rel106.versionCode)
    }
}
