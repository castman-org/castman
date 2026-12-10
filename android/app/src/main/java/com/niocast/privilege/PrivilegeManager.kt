package com.niocast.privilege

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.niocast.BuildConfig
import com.niocast.daemon.DisplayHostDaemon
import com.niocast.network.HotspotWifiSnapshot
import org.json.JSONObject
import java.net.InetSocketAddress
import java.net.Socket

enum class ActivationMethod(val wireValue: String) {
    NONE("none"),
    WIRELESS_ADB("wireless_adb"),
    ADB_TCPIP("adb_tcpip"),
}

data class ActivationSnapshot(
    val activeStatus: Int, // 0=dev off, 1=usb debug off, 2=need activation, 3=ready
    val method: ActivationMethod,
    val wirelessPaired: Boolean = false,
    val brand: String = Build.BRAND ?: "",
    val model: String = Build.MODEL ?: "",
    val appVersionName: String = BuildConfig.VERSION_NAME,
    val appVersionCode: Int = BuildConfig.VERSION_CODE,
    val miuiInputAllowed: Boolean? = null,
) {
    /**
     * Serializes to the frozen `DeviceReadinessPayload` schema in `shared/src/protocol.ts`.
     */
    fun toDeviceReadinessJson(wifi: HotspotWifiSnapshot): JSONObject = JSONObject().apply {
        put("readyState", activeStatus)
        put("activationMode", method.wireValue)
        put("brand", brand)
        put("model", model)
        put("appVersionName", appVersionName)
        put("appVersionCode", appVersionCode)
        if (miuiInputAllowed != null) {
            put("miuiInputAllowed", miuiInputAllowed)
        }
        put("wifiConnected", wifi.wifiConnected)
        put("wifiBand", wifi.wifiBand)
        if (!wifi.wifiIp.isNullOrBlank()) {
            put("wifiIp", wifi.wifiIp)
            put("wifiPrefixLength", wifi.prefixLength)
        }
    }
}

/**
 * Dual-mode privilege manager:
 *   1) Built-in Android 11+ Wireless Debugging (cable-free, pure on-device TLSv1.3 pairing)
 *   2) Local ADB 127.0.0.1:5555 (activated via WebUSB or `adb tcpip 5555`)
 */
class PrivilegeManager(private val context: Context) {

    companion object {
        private const val PREFS_NAME = "niocast_privilege"
        private const val KEY_WIRELESS_PAIRED = "wireless_paired"
        private const val KEY_DAEMON_BOOT_COUNT = "daemon_boot_count"
        private const val KEY_LAST_CONNECT_PORT = "last_connect_port"

        internal fun buildDaemonLaunchCommandForApk(apkPath: String): String {
            // Split class name so `pkill -f` never matches the launching shell's own command line,
            // allowing re-activation after an APK update to cleanly replace any stale DisplayHostDaemon.
            return "P=com.niocast.daemon; S=DisplayHostDaemon; " +
                "pkill -f \"app_process.*\${P}\\.\${S}\" 2>/dev/null; " +
                "(sleep 0.3 2>/dev/null || sleep 1); " +
                "CLASSPATH=\"$apkPath\" exec app_process / \"\${P}.\${S}\""
        }
    }

    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val localAdb = LocalAdbClient(context.applicationContext)

    fun isWirelessPaired(): Boolean = prefs.getBoolean(KEY_WIRELESS_PAIRED, false)

    fun markWirelessPaired(paired: Boolean = true) {
        prefs.edit().putBoolean(KEY_WIRELESS_PAIRED, paired).apply()
    }

    fun markDaemonActivatedThisBoot(connectPort: Int = 0) {
        val edit = prefs.edit().putInt(KEY_DAEMON_BOOT_COUNT, currentBootCount())
        if (connectPort > 0) edit.putInt(KEY_LAST_CONNECT_PORT, connectPort)
        edit.apply()
    }

    fun isDaemonActivatedThisBoot(): Boolean {
        val saved = prefs.getInt(KEY_DAEMON_BOOT_COUNT, -1)
        return saved > 0 && saved == currentBootCount()
    }

    fun probeActivation(): ActivationSnapshot {
        val xiaomiInput = checkXiaomiAdbInput()
        val paired = isWirelessPaired()

        // If built-in wireless ADB already booted DisplayHostDaemon in this boot cycle, we're ready even
        // if Wireless Debugging was later turned off.
        if (paired && isDaemonActivatedThisBoot()) {
            return ActivationSnapshot(
                activeStatus = 3,
                method = ActivationMethod.WIRELESS_ADB,
                wirelessPaired = true,
                miuiInputAllowed = xiaomiInput,
            )
        }

        if (localAdb.isTcpip5555Listening()) {
            return ActivationSnapshot(
                activeStatus = 3,
                method = ActivationMethod.ADB_TCPIP,
                wirelessPaired = paired,
                miuiInputAllowed = xiaomiInput,
            )
        }

        val devEnabled = Settings.Global.getInt(
            context.contentResolver,
            Settings.Global.DEVELOPMENT_SETTINGS_ENABLED,
            0,
        ) == 1
        if (!devEnabled) {
            return ActivationSnapshot(0, ActivationMethod.NONE, paired, miuiInputAllowed = xiaomiInput)
        }

        val adbEnabled = Settings.Global.getInt(
            context.contentResolver,
            Settings.Global.ADB_ENABLED,
            0,
        ) == 1
        if (!adbEnabled && !paired) {
            return ActivationSnapshot(1, ActivationMethod.NONE, paired, miuiInputAllowed = xiaomiInput)
        }

        return ActivationSnapshot(2, ActivationMethod.NONE, paired, miuiInputAllowed = xiaomiInput)
    }

