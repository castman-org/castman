package com.niocast.update

import java.util.Locale

/**
 * Pure Kotlin policy helpers for app auto-update:
 *   - URL normalization & endpoint resolution
 *   - Cooldown gating for automatic startup checks
 *   - VersionCode + SemVer comparison and mandatory/skip evaluation
 *   - Safe APK file naming, HTTP Range parsing, SHA-256 verification, and human formatting
 *
 * Kept completely free of Android framework dependencies so every rule is covered by fast JVM unit tests.
 */
object AppUpdatePolicy {

    const val AUTO_CHECK_COOLDOWN_MS = 2 * 60 * 1000L

    private val CONTENT_RANGE_RE = Regex(
        "^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$",
        RegexOption.IGNORE_CASE,
    )
    private val HEX_64_RE = Regex("^[0-9a-fA-F]{64}$")
    private val SAFE_FILENAME_CHAR_RE = Regex("[^A-Za-z0-9._-]")

    /**
     * Normalizes a user-configured server base URL (`https://example.com/` -> `https://example.com`).
     * Returns `null` if blank or missing a valid `http://` / `https://` scheme and host.
     */
    fun normalizeBaseUrl(rawUrl: String): String? {
        val trimmed = rawUrl.trim().trimEnd('/')
        if (trimmed.isBlank()) return null
        val lower = trimmed.lowercase(Locale.US)
        val (scheme, rest) = when {
            lower.startsWith("https://") -> "https://" to trimmed.substring(8)
            lower.startsWith("http://") -> "http://" to trimmed.substring(7)
            else -> return null
        }
        val hostPart = rest.substringBefore('/').substringBefore('?').substringBefore('#')
        if (hostPart.isBlank() || hostPart.any(Char::isWhitespace)) return null
        return "$scheme$rest"
    }

    /**
     * Builds the `/api/app/latest` check endpoint URL from the configured Worker base URL.
     */
    fun resolveApiLatestUrl(serverBaseUrl: String, forceFresh: Boolean = false): String? {
        val base = normalizeBaseUrl(serverBaseUrl) ?: return null
        return if (forceFresh) "$base/api/app/latest?fresh=1" else "$base/api/app/latest"
    }

    /**
     * Resolves the preferred APK download URL (favoring the versioned CDN-cached URL over the mutable latest alias).
     */
    fun resolveApkDownloadUrl(serverBaseUrl: String, release: AppReleaseInfo): String? {
        val candidate = release.versionedDownloadUrl.trim().ifBlank { release.downloadUrl.trim() }
        if (candidate.isBlank()) return null
        val lower = candidate.lowercase(Locale.US)
        if (lower.startsWith("https://") || lower.startsWith("http://")) {
            return candidate
        }
        val base = normalizeBaseUrl(serverBaseUrl) ?: return null
        val normalizedPath = if (candidate.startsWith("/")) candidate else "/$candidate"
        return "$base$normalizedPath"
    }

    /**
     * Returns true when a silent startup update check should execute.
     */
    fun shouldAutoCheck(
        autoCheckEnabled: Boolean,
        serverBaseUrl: String,
        lastCheckedAtMs: Long,
        nowMs: Long,
        cooldownMs: Long = AUTO_CHECK_COOLDOWN_MS,
        bypassCooldown: Boolean = false,
    ): Boolean {
        if (!autoCheckEnabled) return false
        if (normalizeBaseUrl(serverBaseUrl) == null) return false
        if (bypassCooldown) return true
        if (lastCheckedAtMs <= 0L) return true
        if (nowMs < lastCheckedAtMs) return true
        return (nowMs - lastCheckedAtMs) >= cooldownMs
    }

    /**
     * Determines whether [remote] is newer than the installed app, whether it is mandatory,
     * and whether the user previously chose to skip it.
     */
    fun evaluateUpdate(
        currentVersionCode: Int,
        currentVersionName: String,
        remote: AppReleaseInfo?,
        skippedVersionCode: Int,
    ): UpdateAvailability {
        if (remote == null) {
            return UpdateAvailability.UpToDate(currentVersionName, currentVersionCode, null)
        }
        val isNewer = when {
            remote.versionCode > 0 -> remote.versionCode > currentVersionCode
            else -> compareSemver(remote.versionName, currentVersionName) > 0
        }
        if (!isNewer) {
            return UpdateAvailability.UpToDate(currentVersionName, currentVersionCode, remote)
        }
        val mandatory = remote.minVersionCode > 0 && currentVersionCode < remote.minVersionCode
        val skipped = !mandatory && remote.versionCode > 0 && skippedVersionCode >= remote.versionCode
        return UpdateAvailability.Available(
            release = remote,
            mandatory = mandatory,
            skipped = skipped,
        )
    }

