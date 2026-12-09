package com.niocast.privilege

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.util.Log
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Discovers local Android 11+ Wireless Debugging mDNS services on THIS device:
 *   - `_adb-tls-pairing._tcp` (active while the system 6-digit pairing dialog is open)
 *   - `_adb-tls-connect._tcp` (active whenever Wireless Debugging is turned on)
 */
class WirelessAdbMdns(
    context: Context,
    private val serviceType: String,
    private val onPortFound: (Int) -> Unit,
) {
    companion object {
        private const val TAG = "WirelessAdbMdns"
        const val SERVICE_PAIRING = "_adb-tls-pairing._tcp"
        const val SERVICE_CONNECT = "_adb-tls-connect._tcp"

        // Shared daemon executor that is NEVER shut down, preventing NsdManager's
        // ConnectivityThread from throwing RejectedExecutionException when delivering
        // late onServiceInfoCallbackUnregistered callbacks after stop().
        private val sharedExecutor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "wireless-adb-mdns").apply { isDaemon = true }
        }

        /**
         * One-shot discovery helper that waits up to [timeoutMs] for this phone's local
         * Wireless Debugging connect port (`_adb-tls-connect._tcp`).
         */
        fun discoverConnectPortBlocking(context: Context, timeoutMs: Long = 4000L): Int {
            val foundPort = AtomicInteger(0)
            val latch = CountDownLatch(1)
            val mdns = WirelessAdbMdns(context, SERVICE_CONNECT) { port ->
                if (port > 0 && foundPort.compareAndSet(0, port)) {
                    latch.countDown()
                }
            }
            mdns.start()
            try {
                latch.await(timeoutMs, TimeUnit.MILLISECONDS)
            } finally {
                mdns.stop()
            }
            return foundPort.get()
        }
    }

    private val nsdManager = context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private val running = AtomicBoolean(false)
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val infoCallbacks = CopyOnWriteArrayList<Any>()
    private val localAddresses: Set<String> by lazy { collectLocalIpAddresses() }

    fun start() {
        val mgr = nsdManager ?: return
        if (!running.compareAndSet(false, true)) return

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {
                Log.d(TAG, "mDNS discovery started: $regType")
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!running.get()) return
                resolveService(mgr, serviceInfo)
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}

            override fun onDiscoveryStopped(serviceType: String) {
                Log.d(TAG, "mDNS discovery stopped: $serviceType")
            }

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "mDNS start failed ($serviceType): err=$errorCode")
                running.set(false)
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                running.set(false)
            }
        }
        discoveryListener = listener
        try {
            mgr.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (t: Throwable) {
            Log.w(TAG, "discoverServices failed: ${t.message}")
            running.set(false)
        }
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) return
        val mgr = nsdManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            for (cb in infoCallbacks) {
                try {
                    mgr.unregisterServiceInfoCallback(cb as NsdManager.ServiceInfoCallback)
                } catch (_: Throwable) {
                }
            }
            infoCallbacks.clear()
        }
        val listener = discoveryListener ?: return
        discoveryListener = null
        try {
            mgr.stopServiceDiscovery(listener)
        } catch (_: Throwable) {
        }
    }

    private fun resolveService(mgr: NsdManager, info: NsdServiceInfo) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val cb = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    Log.w(TAG, "ServiceInfoCallback registration failed: $errorCode")
                }

                override fun onServiceUpdated(resolved: NsdServiceInfo) {
                    if (!running.get()) return
                    val port = resolved.port
                    if (port <= 0) return
                    val isLocal = resolved.hostAddresses.any { addr ->
                        val ip = addr.hostAddress?.substringBefore('%') ?: return@any false
                        ip == "127.0.0.1" || ip == "::1" || ip in localAddresses
                    }
                    if (isLocal) {
                        Log.i(TAG, "Discovered local $serviceType on port $port (API 34+)")
                        onPortFound(port)
                    }
                }

                override fun onServiceLost() {}
                override fun onServiceInfoCallbackUnregistered() {}
            }
            infoCallbacks.add(cb)
            try {
                mgr.registerServiceInfoCallback(info, sharedExecutor, cb)
            } catch (t: Throwable) {
                Log.w(TAG, "registerServiceInfoCallback failed: ${t.message}")
            }
            return
        }

        @Suppress("DEPRECATION")
        try {
            mgr.resolveService(
                info,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                        Log.w(TAG, "mDNS resolve failed (${serviceInfo.serviceName}): err=$errorCode")
                    }

                    override fun onServiceResolved(resolved: NsdServiceInfo) {
                        val hostAddr = resolved.host?.hostAddress?.substringBefore('%') ?: return
                        val port = resolved.port
                        if (port <= 0) return
                        if (hostAddr == "127.0.0.1" || hostAddr == "::1" || hostAddr in localAddresses) {
                            Log.i(TAG, "Discovered local $serviceType on $hostAddr:$port")
                            onPortFound(port)
                        }
                    }
                },
            )
        } catch (t: Throwable) {
            Log.w(TAG, "resolveService error: ${t.message}")
        }
    }

    private fun collectLocalIpAddresses(): Set<String> {
        val result = mutableSetOf("127.0.0.1", "::1")
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return result
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement()
                val addrs = nif.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    val ip = addr.hostAddress ?: continue
                    val cleanIp = ip.substringBefore('%')
                    result.add(cleanIp)
                    if (addr is Inet4Address) result.add(cleanIp)
                }
            }
        } catch (_: Throwable) {
        }
        return result
    }
}
