package org.castman.service

import android.Manifest
import android.annotation.SuppressLint
import android.app.UiModeManager
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import org.castman.signaling.PairingStore

internal class CarBluetoothMonitor(
    private val context: Context,
    private val pairingStore: PairingStore,
    private val onStateChanged: (CarBluetoothState) -> Unit,
) {
    companion object {
        private const val TAG = "CarBtMonitor"

        fun hasBluetoothPermission(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.BLUETOOTH_CONNECT,
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                true
            }
        }

        fun isCarUiMode(context: Context): Boolean {
            val uiMode = context.getSystemService(UiModeManager::class.java) ?: return false
            return uiMode.currentModeType == Configuration.UI_MODE_TYPE_CAR
        }

        fun extractDevice(intent: Intent): BluetoothDevice? {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            }
        }

        @SuppressLint("MissingPermission")
        fun snapshotFromDevice(device: BluetoothDevice, connected: Boolean): BluetoothDeviceSnapshot? {
            return runCatching {
                val address = CarBluetoothPolicy.normalizeAddress(device.address)
                if (address.isEmpty()) return null
                val name = runCatching { device.name.orEmpty().trim() }.getOrDefault("")
                val btClass = runCatching { device.bluetoothClass }.getOrNull()
                BluetoothDeviceSnapshot(
                    address = address,
                    name = name,
                    deviceClass = btClass?.deviceClass ?: 0,
                    majorDeviceClass = btClass?.majorDeviceClass ?: 0,
                    connected = connected,
                )
            }.getOrNull()
        }

        @SuppressLint("MissingPermission")
        fun listBondedDevices(
            context: Context,
            connectedAddresses: Set<String> = emptySet(),
        ): List<BluetoothDeviceSnapshot> {
            if (!hasBluetoothPermission(context)) return emptyList()
            val manager = context.getSystemService(BluetoothManager::class.java) ?: return emptyList()
            val adapter = manager.adapter ?: return emptyList()
            val normalizedConnected = connectedAddresses
                .map { CarBluetoothPolicy.normalizeAddress(it) }
                .filter { it.isNotEmpty() }
                .toSet()
            val uiModeCar = isCarUiMode(context)
            val bonded = runCatching { adapter.bondedDevices.orEmpty() }.getOrDefault(emptySet())
            return bonded.mapNotNull { device ->
                val addr = CarBluetoothPolicy.normalizeAddress(runCatching { device.address }.getOrNull())
                val isConnected = addr.isNotEmpty() && addr in normalizedConnected
                snapshotFromDevice(device, connected = isConnected)
            }.sortedWith(
                compareByDescending<BluetoothDeviceSnapshot> { it.connected }
                    .thenByDescending {
                        CarBluetoothPolicy.matchDevice(it, emptySet(), uiModeCar) != null
                    }
                    .thenBy { it.name.lowercase() }
                    .thenBy { it.address },
            )
        }
    }

    private val bluetoothManager: BluetoothManager? = context.getSystemService(BluetoothManager::class.java)
    private val aclConnected = linkedMapOf<String, BluetoothDeviceSnapshot>()
    private val headsetConnected = linkedMapOf<String, BluetoothDeviceSnapshot>()
    private val a2dpConnected = linkedMapOf<String, BluetoothDeviceSnapshot>()

    @Volatile
    private var started = false
    private var receiverRegistered = false
    private var headsetProxy: BluetoothProfile? = null
    private var a2dpProxy: BluetoothProfile? = null
    private var headsetProxyRequested = false
    private var a2dpProxyRequested = false

    @Volatile
    private var latestState = CarBluetoothState(
        permissionGranted = hasBluetoothPermission(context),
        bluetoothEnabled = false,
    )

    private val profileListener = object : BluetoothProfile.ServiceListener {
        override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
            synchronized(this@CarBluetoothMonitor) {
                if (!started) {
                    runCatching { bluetoothManager?.adapter?.closeProfileProxy(profile, proxy) }
                    return
                }
                when (profile) {
                    BluetoothProfile.HEADSET -> headsetProxy = proxy
                    BluetoothProfile.A2DP -> a2dpProxy = proxy
                }
            }
            refresh()
        }

        override fun onServiceDisconnected(profile: Int) {
            synchronized(this@CarBluetoothMonitor) {
                when (profile) {
                    BluetoothProfile.HEADSET -> {
                        headsetProxy = null
                        headsetProxyRequested = false
                        headsetConnected.clear()
                    }
                    BluetoothProfile.A2DP -> {
                        a2dpProxy = null
                        a2dpProxyRequested = false
                        a2dpConnected.clear()
                    }
                }
            }
            recomputeState()
        }
    }

    private val bluetoothReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            if (intent != null) {
                handleBroadcast(intent)
            }
        }
    }

    fun start() {
        synchronized(this) {
            if (started) return
            started = true
        }
        registerReceiverIfNeeded()
        ensureProfileProxies()
        refresh()
    }

    fun stop() {
        val adapter: BluetoothAdapter?
        val hProxy: BluetoothProfile?
        val aProxy: BluetoothProfile?
        synchronized(this) {
            if (!started) return
            started = false
            adapter = bluetoothManager?.adapter
            hProxy = headsetProxy
            aProxy = a2dpProxy
            headsetProxy = null
            a2dpProxy = null
            headsetProxyRequested = false
            a2dpProxyRequested = false
            aclConnected.clear()
            headsetConnected.clear()
            a2dpConnected.clear()
        }
        if (receiverRegistered) {
            receiverRegistered = false
            runCatching { context.unregisterReceiver(bluetoothReceiver) }
        }
        if (adapter != null) {
            if (hProxy != null) runCatching { adapter.closeProfileProxy(BluetoothProfile.HEADSET, hProxy) }
            if (aProxy != null) runCatching { adapter.closeProfileProxy(BluetoothProfile.A2DP, aProxy) }
        }
    }

    private fun registerReceiverIfNeeded() {
        if (receiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            addAction(BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED)
            addAction(BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED)
            addAction(BluetoothAdapter.ACTION_STATE_CHANGED)
        }
        runCatching {
            ContextCompat.registerReceiver(
                context,
                bluetoothReceiver,
                filter,
                ContextCompat.RECEIVER_EXPORTED,
            )
            receiverRegistered = true
        }.onFailure { t ->
            Log.w(TAG, "Failed to register bluetooth receiver: ${t.message}")
        }
    }

    private fun ensureProfileProxies() {
        if (!hasBluetoothPermission(context)) return
        val adapter = bluetoothManager?.adapter ?: return
        synchronized(this) {
            if (!started) return
            if (headsetProxy == null && !headsetProxyRequested) {
                headsetProxyRequested = runCatching {
                    adapter.getProfileProxy(context, profileListener, BluetoothProfile.HEADSET)
                }.getOrDefault(false)
            }
            if (a2dpProxy == null && !a2dpProxyRequested) {
                a2dpProxyRequested = runCatching {
                    adapter.getProfileProxy(context, profileListener, BluetoothProfile.A2DP)
                }.getOrDefault(false)
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun refresh() {
        val permGranted = hasBluetoothPermission(context)
        val adapter = bluetoothManager?.adapter
        val enabled = permGranted && runCatching { adapter?.isEnabled == true }.getOrDefault(false)

        if (!permGranted || !enabled) {
            synchronized(this) {
                aclConnected.clear()
                headsetConnected.clear()
                a2dpConnected.clear()
            }
            recomputeState(forceEmit = false)
            return
        }

        ensureProfileProxies()
        syncProfilesLocked()
        recomputeState(forceEmit = false)
    }

    @SuppressLint("MissingPermission")
    private fun syncProfilesLocked() {
        val hProxy: BluetoothProfile?
        val aProxy: BluetoothProfile?
        synchronized(this) {
            hProxy = headsetProxy
            aProxy = a2dpProxy
        }

        val hDevices = hProxy?.let { proxy ->
            runCatching { proxy.connectedDevices }.getOrNull()
        }
        val aDevices = aProxy?.let { proxy ->
            runCatching { proxy.connectedDevices }.getOrNull()
        }

        synchronized(this) {
            if (hDevices != null) {
                headsetConnected.clear()
                for (dev in hDevices) {
                    snapshotFromDevice(dev, connected = true)?.let { snap ->
                        headsetConnected[snap.address] = snap
                    }
                }
            }
            if (aDevices != null) {
                a2dpConnected.clear()
                for (dev in aDevices) {
                    snapshotFromDevice(dev, connected = true)?.let { snap ->
                        a2dpConnected[snap.address] = snap
                    }
                }
            }
        }
    }

    fun seedConnectedDevice(snapshot: BluetoothDeviceSnapshot) {
        val addr = CarBluetoothPolicy.normalizeAddress(snapshot.address)
        if (addr.isEmpty()) return
        synchronized(this) {
            aclConnected[addr] = snapshot.copy(address = addr, connected = true)
        }
        recomputeState(forceEmit = false)
    }

    fun handleBroadcast(intent: Intent): Boolean {
        val action = intent.action ?: return false
        if (!hasBluetoothPermission(context)) {
            synchronized(this) {
                aclConnected.clear()
                headsetConnected.clear()
                a2dpConnected.clear()
            }
            recomputeState(forceEmit = false)
            return true
        }

        when (action) {
            BluetoothAdapter.ACTION_STATE_CHANGED -> {
                val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
                if (state == BluetoothAdapter.STATE_OFF || state == BluetoothAdapter.STATE_TURNING_OFF) {
                    synchronized(this) {
                        aclConnected.clear()
                        headsetConnected.clear()
                        a2dpConnected.clear()
                    }
                    recomputeState(forceEmit = false)
                } else if (state == BluetoothAdapter.STATE_ON) {
                    refresh()
                }
                return true
            }

            BluetoothDevice.ACTION_ACL_CONNECTED -> {
                val dev = extractDevice(intent) ?: return true
                val snap = snapshotFromDevice(dev, connected = true) ?: return true
                synchronized(this) {
                    aclConnected[snap.address] = snap
                }
                ensureProfileProxies()
                recomputeState(forceEmit = false)
                return true
            }

            BluetoothDevice.ACTION_ACL_DISCONNECTED -> {
                val dev = extractDevice(intent)
                val addr = CarBluetoothPolicy.normalizeAddress(dev?.address)
                if (addr.isNotEmpty()) {
                    synchronized(this) {
                        aclConnected.remove(addr)
                        headsetConnected.remove(addr)
                        a2dpConnected.remove(addr)
                    }
                }
                syncProfilesLocked()
                recomputeState(forceEmit = false)
                return true
            }

            BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED -> {
                val profileState = intent.getIntExtra(
                    BluetoothProfile.EXTRA_STATE,
                    BluetoothProfile.STATE_DISCONNECTED,
                )
                val dev = extractDevice(intent) ?: return true
                val addr = CarBluetoothPolicy.normalizeAddress(dev.address)
                if (addr.isEmpty()) return true
                when (profileState) {
                    BluetoothProfile.STATE_CONNECTED -> {
                        val snap = snapshotFromDevice(dev, connected = true) ?: return true
                        synchronized(this) {
                            headsetConnected[snap.address] = snap
                        }
                        recomputeState(forceEmit = false)
                    }
                    BluetoothProfile.STATE_DISCONNECTED -> {
                        synchronized(this) {
                            headsetConnected.remove(addr)
                        }
                        syncProfilesLocked()
                        recomputeState(forceEmit = false)
                    }
                }
                return true
            }

            BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED -> {
                val profileState = intent.getIntExtra(
                    BluetoothProfile.EXTRA_STATE,
                    BluetoothProfile.STATE_DISCONNECTED,
                )
                val dev = extractDevice(intent) ?: return true
                val addr = CarBluetoothPolicy.normalizeAddress(dev.address)
                if (addr.isEmpty()) return true
                when (profileState) {
                    BluetoothProfile.STATE_CONNECTED -> {
                        val snap = snapshotFromDevice(dev, connected = true) ?: return true
                        synchronized(this) {
                            a2dpConnected[snap.address] = snap
                        }
                        recomputeState(forceEmit = false)
                    }
                    BluetoothProfile.STATE_DISCONNECTED -> {
                        synchronized(this) {
                            a2dpConnected.remove(addr)
                        }
                        syncProfilesLocked()
                        recomputeState(forceEmit = false)
                    }
                }
                return true
            }

            else -> return false
        }
    }

    fun currentConnectedAddresses(): Set<String> {
        synchronized(this) {
            return (aclConnected.keys + headsetConnected.keys + a2dpConnected.keys).toSet()
        }
    }

    fun currentState(): CarBluetoothState = latestState

    @SuppressLint("MissingPermission")
    private fun recomputeState(forceEmit: Boolean = false) {
        val permGranted = hasBluetoothPermission(context)
        val adapter = bluetoothManager?.adapter
        val btEnabled = permGranted && runCatching { adapter?.isEnabled == true }.getOrDefault(false)

        val mergedConnected = synchronized(this) {
            val merged = linkedMapOf<String, BluetoothDeviceSnapshot>()
            for ((k, v) in aclConnected) merged[k] = v
            for ((k, v) in headsetConnected) merged[k] = v
            for ((k, v) in a2dpConnected) merged[k] = v
            merged.values.toList()
        }

        val next = if (!permGranted || !btEnabled) {
            CarBluetoothState(
                permissionGranted = permGranted,
                bluetoothEnabled = btEnabled,
                connected = false,
                deviceName = "",
                matchReason = null,
            )
        } else {
            val match = CarBluetoothPolicy.findBestCarMatch(
                connectedDevices = mergedConnected,
                selectedAddresses = pairingStore.carBluetoothDeviceAddresses,
                uiModeCar = isCarUiMode(context),
            )
            CarBluetoothState(
                permissionGranted = true,
                bluetoothEnabled = true,
                connected = match != null,
                deviceName = match?.device?.name?.ifBlank { "车载蓝牙" }.orEmpty(),
                matchReason = match?.reason,
            )
        }

        val changed = latestState != next
        latestState = next
        if (changed || forceEmit) {
            onStateChanged(next)
        }
    }
}
