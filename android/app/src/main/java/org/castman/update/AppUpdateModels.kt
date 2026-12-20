package org.castman.update

/**
 * Release metadata returned by the Cloudflare Worker `GET /api/app/latest` endpoint.
 */
data class AppReleaseInfo(
    val versionName: String,
    val versionCode: Int,
    val minVersionCode: Int = 0,
    val fileName: String,
    val abi: String = "",
    val size: Long = 0L,
    val sha256: String = "",
    val releaseNotes: String = "",
    val updatedAt: String = "",
    val downloadUrl: String = "/download/castman-latest.apk",
    val versionedDownloadUrl: String = "",
    val channel: String = "stable",
)

/**
 * Pure policy evaluation outcome comparing the installed app against a remote release.
 */
sealed interface UpdateAvailability {
    data class UpToDate(
        val currentVersionName: String,
        val currentVersionCode: Int,
        val remote: AppReleaseInfo?,
    ) : UpdateAvailability

    data class Available(
        val release: AppReleaseInfo,
        val mandatory: Boolean,
        val skipped: Boolean,
    ) : UpdateAvailability
}

/**
 * Reactive UI/lifecycle state machine exposed by [AppUpdateManager].
 */
sealed interface UpdateState {
    data object Idle : UpdateState

    data class Checking(val manual: Boolean) : UpdateState

    data class UpToDate(
        val currentVersionName: String,
        val currentVersionCode: Int,
        val checkedAtMs: Long,
        val serverHasRelease: Boolean = true,
    ) : UpdateState

    data class UpdateAvailable(
        val release: AppReleaseInfo,
        val mandatory: Boolean,
        val showDialog: Boolean,
        val cachedApkReady: Boolean,
    ) : UpdateState

    data class Downloading(
        val release: AppReleaseInfo,
        val downloadedBytes: Long,
        val totalBytes: Long,
        val speedBytesPerSec: Long,
    ) : UpdateState

    data class Verifying(
        val release: AppReleaseInfo,
    ) : UpdateState

    data class ReadyToInstall(
        val release: AppReleaseInfo,
        val apkFilePath: String,
        val needsPermission: Boolean,
        val autoTriggerInstall: Boolean = false,
    ) : UpdateState

    data class Error(
        val message: String,
        val release: AppReleaseInfo? = null,
        val canRetryDownload: Boolean = false,
    ) : UpdateState
}

/**
 * Outcome of attempting to invoke the Android system package installer.
 */
sealed interface InstallLaunchResult {
    data object Launched : InstallLaunchResult
    data object NeedUnknownSourcesPermission : InstallLaunchResult
    data class Failed(val message: String) : InstallLaunchResult
}
