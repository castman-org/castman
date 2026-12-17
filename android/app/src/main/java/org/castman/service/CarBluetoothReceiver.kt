package org.castman.service

import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import org.castman.network.DiagnosticLogStore
import org.castman.signaling.PairingStore

class CarBluetoothReceiver : BroadcastReceiver() {
    companion object {
        private const val TAG = "CarBtReceiver"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (!CarBluetoothMonitor.hasBluetoothPermission(context)) return

        val isConnect = when (action) {
            BluetoothDevice.ACTION_ACL_CONNECTED -> true
            BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED,
            BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED,
            -> intent.getIntExtra(
                BluetoothProfile.EXTRA_STATE,
                BluetoothProfile.STATE_DISCONNECTED,
            ) == BluetoothProfile.STATE_CONNECTED
            else -> false
        }
        val isDisconnect = when (action) {
            BluetoothDevice.ACTION_ACL_DISCONNECTED -> true
            BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED,
            BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED,
            -> intent.getIntExtra(
                BluetoothProfile.EXTRA_STATE,
                BluetoothProfile.STATE_DISCONNECTED,
            ) == BluetoothProfile.STATE_DISCONNECTED
            else -> false
        }
        if (!isConnect && !isDisconnect) return

        // If CastmanSessionService is already alive in-process, delegate directly to its monitor.
        if (CastmanSessionService.handleExternalBluetoothBroadcast(intent)) {
            return
        }

        // Never start a stopped service on disconnect events.
        if (!isConnect) return

        val store = PairingStore(context)
        if (!store.carBluetoothKeepAlive) return
        val paired = store.loadPairing() ?: return
        if (paired.roomId.isBlank() || paired.serverUrl.isBlank()) return

        val device = CarBluetoothMonitor.extractDevice(intent) ?: return
        val snapshot = CarBluetoothMonitor.snapshotFromDevice(device, connected = true) ?: return
        val match = CarBluetoothPolicy.matchDevice(
            device = snapshot,
            selectedAddresses = store.carBluetoothDeviceAddresses,
            uiModeCar = CarBluetoothMonitor.isCarUiMode(context),
        ) ?: return

        DiagnosticLogStore.initialize(context)
        DiagnosticLogStore.info(
            "BT",
            "car bluetooth connected while offline",
            mapOf(
                "reason" to match.reason.name.lowercase(),
                "deviceClass" to snapshot.deviceClass,
            ),
        )

        val svcIntent = Intent(context, CastmanSessionService::class.java).apply {
            this.action = CastmanSessionService.ACTION_CAR_BLUETOOTH_CONNECTED
            putExtra(CastmanSessionService.EXTRA_STARTED_AS_FOREGROUND, true)
            putExtra(CastmanSessionService.EXTRA_BT_ADDRESS, snapshot.address)
            putExtra(CastmanSessionService.EXTRA_BT_NAME, snapshot.name)
            putExtra(CastmanSessionService.EXTRA_BT_DEVICE_CLASS, snapshot.deviceClass)
            putExtra(CastmanSessionService.EXTRA_BT_MAJOR_CLASS, snapshot.majorDeviceClass)
        }

        runCatching {
            ContextCompat.startForegroundService(context, svcIntent)
        }.onFailure { t ->
            Log.w(TAG, "Unable to start foreground service on car bluetooth connect: ${t.message}")
            DiagnosticLogStore.warn(
                "BT",
                "background fgs blocked on bluetooth connect",
                mapOf("error" to (t.javaClass.simpleName)),
            )
            CastmanSessionService.postCarBluetoothWakeupNotification(
                context = context,
                deviceName = snapshot.name,
                onlineIntent = svcIntent,
            )
        }
    }
}
