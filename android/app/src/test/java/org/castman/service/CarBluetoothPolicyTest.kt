package org.castman.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CarBluetoothPolicyTest {

    private fun device(
        address: String,
        name: String,
        deviceClass: Int = CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE,
        majorDeviceClass: Int = CarBluetoothPolicy.COD_MAJOR_AUDIO_VIDEO,
        connected: Boolean = true,
    ) = BluetoothDeviceSnapshot(
        address = address,
        name = name,
        deviceClass = deviceClass,
        majorDeviceClass = majorDeviceClass,
        connected = connected,
    )

    @Test
    fun matchesCarAudioClassRegardlessOfDeviceName() {
        val dev = device(
            address = "aa:bb:cc:dd:ee:01",
            name = "MyAudioDevice",
            deviceClass = CarBluetoothPolicy.COD_AUDIO_VIDEO_CAR_AUDIO,
        )
        val match = CarBluetoothPolicy.matchDevice(dev, selectedAddresses = emptySet(), uiModeCar = false)
        assertNotNull(match)
        assertEquals(CarBluetoothMatchReason.CAR_AUDIO_CLASS, match?.reason)
    }

    @Test
    fun matchesCarHeadUnitNamesWithAudioOrUnknownClass() {
        val names = listOf(
            "NIO ET5",
            "Tesla Model 3",
            "BYD_DiLink",
            "BMW 530i",
            "CAR_MULTIMEDIA",
            "车载蓝牙",
            "小鹏G6车机",
        )
        for ((index, name) in names.withIndex()) {
            val dev = device(
                address = "00:11:22:33:44:0$index",
                name = name,
                deviceClass = CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE,
                majorDeviceClass = CarBluetoothPolicy.COD_MAJOR_AUDIO_VIDEO,
            )
            val match = CarBluetoothPolicy.matchDevice(dev, selectedAddresses = emptySet(), uiModeCar = false)
            assertNotNull("Expected match for $name", match)
            assertEquals(CarBluetoothMatchReason.CAR_NAME_HEURISTIC, match?.reason)
        }

        val unknownClassCar = device(
            address = "00:11:22:33:44:99",
            name = "CAR-BT",
            deviceClass = 0,
            majorDeviceClass = CarBluetoothPolicy.COD_MAJOR_MISC,
        )
        val unknownMatch = CarBluetoothPolicy.matchDevice(
            unknownClassCar,
            selectedAddresses = emptySet(),
            uiModeCar = false,
        )
        assertEquals(CarBluetoothMatchReason.CAR_NAME_HEURISTIC, unknownMatch?.reason)
    }

    @Test
    fun rejectsPersonalAudioAndWearableDevicesInAutoDetectMode() {
        val rejected = listOf(
            device("11:22:33:44:55:01", "AirPods Pro", CarBluetoothPolicy.COD_AUDIO_VIDEO_HEADPHONES),
            device("11:22:33:44:55:02", "Sony WH-1000XM5", CarBluetoothPolicy.COD_AUDIO_VIDEO_HEADPHONES),
            device("11:22:33:44:55:03", "FreeBuds Pro", CarBluetoothPolicy.COD_AUDIO_VIDEO_WEARABLE_HEADSET),
            device("11:22:33:44:55:04", "Xiaomi Watch S3", CarBluetoothPolicy.COD_AUDIO_VIDEO_WEARABLE_HEADSET),
            device("11:22:33:44:55:05", "JBL Charge 5", CarBluetoothPolicy.COD_AUDIO_VIDEO_LOUDSPEAKER),
            device("11:22:33:44:55:06", "Car Headset Buds", CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE),
            device("11:22:33:44:55:07", "Oscar", CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE),
        )
        for (dev in rejected) {
            assertNull(
                "Expected rejection for ${dev.name}",
                CarBluetoothPolicy.matchDevice(dev, selectedAddresses = emptySet(), uiModeCar = false),
            )
        }
    }

    @Test
    fun explicitSelectionMatchesOnlySelectedAddressesCaseInsensitively() {
        val selected = device("AA:BB:CC:DD:EE:FF", "CustomBT", CarBluetoothPolicy.COD_AUDIO_VIDEO_LOUDSPEAKER)
        val carNamedOther = device("11:22:33:44:55:66", "NIO ET5", CarBluetoothPolicy.COD_AUDIO_VIDEO_CAR_AUDIO)

        val matched = CarBluetoothPolicy.matchDevice(
            selected,
            selectedAddresses = setOf("aa:bb:cc:dd:ee:ff"),
            uiModeCar = false,
        )
        assertEquals(CarBluetoothMatchReason.SELECTED_DEVICE, matched?.reason)

        val ignored = CarBluetoothPolicy.matchDevice(
            carNamedOther,
            selectedAddresses = setOf("aa:bb:cc:dd:ee:ff"),
            uiModeCar = false,
        )
        assertNull(ignored)
    }

    @Test
    fun carUiModeMatchesAudioDevice() {
        val dev = device("22:33:44:55:66:77", "HeadUnit", CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE)
        val match = CarBluetoothPolicy.matchDevice(dev, selectedAddresses = emptySet(), uiModeCar = true)
        assertEquals(CarBluetoothMatchReason.CAR_MODE_AUDIO, match?.reason)
    }

    @Test
    fun findBestCarMatchPrefersHigherPriorityReasonAndDeterministicAddressTieBreak() {
        val heuristic = device("00:00:00:00:00:01", "Tesla Model Y", CarBluetoothPolicy.COD_AUDIO_VIDEO_HANDSFREE)
        val carClass = device("00:00:00:00:00:02", "Car BT", CarBluetoothPolicy.COD_AUDIO_VIDEO_CAR_AUDIO)

        val best = CarBluetoothPolicy.findBestCarMatch(
            connectedDevices = listOf(heuristic, carClass),
            selectedAddresses = emptySet(),
            uiModeCar = false,
        )
        assertEquals("00:00:00:00:00:02", best?.device?.address)
        assertEquals(CarBluetoothMatchReason.CAR_AUDIO_CLASS, best?.reason)
    }

    @Test
    fun decideBackgroundActionMatrix() {
        assertEquals(
            BackgroundOnlineAction.DO_NOTHING,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = true,
                casting = false,
                dataPlaneActive = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
            ),
        )
        assertEquals(
            BackgroundOnlineAction.DO_NOTHING,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = false,
                casting = true,
                dataPlaneActive = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
            ),
        )
        assertEquals(
            BackgroundOnlineAction.STAY_ONLINE_CAR_BLUETOOTH,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = false,
                casting = false,
                dataPlaneActive = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
            ),
        )
        assertEquals(
            BackgroundOnlineAction.START_STANDBY_COUNTDOWN,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = false,
                casting = false,
                dataPlaneActive = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = true,
            ),
        )
        assertEquals(
            BackgroundOnlineAction.START_STANDBY_COUNTDOWN,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = false,
                casting = false,
                dataPlaneActive = false,
                paired = true,
                carBtKeepAliveEnabled = false,
                carBtConnected = true,
                carBtStandbySuppressed = false,
            ),
        )
        assertEquals(
            BackgroundOnlineAction.START_STANDBY_COUNTDOWN,
            CarBluetoothPolicy.decideBackgroundAction(
                stopping = false,
                casting = false,
                dataPlaneActive = false,
                paired = false,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
            ),
        )
    }

    @Test
    fun shouldAutoGoOnlineMatrix() {
        assertTrue(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = true,
                running = false,
                terminalNonStandbyError = false,
            ),
        )
        assertTrue(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = false,
                running = false,
                terminalNonStandbyError = false,
            ),
        )
        assertFalse(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = false,
                running = true,
                terminalNonStandbyError = false,
            ),
        )
        assertFalse(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = true,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = true,
                running = false,
                terminalNonStandbyError = false,
            ),
        )
        assertFalse(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = false,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = true,
                running = false,
                terminalNonStandbyError = false,
            ),
        )
        assertFalse(
            CarBluetoothPolicy.shouldAutoGoOnline(
                stopping = false,
                paired = true,
                carBtKeepAliveEnabled = true,
                carBtConnected = true,
                carBtStandbySuppressed = false,
                casting = false,
                dataPlaneActive = false,
                backgroundStandby = true,
                running = false,
                terminalNonStandbyError = true,
            ),
        )
    }
}
