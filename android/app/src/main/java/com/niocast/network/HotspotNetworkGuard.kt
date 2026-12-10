package com.niocast.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import com.niocast.webrtc.WebRtcSessionPolicy
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.net.Inet4Address
import java.net.NetworkInterface

data class HotspotWifiSnapshot(
    val wifiConnected: Boolean = false,
    val wifiIp: String? = null,
    val prefixLength: Int = 24,
    val wifiFreqMhz: Int? = null,
    val wifiBand: String = "unknown", // "2.4g" | "5g" | "6g" | "unknown"
    val wifiRssiDbm: Int? = null,
    val wifiLinkMbps: Int? = null,
    val hasInternet: Boolean = false,
    val interfaceName: String? = null,
)

data class NetworkMismatchDiagnosis(
    val reason: String, // "no_wifi" | "subnet_mismatch" | "mdns_masked" | "lan_blocked"
    val phoneWifiIp: String? = null,
    val carHostIp: String? = null,
    val detail: String,
)

/**
 * Monitors car-hotspot Wi-Fi state, radio metrics (band/frequency/RSSI/link speed), and
 * holds a non-internet `TRANSPORT_WIFI` network request during active casting so Android's
 * WLAN Assistant does not drop a no-internet car hotspot.
 *
 * CRITICAL: Never calls `ConnectivityManager.bindProcessToNetwork(...)`, allowing Cloudflare
 * WSS signaling to keep routing over cellular when the car hotspot lacks internet access.
 */
class HotspotNetworkGuard(context: Context) {

    companion object {
        private const val TAG = "HotspotNetGuard"

        fun freqMhzToBand(freqMhz: Int?): String {
            if (freqMhz == null || freqMhz <= 0) return "unknown"
            return when (freqMhz) {
                in 2400..2500 -> "2.4g"
                in 4900..5900 -> "5g"
                in 5925..7125 -> "6g"
                else -> "unknown"
            }
        }

        fun diagnoseNetworkMismatch(
            phoneSnapshot: HotspotWifiSnapshot,
            remoteHostIps: Collection<String>,
            sawMdnsCandidate: Boolean,
        ): NetworkMismatchDiagnosis {
            if (!phoneSnapshot.wifiConnected || phoneSnapshot.wifiIp.isNullOrBlank()) {
                return NetworkMismatchDiagnosis(
                    reason = "no_wifi",
                    phoneWifiIp = null,
                    carHostIp = remoteHostIps.firstOrNull(),
                    detail = "手机尚未连接车机 Wi-Fi 热点，请先连接车机热点后重试",
                )
            }

            val ipv4Remotes = remoteHostIps.filter { WebRtcSessionPolicy.parseIpv4ToInt(it) != null }
            if (ipv4Remotes.isNotEmpty()) {
                val anySameSubnet = ipv4Remotes.any { remoteIp ->
                    WebRtcSessionPolicy.isSameSubnet(
                        phoneSnapshot.wifiIp,
                        remoteIp,
                        phoneSnapshot.prefixLength,
                    )
                }
                if (!anySameSubnet) {
                    val carIp = ipv4Remotes.first()
                    return NetworkMismatchDiagnosis(
                        reason = "subnet_mismatch",
                        phoneWifiIp = phoneSnapshot.wifiIp,
                        carHostIp = carIp,
                        detail = "手机 Wi-Fi (${phoneSnapshot.wifiIp}) 与车机局域网 ($carIp) 不在同一网段，请确认手机已连入车机热点",
                    )
                }
            }

            if (ipv4Remotes.isEmpty() && sawMdnsCandidate) {
                return NetworkMismatchDiagnosis(
                    reason = "mdns_masked",
                    phoneWifiIp = phoneSnapshot.wifiIp,
                    carHostIp = null,
                    detail = "车机浏览器隐藏了局域网 IP（mDNS），请在车机端点击「授权局域网直连」后重试",
                )
            }

            return NetworkMismatchDiagnosis(
                reason = "lan_blocked",
                phoneWifiIp = phoneSnapshot.wifiIp,
                carHostIp = ipv4Remotes.firstOrNull(),
                detail = "热点局域网直连建立超时，请检查车机热点是否关闭了客户端隔离或防火墙",
            )
        }
    }

    private val appContext = context.applicationContext
    private val connectivityManager =
        appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val wifiManager =
        appContext.getSystemService(Context.WIFI_SERVICE) as WifiManager

    private val holdLock = Any()
    private var activeCallback: ConnectivityManager.NetworkCallback? = null

    private val _snapshot = MutableStateFlow(probeWifiStatus())
    val snapshot: StateFlow<HotspotWifiSnapshot> = _snapshot

    fun refresh(): HotspotWifiSnapshot {
        val current = probeWifiStatus()
        _snapshot.value = current
        return current
    }

    /**
     * Probes current Wi-Fi connectivity, IPv4/prefix, and radio telemetry without requiring
     * `NET_CAPABILITY_INTERNET` (so internetless car hotspots are accurately detected).
     */
    fun probeWifiStatus(): HotspotWifiSnapshot {
        val cmWifi = findWifiNetworkFromConnectivityManager()
        if (cmWifi != null) {
            return cmWifi
        }

        val ifaceFallback = findWifiFromNetworkInterfaces()
        if (ifaceFallback != null) {
            val radio = readWifiRadioMetrics(null)
            return ifaceFallback.copy(
                wifiFreqMhz = radio.freqMhz,
                wifiBand = freqMhzToBand(radio.freqMhz),
                wifiRssiDbm = radio.rssiDbm,
                wifiLinkMbps = radio.linkMbps,
            )
        }

        return HotspotWifiSnapshot(wifiConnected = false)
    }

