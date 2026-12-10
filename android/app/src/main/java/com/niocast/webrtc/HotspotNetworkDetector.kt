package com.niocast.webrtc

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.util.Log
import com.niocast.network.hotspotWifiRequest
import com.niocast.network.isPhysicalWifi
import org.webrtc.NetworkChangeDetector
import org.webrtc.NetworkChangeDetector.ConnectionType
import org.webrtc.NetworkChangeDetector.IPAddress
import org.webrtc.NetworkChangeDetector.NetworkInformation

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
        return NetworkInformation(
            name,
            ConnectionType.CONNECTION_WIFI,
            ConnectionType.CONNECTION_UNKNOWN,
            network.networkHandle,
            addresses,
        )
    }
}
