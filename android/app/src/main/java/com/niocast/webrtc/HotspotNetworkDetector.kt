package com.niocast.webrtc

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log
import com.niocast.network.DiagnosticLogStore
import com.niocast.network.hotspotWifiRequest
import com.niocast.network.isPhysicalWifi
import org.webrtc.NetworkChangeDetector
import org.webrtc.NetworkChangeDetector.ConnectionType
import org.webrtc.NetworkChangeDetector.IPAddress
import org.webrtc.NetworkChangeDetector.NetworkInformation
import java.net.DatagramSocket

/**
 * Supplies native WebRTC with Wi-Fi network handles for per-socket binding.
 * The default detector omits networks without NET_CAPABILITY_INTERNET.
 */
internal class HotspotNetworkDetector(
    private val observer: NetworkChangeDetector.Observer,
    context: Context,
) : NetworkChangeDetector {
    private val connectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    @Volatile
    private var destroyed = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            if (destroyed) return
            val info = networkInfo(network, linkProperties)
            if (info != null) {
                observer.onNetworkConnect(info)
            } else {
                observer.onNetworkDisconnect(network.networkHandle)
            }
        }

        override fun onLost(network: Network) {
            if (destroyed) return
            observer.onNetworkDisconnect(network.networkHandle)
        }
    }

    private val callbackRegistered = try {
        connectivityManager.registerNetworkCallback(hotspotWifiRequest(), callback)
        true
    } catch (e: RuntimeException) {
        Log.w("HotspotNetworkDetector", "Could not observe hotspot Wi-Fi", e)
        false
    }

    // Seed WebRTC synchronously. Android delivers the initial callbacks asynchronously.
    @Suppress("DEPRECATION")
    override fun getActiveNetworkList(): List<NetworkInformation> =
        connectivityManager.allNetworks.mapNotNull { network ->
            val capabilities = connectivityManager.getNetworkCapabilities(network)
            if (capabilities?.isPhysicalWifi() != true) return@mapNotNull null
            connectivityManager.getLinkProperties(network)?.let { networkInfo(network, it) }
        }

    override fun getCurrentConnectionType(): ConnectionType =
        if (getActiveNetworkList().isEmpty()) ConnectionType.CONNECTION_NONE else ConnectionType.CONNECTION_WIFI

    override fun supportNetworkCallback(): Boolean = true

    override fun destroy() {
        destroyed = true
        if (callbackRegistered) connectivityManager.unregisterNetworkCallback(callback)
    }

    private fun networkInfo(network: Network, properties: LinkProperties): NetworkInformation? {
        val name = properties.interfaceName ?: return null
        val addresses = properties.linkAddresses.map { IPAddress(it.address.address) }.toTypedArray()
        if (addresses.isEmpty()) return null
        val canBind = canBindSocketToNetwork(network)
        if (!canBind && hasActiveVpn()) {
            DiagnosticLogStore.warn(
                "NET",
                "VPN blocks wlan0 bindSocket (allowBypass=false); falling back to system routing",
                mapOf("iface" to name),
            )
        }
        // When VPN does not call allowBypass(), android_setsocknetwork(networkHandle) fails with EPERM
        // and prevents libwebrtc from creating any UDP socket. Passing INVALID_NET_ID (-1L) lets the
        // UDP socket bind normally and follow system/VPN private-LAN bypass routes if configured.
        val handle = if (canBind) network.networkHandle else -1L
        return NetworkInformation(
            name,
            ConnectionType.CONNECTION_WIFI,
            ConnectionType.CONNECTION_UNKNOWN,
            handle,
            addresses,
        )
    }

    @Suppress("DEPRECATION")
    private fun hasActiveVpn(): Boolean {
        return try {
            connectivityManager.allNetworks.any { net ->
                connectivityManager.getNetworkCapabilities(net)
                    ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun canBindSocketToNetwork(network: Network): Boolean {
        return try {
            DatagramSocket().use { sock ->
                network.bindSocket(sock)
                true
            }
        } catch (_: Throwable) {
            false
        }
    }
}