    /**
     * Requests and holds a `TRANSPORT_WIFI` network WITHOUT `NET_CAPABILITY_INTERNET` while
     * casting is active. Does NOT call `bindProcessToNetwork`.
     */
    fun acquireWifiHold() {
        synchronized(holdLock) {
            if (activeCallback != null) {
                refresh()
                return
            }
            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()

            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    Log.i(TAG, "Wi-Fi hotspot network available (no process binding)")
                    refresh()
                }

                override fun onCapabilitiesChanged(
                    network: Network,
                    networkCapabilities: NetworkCapabilities,
                ) {
                    refresh()
                }

                override fun onLinkPropertiesChanged(
                    network: Network,
                    linkProperties: LinkProperties,
                ) {
                    refresh()
                }

                override fun onLost(network: Network) {
                    Log.w(TAG, "Wi-Fi hotspot network lost")
                    refresh()
                }
            }

            runCatching {
                connectivityManager.requestNetwork(request, callback)
                activeCallback = callback
                Log.i(TAG, "Acquired TRANSPORT_WIFI hold (without NET_CAPABILITY_INTERNET)")
            }.onFailure { t ->
                Log.w(TAG, "requestNetwork(TRANSPORT_WIFI) failed: ${t.message}")
            }
        }
        refresh()
    }

    fun releaseWifiHold() {
        synchronized(holdLock) {
            val cb = activeCallback ?: return
            activeCallback = null
            runCatching {
                connectivityManager.unregisterNetworkCallback(cb)
                Log.i(TAG, "Released TRANSPORT_WIFI hold")
            }.onFailure { t ->
                Log.w(TAG, "unregisterNetworkCallback failed: ${t.message}")
            }
        }
        refresh()
    }

    private data class WifiRadioMetrics(
        val freqMhz: Int? = null,
        val rssiDbm: Int? = null,
        val linkMbps: Int? = null,
    )

    private fun findWifiNetworkFromConnectivityManager(): HotspotWifiSnapshot? {
        return try {
            @Suppress("DEPRECATION")
            val networks = connectivityManager.allNetworks
            var best: HotspotWifiSnapshot? = null
            for (net in networks) {
                val caps = connectivityManager.getNetworkCapabilities(net) ?: continue
                if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue
                val lp = connectivityManager.getLinkProperties(net)
                val v4Link = lp?.linkAddresses?.firstOrNull { la ->
                    val addr = la.address
                    addr is Inet4Address && !addr.isLoopbackAddress
                }
                val ip = v4Link?.address?.hostAddress
                val prefix = v4Link?.prefixLength?.takeIf { it in 1..32 } ?: 24
                val radio = readWifiRadioMetrics(caps)
                val candidate = HotspotWifiSnapshot(
                    wifiConnected = true,
                    wifiIp = ip,
                    prefixLength = prefix,
                    wifiFreqMhz = radio.freqMhz,
                    wifiBand = freqMhzToBand(radio.freqMhz),
                    wifiRssiDbm = radio.rssiDbm,
                    wifiLinkMbps = radio.linkMbps,
                    hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
                    interfaceName = lp?.interfaceName,
                )
                if (best == null || (!candidate.wifiIp.isNullOrBlank() && best.wifiIp.isNullOrBlank())) {
                    best = candidate
                }
            }
            best
        } catch (t: Throwable) {
            Log.w(TAG, "probeWifiStatus CM scan failed: ${t.message}")
            null
        }
    }

    private fun readWifiRadioMetrics(caps: NetworkCapabilities?): WifiRadioMetrics {
        val info: WifiInfo? = try {
            val fromCaps = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                caps?.transportInfo as? WifiInfo
            } else {
                null
            }
            @Suppress("DEPRECATION")
            fromCaps ?: wifiManager.connectionInfo
        } catch (_: Throwable) {
            null
        }
        if (info == null) return WifiRadioMetrics()
        val freq = info.frequency.takeIf { it > 0 }
        val rssi = info.rssi.takeIf { it in -120..0 }
        val link = info.linkSpeed.takeIf { it > 0 }
        return WifiRadioMetrics(freqMhz = freq, rssiDbm = rssi, linkMbps = link)
    }

    private fun findWifiFromNetworkInterfaces(): HotspotWifiSnapshot? {
        return try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val name = iface.name?.lowercase() ?: continue
                if (!name.startsWith("wlan") && !name.startsWith("wifi") && !name.startsWith("swlan")) {
                    continue
                }
                for (ia in iface.interfaceAddresses) {
                    val addr = ia.address
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (WebRtcSessionPolicy.isPrivateIpv4(ip)) {
                            val prefix = ia.networkPrefixLength.toInt().takeIf { it in 1..32 } ?: 24
                            return HotspotWifiSnapshot(
                                wifiConnected = true,
                                wifiIp = ip,
                                prefixLength = prefix,
                                interfaceName = iface.name,
                            )
                        }
                    }
                }
            }
            null
        } catch (_: Throwable) {
            null
        }
    }
}