    /**
     * Resolves whether the update prompt dialog should be shown when an update check reports an
     * available release, preserving any in-flight user interaction on [liveState] (such as
     * reopening or dismissing the dialog while a background check was running).
     */
    fun resolveShowUpdateDialog(
        manual: Boolean,
        isCasting: Boolean,
        skipped: Boolean,
        releaseVersionCode: Int,
        priorState: UpdateState,
        liveState: UpdateState,
    ): Boolean {
        if (manual) return true
        val existing = (liveState as? UpdateState.UpdateAvailable)
            ?: (priorState as? UpdateState.UpdateAvailable)
        if (existing != null && existing.release.versionCode == releaseVersionCode) {
            return existing.showDialog
        }
        return !skipped && !isCasting
    }

    /**
     * Compares two semantic version strings (e.g. `1.2.10` vs `v1.2.3`, handling optional `-pre` tags).
     */
    fun compareSemver(a: String, b: String): Int {
        val cleanA = a.trim().removePrefix("v").removePrefix("V")
        val cleanB = b.trim().removePrefix("v").removePrefix("V")
        val coreA = cleanA.substringBefore('-')
        val coreB = cleanB.substringBefore('-')
        val preA = cleanA.substringAfter('-', "")
        val preB = cleanB.substringAfter('-', "")

        val partsA = coreA.split('.').map { it.toIntOrNull() ?: 0 }
        val partsB = coreB.split('.').map { it.toIntOrNull() ?: 0 }
        val maxLen = maxOf(partsA.size, partsB.size)
        for (i in 0 until maxLen) {
            val va = partsA.getOrElse(i) { 0 }
            val vb = partsB.getOrElse(i) { 0 }
            if (va != vb) return va.compareTo(vb)
        }
        return when {
            preA.isEmpty() && preB.isNotEmpty() -> 1
            preA.isNotEmpty() && preB.isEmpty() -> -1
            else -> preA.compareTo(preB)
        }
    }

    /**
     * Produces a safe, path-traversal-free `.apk` filename suitable for storing under `cacheDir/updates/`.
     */
    fun sanitizeApkFileName(rawName: String, versionCode: Int): String {
        val leaf = rawName.trim()
            .substringAfterLast('/')
            .substringAfterLast('\\')
        val cleaned = SAFE_FILENAME_CHAR_RE.replace(leaf, "_")
            .trimStart('.')
        val fallback = "niocast-build-${versionCode.coerceAtLeast(1)}.apk"
        if (cleaned.isBlank() || cleaned == "." || cleaned == "..") {
            return fallback
        }
        return if (cleaned.lowercase(Locale.US).endsWith(".apk")) cleaned else "$cleaned.apk"
    }

    /**
     * Validates a computed SHA-256 hex digest against the manifest's expected digest.
     * If [expectedHex] is blank (manifest omitted checksum), returns true; otherwise requires an exact 64-char hex match.
     */
    fun isChecksumValid(actualHex: String, expectedHex: String): Boolean {
        val expected = expectedHex.trim()
        if (expected.isEmpty()) return true
        val actual = actualHex.trim()
        if (!HEX_64_RE.matches(expected) || !HEX_64_RE.matches(actual)) return false
        return actual.equals(expected, ignoreCase = true)
    }

    /**
     * Parses the starting byte offset from an HTTP `Content-Range: bytes start-end/total` header.
     */
    fun parseContentRangeStart(contentRange: String?): Long? {
        if (contentRange.isNullOrBlank()) return null
        val match = CONTENT_RANGE_RE.matchEntire(contentRange.trim()) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    /**
     * Computes clamped `[0f, 1f]` download progress, or `null` when total size is unknown.
     */
    fun computeProgressFraction(downloadedBytes: Long, totalBytes: Long): Float? {
        if (totalBytes <= 0L) return null
        return (downloadedBytes.toDouble() / totalBytes.toDouble()).toFloat().coerceIn(0f, 1f)
    }

    fun formatBytes(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        return when {
            bytes < 1024L -> "$bytes B"
            bytes < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
            else -> String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
        }
    }

    fun formatSpeed(bytesPerSec: Long): String {
        if (bytesPerSec <= 0L) return ""
        return when {
            bytesPerSec < 1024L -> "$bytesPerSec B/s"
            bytesPerSec < 1024L * 1024L -> String.format(Locale.US, "%.0f KB/s", bytesPerSec / 1024.0)
            else -> String.format(Locale.US, "%.1f MB/s", bytesPerSec / (1024.0 * 1024.0))
        }
    }
}