    /**
     * Connects to the phone's local Android 11+ Wireless Debugging TLS port (discovered via mDNS
     * or provided manually) and launches `DisplayHostDaemon` under shell UID 2000.
     */
    fun activateViaWirelessAdb(explicitConnectPort: Int = 0): Pair<Boolean, String> {
        val port = when {
            explicitConnectPort > 0 -> explicitConnectPort
            else -> {
                val discovered = WirelessAdbMdns.discoverConnectPortBlocking(context, 4000L)
                if (discovered > 0) {
                    discovered
                } else {
                    val cached = prefs.getInt(KEY_LAST_CONNECT_PORT, 0)
                    if (cached > 0 && localAdb.isPortListening("127.0.0.1", cached, 500)) cached else 0
                }
            }
        }
        if (port <= 0) {
            return Pair(false, "未发现本机无线调试端口，请确认已在开发者选项中打开「无线调试」并连接了 Wi-Fi")
        }

        val launchCmd = buildDaemonLaunchCommand()
        val ok = localAdb.execShellAsync(launchCmd, "127.0.0.1", port)
        if (!ok) {
            return Pair(false, "无线调试 TLS 握手失败（端口 $port），请先使用 6 位配对码完成一次配对")
        }

        // Wait briefly for any previous DisplayHostDaemon to exit and the new one to bind 127.0.0.1:39481
        Thread.sleep(450)
        val ready = waitForDaemonPortListening()
        if (!ready) {
            return Pair(false, "ADB 命令已发送，但后台服务启动超时，请重试")
        }

        markWirelessPaired(true)
        markDaemonActivatedThisBoot(port)
        return Pair(true, "已通过本机无线调试（端口 $port）激活！重启手机前无需再次激活")
    }

    /**
     * Ensures `DisplayHostDaemon` is running under shell UID and returns a connected loopback TCP Socket.
     */
    fun ensureDaemonAndConnect(): Socket? {
        connectDaemonSocket()?.let { return it }

        val launchCmd = buildDaemonLaunchCommand()

        val launched = when {
            localAdb.isTcpip5555Listening() -> localAdb.execShellAsync(launchCmd, "127.0.0.1", 5555)
            isWirelessPaired() -> {
                val port = WirelessAdbMdns.discoverConnectPortBlocking(context, 3000L)
                if (port > 0 && localAdb.execShellAsync(launchCmd, "127.0.0.1", port)) {
                    markDaemonActivatedThisBoot(port)
                    true
                } else {
                    false
                }
            }
            else -> false
        }

        if (!launched) return null

        // Retry connecting to 127.0.0.1:39481 while app_process boots
        repeat(25) {
            Thread.sleep(150)
            connectDaemonSocket()?.let { return it }
        }
        return null
    }

    private fun buildDaemonLaunchCommand(): String {
        return buildDaemonLaunchCommandForApk(context.applicationInfo.sourceDir)
    }

    private fun waitForDaemonPortListening(): Boolean {
        repeat(25) {
            if (localAdb.isPortListening("127.0.0.1", DisplayHostDaemon.DAEMON_PORT, 250)) {
                return true
            }
            Thread.sleep(150)
        }
        return false
    }

    private fun connectDaemonSocket(): Socket? {
        return try {
            val socket = Socket()
            socket.tcpNoDelay = true
            socket.receiveBufferSize = 512 * 1024
            socket.sendBufferSize = 128 * 1024
            socket.connect(InetSocketAddress("127.0.0.1", DisplayHostDaemon.DAEMON_PORT), 600)
            socket
        } catch (_: Throwable) {
            null
        }
    }

    private fun currentBootCount(): Int {
        return try {
            Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, 1)
        } catch (_: Throwable) {
            1
        }
    }

    private fun checkXiaomiAdbInput(): Boolean? {
        if (!Build.BRAND.equals("xiaomi", ignoreCase = true) &&
            !Build.BRAND.equals("redmi", ignoreCase = true) &&
            !Build.BRAND.equals("poco", ignoreCase = true)
        ) {
            return null
        }
        return try {
            val cls = Class.forName("android.os.SystemProperties")
            val get = cls.getMethod("get", String::class.java, String::class.java)
            val v = get.invoke(null, "persist.security.adbinput", "0") as? String
            v == "1"
        } catch (_: Throwable) {
            null
        }
    }
}
