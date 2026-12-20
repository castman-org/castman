package org.castman.update

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.castman.BuildConfig
import org.castman.ui.MainActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.coroutineContext

/**
 * Application-scoped self-updater backed by the deployed Cloudflare Worker release endpoints:
 *   - `GET /api/app/latest` (version metadata, release notes, SHA-256, optional `minVersionCode`)
 *   - `GET /download/<fileName>.apk` (Cloudflare Edge CDN cached APK with HTTP Range resume)
 *
 * Responsibilities:
 *   1. Automatic startup update checks with cooldown & user toggle.
 *   2. Resumable OkHttp streaming downloads that survive Activity recreation / backgrounding.
 *   3. Mandatory SHA-256 integrity verification and package/signing-certificate pre-flight validation.
 *   4. Safe Android 8–15 installation via [FileProvider] and `REQUEST_INSTALL_PACKAGES` flow.
 *   5. Automatic cleanup of obsolete downloaded APKs after upgrade.
 */
class AppUpdateManager private constructor(context: Context) {

    companion object {
        private const val TAG = "AppUpdateMgr"
        private const val PREFS_NAME = "castman_updater"
        private const val KEY_AUTO_CHECK = "auto_check_enabled"
        private const val KEY_LAST_CHECK_MS = "last_check_ms"
        private const val KEY_SKIPPED_VERSION_CODE = "skipped_version_code"

        private const val UPDATES_SUBDIR = "updates/" + BuildConfig.CHANNEL
        private const val CHANNEL_ID = "castman_app_update"
        private const val NOTIF_ID = 301
        private const val PART_MAX_AGE_MS = 24 * 60 * 60 * 1000L

        @Volatile
        private var instance: AppUpdateManager? = null

        fun getInstance(context: Context): AppUpdateManager {
            return instance ?: synchronized(this) {
                instance ?: AppUpdateManager(context.applicationContext).also { instance = it }
            }
        }
    }

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(if (org.castman.Channel.PREVIEW) "preview_updater" else PREFS_NAME, Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    private val _state = MutableStateFlow<UpdateState>(UpdateState.Idle)
    val state: StateFlow<UpdateState> = _state

    private val _autoCheckEnabled = MutableStateFlow(prefs.getBoolean(KEY_AUTO_CHECK, true))
    val autoCheckEnabled: StateFlow<Boolean> = _autoCheckEnabled

    private val checkLock = Any()

    @Volatile
    private var checkJob: Job? = null

    @Volatile
    private var downloadJob: Job? = null

    @Volatile
    private var activeCall: Call? = null

    @Volatile
    private var activeCheckCall: Call? = null

    @Volatile
    private var checkInFlight: Boolean = false

    private val checkGeneration = AtomicLong(0L)

    @Volatile
    private var hasCompletedAutoCheckThisProcess: Boolean = false

    @Volatile
    private var lastServerUrl: String = BuildConfig.DEFAULT_SERVER_URL

    init {
        ensureNotificationChannel()
    }

    fun setAutoCheckEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_AUTO_CHECK, enabled).apply()
        _autoCheckEnabled.value = enabled
    }

    fun canRequestPackageInstalls(): Boolean {
        return try {
            appContext.packageManager.canRequestPackageInstalls()
        } catch (_: Throwable) {
            true
        }
    }

    fun dismissDialog() {
        val current = _state.value
        if (current is UpdateState.UpdateAvailable && current.showDialog) {
            _state.value = current.copy(showDialog = false)
        }
    }

    fun reopenDialog() {
        val current = _state.value
        if (current is UpdateState.UpdateAvailable && !current.showDialog) {
            _state.value = current.copy(showDialog = true)
        }
    }

    fun skipVersion(versionCode: Int) {
        if (versionCode > 0) {
            prefs.edit().putInt(KEY_SKIPPED_VERSION_CODE, versionCode).apply()
        }
        val current = _state.value
        if (current is UpdateState.UpdateAvailable &&
            current.release.versionCode == versionCode &&
            !current.mandatory
        ) {
            _state.value = current.copy(showDialog = false)
        }
    }

    fun consumeAutoTriggerInstall() {
        val current = _state.value
        if (current is UpdateState.ReadyToInstall && current.autoTriggerInstall) {
            _state.value = current.copy(autoTriggerInstall = false)
        }
    }

    /**
     * Deletes previously downloaded APK files that are already installed (`<= VERSION_CODE`)
     * and abandoned `.part` files older than 24 hours.
     */
    fun cleanupObsoleteApksAsync() {
        scope.launch {
            cleanupObsoleteApksInternal()
        }
    }

    /**
     * Performs a silent startup/resume update check if enabled and past the cooldown window
     * (or bypassing cooldown on cold launch / before the first successful check completes).
     */
    fun autoCheckIfNeeded(
        serverUrl: String,
        isCasting: Boolean,
        isColdLaunch: Boolean = false,
    ) {
        val effectiveUrl = BuildConfig.DEFAULT_SERVER_URL
        val bypassCooldown = isColdLaunch || !hasCompletedAutoCheckThisProcess
        val shouldRun = AppUpdatePolicy.shouldAutoCheck(
            autoCheckEnabled = _autoCheckEnabled.value,
            serverBaseUrl = effectiveUrl,
            lastCheckedAtMs = prefs.getLong(KEY_LAST_CHECK_MS, 0L),
            nowMs = System.currentTimeMillis(),
            bypassCooldown = bypassCooldown,
        )
        if (!shouldRun) return
        checkForUpdates(effectiveUrl, manual = false, isCasting = isCasting)
    }

    /**
     * Checks `GET <serverUrl>/api/app/latest` for a newer APK release.
     */
    fun switchChannel(isCasting: Boolean) {
        if (!isCasting) checkForUpdates(BuildConfig.DEFAULT_SERVER_URL, true, false, switching = true)
    }

    fun checkForUpdates(serverUrl: String, manual: Boolean, isCasting: Boolean, switching: Boolean = false) {
        val effectiveUrl = BuildConfig.DEFAULT_SERVER_URL
        val apiUrl = if (switching) {
            "${org.castman.Channel.DOWNLOAD}/api/app/${org.castman.Channel.other}"
        } else AppUpdatePolicy.resolveApiLatestUrl(effectiveUrl, forceFresh = true)
        if (apiUrl == null) {
            if (manual) {
                synchronized(checkLock) {
                    val live = _state.value
                    if (live !is UpdateState.Downloading && live !is UpdateState.Verifying) {
                        _state.value = UpdateState.Error("请先在上方填写有效的 Cloudflare Worker 服务地址（https://...）")
                    }
                }
            }
            return
        }

        val priorState: UpdateState
        val gen: Long
        synchronized(checkLock) {
            val current = _state.value
            if (current is UpdateState.Downloading || current is UpdateState.Verifying) {
                return
            }
            if (!manual && (checkInFlight || current is UpdateState.Checking || current is UpdateState.ReadyToInstall)) {
                return
            }
            priorState = current
            lastServerUrl = effectiveUrl
            gen = checkGeneration.incrementAndGet()
            checkInFlight = true
            activeCheckCall?.cancel()
            activeCheckCall = null
            checkJob?.cancel()
            if (manual || priorState !is UpdateState.UpdateAvailable) {
                _state.value = UpdateState.Checking(manual = manual)
            }
        }

        checkJob = scope.launch {
            try {
                val reqBuilder = Request.Builder()
                    .url(apiUrl)
                    .header("Accept", "application/json")
                    .cacheControl(CacheControl.FORCE_NETWORK)

                val call = http.newCall(reqBuilder.build())
                synchronized(checkLock) {
                    if (gen != checkGeneration.get()) return@launch
                    activeCheckCall = call
                }

                val release = call.execute().use { resp ->
                    if (!resp.isSuccessful) {
                        throw IOException("HTTP ${resp.code}")
                    }
                    val bodyStr = resp.body?.string().orEmpty()
                    parseLatestRelease(bodyStr)
                }

                coroutineContext.ensureActive()
                if (gen != checkGeneration.get()) return@launch

                val target = if (switching) org.castman.Channel.other else BuildConfig.CHANNEL
                if (release != null && release.channel != target) throw IOException("更新渠道不匹配")
                if (switching) {
                    if (release == null || release.versionCode < BuildConfig.VERSION_CODE ||
                        !release.sha256.matches(Regex("[0-9a-fA-F]{64}"))) {
                        throw IOException("暂无可切换的兼容版本，请稍后再试")
                    }
                    synchronized(checkLock) {
                        if (gen != checkGeneration.get()) return@launch
                        startDownload(effectiveUrl, release)
                    }
                    return@launch
                }
                val nowMs = System.currentTimeMillis()
                if (release == null) {
                    synchronized(checkLock) {
                        if (gen != checkGeneration.get()) return@launch
                        val liveState = _state.value
                        if (liveState is UpdateState.Downloading ||
                            liveState is UpdateState.Verifying ||
                            liveState is UpdateState.ReadyToInstall
                        ) {
                            return@launch
                        }
                        prefs.edit().putLong(KEY_LAST_CHECK_MS, nowMs).apply()
                        hasCompletedAutoCheckThisProcess = true
                        _state.value = if (manual) {
                            UpdateState.UpToDate(
                                currentVersionName = BuildConfig.VERSION_NAME,
                                currentVersionCode = BuildConfig.VERSION_CODE,
                                checkedAtMs = nowMs,
                                serverHasRelease = false,
                            )
                        } else {
                            UpdateState.Idle
                        }
                    }
                    return@launch
                }

                val skippedCode = prefs.getInt(KEY_SKIPPED_VERSION_CODE, 0)
                val evaluation = AppUpdatePolicy.evaluateUpdate(
                    currentVersionCode = BuildConfig.VERSION_CODE,
                    currentVersionName = BuildConfig.VERSION_NAME,
                    remote = release,
                    skippedVersionCode = skippedCode,
                )
                val cachedFile = when (evaluation) {
                    is UpdateAvailability.UpToDate -> {
                        cleanupObsoleteApksInternal()
                        null
                    }
                    is UpdateAvailability.Available -> findVerifiedCachedApk(evaluation.release)
                }

                coroutineContext.ensureActive()
                synchronized(checkLock) {
                    if (gen != checkGeneration.get()) return@launch
                    val liveState = _state.value
                    if (liveState is UpdateState.Downloading ||
                        liveState is UpdateState.Verifying ||
                        liveState is UpdateState.ReadyToInstall
                    ) {
                        return@launch
                    }

                    prefs.edit().putLong(KEY_LAST_CHECK_MS, nowMs).apply()
                    hasCompletedAutoCheckThisProcess = true

                    when (evaluation) {
                        is UpdateAvailability.UpToDate -> {
                            _state.value = UpdateState.UpToDate(
                                currentVersionName = BuildConfig.VERSION_NAME,
                                currentVersionCode = BuildConfig.VERSION_CODE,
                                checkedAtMs = nowMs,
                                serverHasRelease = true,
                            )
                        }

                        is UpdateAvailability.Available -> {
                            val showDialog = AppUpdatePolicy.resolveShowUpdateDialog(
                                manual = manual,
                                isCasting = isCasting,
                                skipped = evaluation.skipped,
                                releaseVersionCode = evaluation.release.versionCode,
                                priorState = priorState,
                                liveState = liveState,
                            )
                            _state.value = UpdateState.UpdateAvailable(
                                release = evaluation.release,
                                mandatory = evaluation.mandatory,
                                showDialog = showDialog,
                                cachedApkReady = cachedFile != null,
                            )
                        }
                    }
                }
            } catch (e: CancellationException) {
                synchronized(checkLock) {
                    if (gen == checkGeneration.get() && _state.value is UpdateState.Checking) {
                        _state.value = if (priorState is UpdateState.UpdateAvailable) {
                            priorState
                        } else {
                            UpdateState.Idle
                        }
                    }
                }
                throw e
            } catch (t: Throwable) {
                Log.w(TAG, "Update check failed (manual=$manual): ${t.message}")
                synchronized(checkLock) {
                    if (gen != checkGeneration.get()) return@launch
                    val liveState = _state.value
                    if (liveState is UpdateState.Downloading ||
                        liveState is UpdateState.Verifying ||
                        liveState is UpdateState.ReadyToInstall
                    ) {
                        return@launch
                    }
                    _state.value = when {
                        manual -> UpdateState.Error("检查更新失败：${readableError(t)}")
                        liveState is UpdateState.UpdateAvailable -> liveState
                        priorState is UpdateState.UpdateAvailable -> priorState
                        else -> UpdateState.Idle
                    }
                }
            } finally {
                synchronized(checkLock) {
                    if (gen == checkGeneration.get()) {
                        checkInFlight = false
                        activeCheckCall = null
                    }
                }
            }
        }
    }

    /**
     * Downloads the release APK with HTTP Range resume, verifies SHA-256 and Android signature
     * compatibility, and transitions to [UpdateState.ReadyToInstall].
     */
    fun startDownload(serverUrl: String, release: AppReleaseInfo) {
        val current = _state.value
        if (current is UpdateState.Downloading || current is UpdateState.Verifying) {
            return
        }

        val effectiveUrl = BuildConfig.DEFAULT_SERVER_URL
        val downloadUrl = AppUpdatePolicy.resolveApkDownloadUrl(effectiveUrl, release)
        if (downloadUrl == null) {
            _state.value = UpdateState.Error("无法解析 APK 下载地址，请检查服务地址", release)
            return
        }
        lastServerUrl = effectiveUrl

        downloadJob?.cancel()
        downloadJob = scope.launch {
            try {
                // Fast path: reuse an already downloaded & SHA-256-verified APK
                val cached = findVerifiedCachedApk(release)
                if (cached != null) {
                    _state.value = UpdateState.Verifying(release)
                    validateApkForInstall(cached, release)?.let { reason ->
                        _state.value = UpdateState.Error(reason, release, canRetryDownload = false)
                        return@launch
                    }
                    onApkVerifiedReady(release, cached)
                    return@launch
                }

                val dir = ensureUpdatesDir()
                val safeName = AppUpdatePolicy.sanitizeApkFileName(release.fileName, release.versionCode)
                val targetFile = File(dir, safeName)
                val partFile = File(dir, "$safeName.part")

                // Remove stale partial files belonging to older versions
                dir.listFiles()?.forEach { f ->
                    if (f.name.endsWith(".part") && f.name != partFile.name) {
                        runCatching { f.delete() }
                    }
                }

                if (partFile.exists() && release.size > 0L && partFile.length() > release.size) {
                    runCatching { partFile.delete() }
                }

                val initialBytes = partFile.takeIf { it.exists() }?.length() ?: 0L
                _state.value = UpdateState.Downloading(
                    release = release,
                    downloadedBytes = initialBytes,
                    totalBytes = release.size,
                    speedBytesPerSec = 0L,
                )
                postDownloadNotification(release, initialBytes, release.size)

                downloadWithResume(downloadUrl, release, partFile)

                coroutineContext.ensureActive()
                _state.value = UpdateState.Verifying(release)
                postVerifyingNotification(release)

                val actualSha = computeFileSha256(partFile)
                if (!AppUpdatePolicy.isChecksumValid(actualSha, release.sha256)) {
                    runCatching { partFile.delete() }
                    cancelNotification()
                    _state.value = UpdateState.Error(
                        message = "安装包 SHA-256 完整性校验失败，文件可能已损坏，请重试下载",
                        release = release,
                        canRetryDownload = true,
                    )
                    return@launch
                }

                if (targetFile.exists()) {
                    runCatching { targetFile.delete() }
                }
                if (!partFile.renameTo(targetFile)) {
                    partFile.copyTo(targetFile, overwrite = true)
                    runCatching { partFile.delete() }
                }

                // Clean up older APKs now that the new file is safely stored
                dir.listFiles()?.forEach { f ->
                    if (f.name != targetFile.name) {
                        runCatching { f.delete() }
                    }
                }

                validateApkForInstall(targetFile, release)?.let { reason ->
                    cancelNotification()
                    _state.value = UpdateState.Error(reason, release, canRetryDownload = false)
                    return@launch
                }

                onApkVerifiedReady(release, targetFile)
            } catch (e: CancellationException) {
                cancelNotification()
                val mandatory = release.minVersionCode > 0 && BuildConfig.VERSION_CODE < release.minVersionCode
                _state.value = UpdateState.UpdateAvailable(
                    release = release,
                    mandatory = mandatory,
                    showDialog = false,
                    cachedApkReady = false,
                )
                throw e
            } catch (t: Throwable) {
                Log.w(TAG, "APK download failed: ${t.message}", t)
                cancelNotification()
                _state.value = UpdateState.Error(
                    message = "下载失败：${readableError(t)}",
                    release = release,
                    canRetryDownload = true,
                )
            } finally {
                activeCall = null
            }
        }
    }

    fun cancelDownload() {
        val current = _state.value
        activeCall?.cancel()
        activeCall = null
        downloadJob?.cancel()
        downloadJob = null
        cancelNotification()

        val rel = when (current) {
            is UpdateState.Downloading -> current.release
            is UpdateState.Verifying -> current.release
            else -> null
        }
        if (rel != null) {
            val mandatory = rel.minVersionCode > 0 && BuildConfig.VERSION_CODE < rel.minVersionCode
            _state.value = UpdateState.UpdateAvailable(
                release = rel,
                mandatory = mandatory,
                showDialog = false,
                cachedApkReady = false,
            )
        }
    }

    /**
     * Launches the Android system package installer for the verified APK via [FileProvider].
     */
    fun launchInstaller(activityContext: Context = appContext): InstallLaunchResult {
        val (release, apkFile) = when (val current = _state.value) {
            is UpdateState.ReadyToInstall -> current.release to File(current.apkFilePath)
            is UpdateState.UpdateAvailable -> {
                val cached = findVerifiedCachedApk(current.release)
                    ?: return InstallLaunchResult.Failed("安装包尚未下载完成")
                current.release to cached
            }
            else -> return InstallLaunchResult.Failed("当前没有可安装的新版本")
        }

        if (!apkFile.exists() || apkFile.length() <= 0L) {
            _state.value = UpdateState.Error("安装包文件不存在或已被清理，请重新下载", release, canRetryDownload = true)
            return InstallLaunchResult.Failed("安装包文件不存在")
        }

        validateApkForInstall(apkFile, release)?.let { return InstallLaunchResult.Failed(it) }
        if (!canRequestPackageInstalls()) {
            _state.value = UpdateState.ReadyToInstall(
                release = release,
                apkFilePath = apkFile.absolutePath,
                needsPermission = true,
                autoTriggerInstall = false,
            )
            return InstallLaunchResult.NeedUnknownSourcesPermission
        }

        return try {
            val authority = "${appContext.packageName}.fileprovider"
            val apkUri = FileProvider.getUriForFile(appContext, authority, apkFile)
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activityContext.startActivity(installIntent)
            cancelNotification()
            _state.value = UpdateState.ReadyToInstall(
                release = release,
                apkFilePath = apkFile.absolutePath,
                needsPermission = false,
                autoTriggerInstall = false,
            )
            InstallLaunchResult.Launched
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to launch installer: ${t.message}", t)
            val msg = "无法拉起系统安装器：${readableError(t)}"
            _state.value = UpdateState.Error(msg, release, canRetryDownload = false)
            InstallLaunchResult.Failed(msg)
        }
    }

    /**
     * Called when the user returns from `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`.
     * Automatically resumes launching the installer if permission was granted.
     */
    fun onReturnFromInstallPermissionSettings(activityContext: Context = appContext): InstallLaunchResult {
        val current = _state.value
        if (current !is UpdateState.ReadyToInstall) {
            return InstallLaunchResult.Failed("当前没有待安装更新")
        }
        return if (canRequestPackageInstalls()) {
            launchInstaller(activityContext)
        } else {
            _state.value = current.copy(needsPermission = true, autoTriggerInstall = false)
            InstallLaunchResult.NeedUnknownSourcesPermission
        }
    }

    // --- Internal download, verification & notification helpers ---

    private suspend fun downloadWithResume(
        downloadUrl: String,
        release: AppReleaseInfo,
        partFile: File,
    ) {
        var allowRangeRetry = true
        while (true) {
            val existingBytes = if (partFile.exists() && partFile.length() > 0L) partFile.length() else 0L
            val reqBuilder = Request.Builder()
                .url(downloadUrl)
                .header("Accept", "application/vnd.android.package-archive, */*")

            if (existingBytes > 0L) {
                reqBuilder.header("Range", "bytes=$existingBytes-")
                if (release.sha256.isNotBlank()) {
                    reqBuilder.header("If-Range", "\"${release.sha256}\"")
                }
            }

            val call = http.newCall(reqBuilder.build())
            activeCall = call

            var retryFromScratch = false
            call.execute().use { resp ->
                if (resp.code == 416 && existingBytes > 0L && allowRangeRetry) {
                    runCatching { partFile.delete() }
                    allowRangeRetry = false
                    retryFromScratch = true
                    return@use
                }

                if (resp.code != 200 && resp.code != 206) {
                    throw IOException("HTTP ${resp.code}")
                }

                // Detect mid-flight server publish so we fail fast instead of downloading mismatched bytes
                val headerSha = resp.header("X-APK-SHA256")?.trim().orEmpty()
                if (headerSha.isNotBlank() &&
                    release.sha256.isNotBlank() &&
                    !headerSha.equals(release.sha256, ignoreCase = true)
                ) {
                    runCatching { partFile.delete() }
                    throw IOException("服务端已发布更新版本，请重新检查更新")
                }

                val rangeStart = AppUpdatePolicy.parseContentRangeStart(resp.header("Content-Range"))
                val append = resp.code == 206 && existingBytes > 0L && rangeStart == existingBytes
                val startOffset = if (append) existingBytes else 0L

                val body = resp.body ?: throw IOException("响应体为空")
                val contentLen = body.contentLength()
                val totalBytes = when {
                    contentLen > 0L -> startOffset + contentLen
                    release.size > 0L -> release.size
                    else -> -1L
                }

                var downloaded = startOffset
                var lastTickMs = System.currentTimeMillis()
                var lastTickBytes = downloaded
                var lastNotifMs = 0L
                var currentSpeed = 0L

                body.byteStream().use { input ->
                    FileOutputStream(partFile, append).use { output ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            coroutineContext.ensureActive()
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            downloaded += read

                            val now = System.currentTimeMillis()
                            val elapsed = now - lastTickMs
                            if (elapsed >= 180L) {
                                val deltaBytes = downloaded - lastTickBytes
                                currentSpeed = if (elapsed > 0L) (deltaBytes * 1000L) / elapsed else 0L
                                lastTickMs = now
                                lastTickBytes = downloaded
                                _state.value = UpdateState.Downloading(
                                    release = release,
                                    downloadedBytes = downloaded,
                                    totalBytes = totalBytes,
                                    speedBytesPerSec = currentSpeed,
                                )
                                if (now - lastNotifMs >= 600L) {
                                    lastNotifMs = now
                                    postDownloadNotification(release, downloaded, totalBytes)
                                }
                            }
                        }
                        output.flush()
                    }
                }

                _state.value = UpdateState.Downloading(
                    release = release,
                    downloadedBytes = downloaded,
                    totalBytes = if (totalBytes > 0L) totalBytes else downloaded,
                    speedBytesPerSec = currentSpeed,
                )
            }

            if (!retryFromScratch) return
        }
    }

    private fun onApkVerifiedReady(release: AppReleaseInfo, apkFile: File) {
        val needsPerm = !canRequestPackageInstalls()
        postReadyNotification(release)
        _state.value = UpdateState.ReadyToInstall(
            release = release,
            apkFilePath = apkFile.absolutePath,
            needsPermission = needsPerm,
            autoTriggerInstall = true,
        )
    }

    private fun ensureUpdatesDir(): File {
        val dir = File(appContext.cacheDir, UPDATES_SUBDIR)
        if (!dir.exists()) {
            dir.mkdirs()
        }
        return dir
    }

    private fun findVerifiedCachedApk(release: AppReleaseInfo): File? {
        val dir = File(appContext.cacheDir, UPDATES_SUBDIR)
        if (!dir.exists()) return null
        val safeName = AppUpdatePolicy.sanitizeApkFileName(release.fileName, release.versionCode)
        val file = File(dir, safeName)
        if (!file.exists() || !file.isFile || file.length() <= 0L) return null
        if (release.size > 0L && file.length() != release.size) return null
        if (release.sha256.isNotBlank()) {
            val actualSha = runCatching { computeFileSha256(file) }.getOrNull() ?: return null
            if (!AppUpdatePolicy.isChecksumValid(actualSha, release.sha256)) {
                runCatching { file.delete() }
                return null
            }
        }
        return file
    }

    private fun cleanupObsoleteApksInternal() {
        val dir = File(appContext.cacheDir, UPDATES_SUBDIR)
        if (!dir.exists()) return
        val now = System.currentTimeMillis()
        val downloading = _state.value is UpdateState.Downloading || _state.value is UpdateState.Verifying
        dir.listFiles()?.forEach { file ->
            if (!file.isFile) return@forEach
            if (file.name.endsWith(".part")) {
                if (!downloading && (now - file.lastModified()) > PART_MAX_AGE_MS) {
                    runCatching { file.delete() }
                }
                return@forEach
            }
            if (file.name.endsWith(".apk")) {
                val info = getArchivePackageInfo(file.absolutePath)
                val apkVersionCode = info?.let { PackageInfoCompat.getLongVersionCode(it) } ?: -1L
                if (info == null ||
                    info.packageName != appContext.packageName ||
                    apkVersionCode <= BuildConfig.VERSION_CODE.toLong()
                ) {
                    runCatching { file.delete() }
                }
            }
        }
    }

    private fun validateApkForInstall(apkFile: File, release: AppReleaseInfo): String? {
        val archiveInfo = getArchivePackageInfo(apkFile.absolutePath)
            ?: return "下载的安装包解析失败，文件可能不完整，请重新下载"

        if (archiveInfo.packageName != appContext.packageName) {
            runCatching { apkFile.delete() }
            return "安装包包名不匹配（${archiveInfo.packageName}），已拒绝安装"
        }

        val archiveVersionCode = PackageInfoCompat.getLongVersionCode(archiveInfo)
        val channel = archiveInfo.applicationInfo?.metaData?.getString("org.castman.CHANNEL") ?: "stable"
        if (channel != release.channel || archiveVersionCode != release.versionCode.toLong() ||
            archiveInfo.versionName != release.versionName) return "安装包渠道或版本与更新清单不一致"
        if (archiveVersionCode < BuildConfig.VERSION_CODE.toLong()) {
            runCatching { apkFile.delete() }
            return "安装包版本低于当前版本，无法降级安装"
        }

        val installedDigests = getInstalledSigningDigests()
        val archiveDigests = extractSigningDigests(archiveInfo, apkFile.absolutePath)
        if (installedDigests.isEmpty() ||
            archiveDigests.isEmpty() ||
            installedDigests.intersect(archiveDigests).isEmpty()
        ) {
            return "安装包签名与当前版本不一致（例如 Debug 与 Release 签名冲突），请先卸载当前 App 后再从网页重新下载安装"
        }
        return null
    }

    private fun getArchivePackageInfo(apkPath: String): PackageInfo? {
        val pm = appContext.packageManager
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val flags = PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_META_DATA
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.getPackageArchiveInfo(apkPath, PackageManager.PackageInfoFlags.of(flags.toLong()))
                } else {
                    @Suppress("DEPRECATION")
                    pm.getPackageArchiveInfo(apkPath, flags)
                }
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNATURES or PackageManager.GET_META_DATA)
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun getInstalledSigningDigests(): Set<String> {
        val pm = appContext.packageManager
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val flags = PackageManager.GET_SIGNING_CERTIFICATES
                val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.getPackageInfo(appContext.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
                } else {
                    @Suppress("DEPRECATION")
                    pm.getPackageInfo(appContext.packageName, flags)
                }
                extractApi28Digests(pkgInfo)
            } else {
                @Suppress("DEPRECATION")
                val pkgInfo = pm.getPackageInfo(appContext.packageName, PackageManager.GET_SIGNATURES)
                @Suppress("DEPRECATION")
                hashSignatures(pkgInfo.signatures)
            }
        } catch (_: Throwable) {
            emptySet()
        }
    }

    private fun extractSigningDigests(archiveInfo: PackageInfo, apkPath: String): Set<String> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val modern = extractApi28Digests(archiveInfo)
            if (modern.isNotEmpty()) return modern
        }
        @Suppress("DEPRECATION")
        val legacy = hashSignatures(archiveInfo.signatures)
        if (legacy.isNotEmpty()) return legacy

        // Fallback on devices where GET_SIGNING_CERTIFICATES returns null signingInfo for archives
        return try {
            @Suppress("DEPRECATION")
            val fallbackInfo = appContext.packageManager.getPackageArchiveInfo(
                apkPath,
                PackageManager.GET_SIGNATURES,
            )
            @Suppress("DEPRECATION")
            hashSignatures(fallbackInfo?.signatures)
        } catch (_: Throwable) {
            emptySet()
        }
    }

    private fun extractApi28Digests(pkgInfo: PackageInfo): Set<String> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return emptySet()
        val signingInfo = pkgInfo.signingInfo ?: return emptySet()
        val sigs = if (signingInfo.hasMultipleSigners()) {
            signingInfo.apkContentsSigners
        } else {
            signingInfo.signingCertificateHistory
        }
        return hashSignatures(sigs)
    }

    private fun hashSignatures(signatures: Array<Signature>?): Set<String> {
        if (signatures.isNullOrEmpty()) return emptySet()
        val md = MessageDigest.getInstance("SHA-256")
        return signatures.map { sig ->
            md.reset()
            md.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    private fun computeFileSha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        FileInputStream(file).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun parseLatestRelease(rawJson: String): AppReleaseInfo? {
        if (rawJson.isBlank()) return null
        val json = JSONObject(rawJson)
        if (!json.optBoolean("available", false)) return null
        val versionName = json.optString("versionName", "").trim()
        val versionCode = json.optInt("versionCode", 0)
        if (versionName.isBlank() && versionCode <= 0) return null
        return AppReleaseInfo(
            channel = json.optString("channel", "stable"),
            versionName = versionName.ifBlank { versionCode.toString() },
            versionCode = versionCode,
            minVersionCode = json.optInt("minVersionCode", 0),
            fileName = json.optString("fileName", "castman-latest.apk"),
            abi = json.optString("abi", ""),
            size = json.optLong("size", 0L),
            sha256 = json.optString("sha256", "").trim(),
            releaseNotes = json.optString("releaseNotes", "").trim(),
            updatedAt = json.optString("updatedAt", "").trim(),
            downloadUrl = json.optString("downloadUrl", "/download/castman-latest.apk"),
            versionedDownloadUrl = json.optString("versionedDownloadUrl", ""),
        )
    }

    private fun readableError(t: Throwable): String {
        val msg = t.message?.trim().orEmpty()
        return msg.ifBlank { t.javaClass.simpleName }
    }

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            runCatching {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    "应用更新",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "下载与安装 castman 新版本进度提示"
                }
                appContext.getSystemService(NotificationManager::class.java)
                    ?.createNotificationChannel(ch)
            }
        }
    }

    private fun createOpenAppPendingIntent(): PendingIntent {
        val openIntent = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(
            appContext,
            301,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun postDownloadNotification(release: AppReleaseInfo, downloaded: Long, total: Long) {
        if (!canPostNotifications()) return
        runCatching {
            val pct = AppUpdatePolicy.computeProgressFraction(downloaded, total)
                ?.let { (it * 100).toInt() }
            val text = if (total > 0L && pct != null) {
                "${AppUpdatePolicy.formatBytes(downloaded)} / ${AppUpdatePolicy.formatBytes(total)} ($pct%)"
            } else {
                "已下载 ${AppUpdatePolicy.formatBytes(downloaded)}"
            }
            val builder = NotificationCompat.Builder(appContext, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle("正在下载 castman v${release.versionName}")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(createOpenAppPendingIntent())
            if (pct != null) {
                builder.setProgress(100, pct, false)
            } else {
                builder.setProgress(0, 0, true)
            }
            appContext.getSystemService(NotificationManager::class.java)
                ?.notify(NOTIF_ID, builder.build())
        }
    }

    private fun postVerifyingNotification(release: AppReleaseInfo) {
        if (!canPostNotifications()) return
        runCatching {
            val notif = NotificationCompat.Builder(appContext, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("正在校验 castman v${release.versionName}")
                .setContentText("正在核验安装包 SHA-256 与签名…")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setProgress(0, 0, true)
                .setContentIntent(createOpenAppPendingIntent())
                .build()
            appContext.getSystemService(NotificationManager::class.java)
                ?.notify(NOTIF_ID, notif)
        }
    }

    private fun postReadyNotification(release: AppReleaseInfo) {
        if (!canPostNotifications()) return
        runCatching {
            val notif = NotificationCompat.Builder(appContext, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("castman v${release.versionName} 已下载完成")
                .setContentText("点击返回应用安装新版本")
                .setAutoCancel(true)
                .setContentIntent(createOpenAppPendingIntent())
                .build()
            appContext.getSystemService(NotificationManager::class.java)
                ?.notify(NOTIF_ID, notif)
        }
    }

    private fun cancelNotification() {
        runCatching {
            appContext.getSystemService(NotificationManager::class.java)?.cancel(NOTIF_ID)
        }
    }
}
