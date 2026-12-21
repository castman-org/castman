package org.castman.service

import org.castman.network.HotspotWifiSnapshot
import org.castman.signaling.PairedCarInfo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class CastStartRequestPolicyTest {
    @Test
    fun controlsRequireAnEstablishedActiveConnection() {
        val active = CastServiceState(casting = true, webrtcState = "CONNECTED")
        assertTrue(CastStartRequestPolicy.showCastControls(active))
        assertFalse(CastStartRequestPolicy.showCastControls(active.copy(casting = false)))
        for (phase in listOf("IDLE", "CONNECTING", "DISCONNECTED", "FAILED")) {
            assertFalse(CastStartRequestPolicy.showCastControls(active.copy(webrtcState = phase)))
        }
    }


    private fun samplePairing(
        roomId: String = "room_abc123",
        pairEpoch: Int = 3,
        browserLabel: String = "Chrome 浏览器",
    ) = PairedCarInfo(
        roomId = roomId,
        pairEpoch = pairEpoch,
        browserId = "browser_1",
        browserLabel = browserLabel,
        serverUrl = "https://go.castman.org",
        passcode = "",
    )

    @Test
    fun returnsUnpairedWhenBothStateAndStoreLackRoom() {
        val resolution = CastStartRequestPolicy.resolve(
            state = CastServiceState(paired = false, roomId = ""),
            storedPairing = null,
            signalingConnected = false,
            signalingRoomId = "",
        )
        assertEquals(StartCastResolution.Unpaired, resolution)
    }

    @Test
    fun recoversFromClobberedInMemoryStateUsingStoredPairingWhenSignalingConnected() {
        val stored = samplePairing(roomId = "room_chrome_1", pairEpoch = 5, browserLabel = "Chrome 浏览器")
        val clobberedState = CastServiceState(
            running = false,
            paired = false,
            roomId = "",
            browserLabel = "Chrome 浏览器",
            webOnline = true,
        )

        val resolution = CastStartRequestPolicy.resolve(
            state = clobberedState,
            storedPairing = stored,
            signalingConnected = true,
            signalingRoomId = stored.roomId,
        )

        assertEquals(
            StartCastResolution.ReadyToRequest(
                roomId = "room_chrome_1",
                browserLabel = "Chrome 浏览器",
                pairEpoch = 5,
            ),
            resolution,
        )
    }

    @Test
    fun requiresReconnectWhenSignalingDisconnectedOrConnectedToDifferentRoom() {
        val stored = samplePairing(roomId = "room_target", pairEpoch = 2, browserLabel = "车机浏览器")
        val disconnected = CastStartRequestPolicy.resolve(
            state = CastServiceState(running = true, paired = true, roomId = "room_target", webOnline = true),
            storedPairing = stored,
            signalingConnected = false,
            signalingRoomId = "room_target",
        )
        assertTrue(disconnected is StartCastResolution.ReconnectRequired)
        assertEquals("room_target", (disconnected as StartCastResolution.ReconnectRequired).roomId)

        val wrongRoom = CastStartRequestPolicy.resolve(
            state = CastServiceState(running = true, paired = true, roomId = "room_target", webOnline = true),
            storedPairing = stored,
            signalingConnected = true,
            signalingRoomId = "room_other",
        )
        assertTrue(wrongRoom is StartCastResolution.ReconnectRequired)
        assertEquals("room_target", (wrongRoom as StartCastResolution.ReconnectRequired).roomId)
    }

    @Test
    fun reportsCarOfflineWhenPairedAndConnectedButWebOffline() {
        val stored = samplePairing(roomId = "room_offline", pairEpoch = 4, browserLabel = "Chrome 浏览器")
        val resolution = CastStartRequestPolicy.resolve(
            state = CastServiceState(
                running = true,
                paired = true,
                roomId = "room_offline",
                browserLabel = "Chrome 浏览器",
                pairEpoch = 4,
                webOnline = false,
            ),
            storedPairing = stored,
            signalingConnected = true,
            signalingRoomId = "room_offline",
        )

        assertEquals(
            StartCastResolution.CarOffline(
                roomId = "room_offline",
                browserLabel = "Chrome 浏览器",
                pairEpoch = 4,
            ),
            resolution,
        )
    }

    @Test
    fun returnsReadyToRequestInNormalPairedOnlineState() {
        val stored = samplePairing(roomId = "room_ready", pairEpoch = 7, browserLabel = "Chrome 浏览器")
        val resolution = CastStartRequestPolicy.resolve(
            state = CastServiceState(
                running = true,
                paired = true,
                roomId = "room_ready",
                browserLabel = "Chrome 浏览器",
                pairEpoch = 7,
                webOnline = true,
            ),
            storedPairing = stored,
            signalingConnected = true,
            signalingRoomId = "room_ready",
        )

        assertEquals(
            StartCastResolution.ReadyToRequest(
                roomId = "room_ready",
                browserLabel = "Chrome 浏览器",
                pairEpoch = 7,
            ),
            resolution,
        )
    }

    @Test
    fun concurrentStateFlowUpdateDoesNotClobberPairingFields() {
        val flow = MutableStateFlow(CastServiceState())
        val startGate = CountDownLatch(1)
        val doneGate = CountDownLatch(2)

        val wifiWriter = Thread {
            startGate.await()
            for (i in 0 until 5_000) {
                flow.update { cur ->
                    cur.copy(
                        wifi = HotspotWifiSnapshot(
                            wifiConnected = true,
                            wifiIp = "192.168.43.10",
                            wifiRssiDbm = -50 - (i % 15),
                        ),
                    )
                }
            }
            doneGate.countDown()
        }

        val pairingWriter = Thread {
            startGate.await()
            for (i in 0 until 5_000) {
                flow.update { cur ->
                    cur.copy(
                        running = true,
                        paired = true,
                        roomId = "room_1",
                        browserLabel = "Chrome 浏览器",
                        pairEpoch = 1 + (i % 3),
                    )
                }
            }
            doneGate.countDown()
        }

        wifiWriter.start()
        pairingWriter.start()
        startGate.countDown()
        assertTrue(doneGate.await(15, TimeUnit.SECONDS))

        val finalState = flow.value
        assertTrue(finalState.running)
        assertTrue(finalState.paired)
        assertEquals("room_1", finalState.roomId)
        assertEquals("Chrome 浏览器", finalState.browserLabel)
        assertTrue(finalState.wifi.wifiConnected)
    }

    @Test
    fun hidesPendingCastRequestBannerInIdleStandbyEvenWithLegacySignalingStatusText() {
        val state = CastServiceState(
            running = true,
            paired = true,
            roomId = "room_1",
            webOnline = true,
            casting = false,
            castRequestPending = false,
            signalingStatus = "已向车机发起投屏请求…",
            lastError = null,
        )
        assertFalse(CastStartRequestPolicy.shouldShowPendingCastRequest(state))
    }

    @Test
    fun showsPendingCastRequestBannerOnlyWhenPairedOnlineNotCastingPendingAndNoError() {
        val pending = CastServiceState(
            running = true,
            paired = true,
            roomId = "room_1",
            webOnline = true,
            casting = false,
            castRequestPending = true,
            lastError = null,
        )
        assertTrue(CastStartRequestPolicy.shouldShowPendingCastRequest(pending))

        assertFalse(CastStartRequestPolicy.shouldShowPendingCastRequest(pending.copy(casting = true)))
        assertFalse(CastStartRequestPolicy.shouldShowPendingCastRequest(pending.copy(webOnline = false)))
        assertFalse(CastStartRequestPolicy.shouldShowPendingCastRequest(pending.copy(paired = false)))
        assertFalse(CastStartRequestPolicy.shouldShowPendingCastRequest(pending.copy(lastError = "车机暂未响应")))
    }

    @Test
    fun defaultStandbyStateIsNotPausedAndNotBackgroundStandby() {
        val defaults = CastServiceState()
        assertFalse(defaults.castPaused)
        assertFalse(defaults.backgroundStandby)
        assertFalse(defaults.pendingRemoteCast)
        assertEquals(SignalingConnectionState.DISCONNECTED, defaults.signalingState)
    }

    @Test
    fun resolvePhoneSignalingUiSeparatesSignalingFailureFromCarOfflineAndSurfacesVpnHint() {
        val reconnectingWithVpn = CastStartRequestPolicy.resolvePhoneSignalingUi(
            state = CastServiceState(
                running = true,
                paired = true,
                signalingState = SignalingConnectionState.RECONNECTING,
                webOnline = false,
            ),
            wifi = HotspotWifiSnapshot(
                wifiConnected = true,
                wifiIp = "192.168.224.58",
                vpnActive = true,
                vpnBlocksWifiBind = true,
            ),
        )
        assertEquals("信令重连中", reconnectingWithVpn.carBadgeText)
        assertEquals(PhoneStatusTone.WARN, reconnectingWithVpn.carBadgeTone)
        assertTrue(reconnectingWithVpn.signalingStripText.contains("VPN"))
        assertTrue(reconnectingWithVpn.vpnSignalingHint?.contains("禁止绕过") == true)

        val connectedCarOffline = CastStartRequestPolicy.resolvePhoneSignalingUi(
            state = CastServiceState(
                running = true,
                paired = true,
                signalingState = SignalingConnectionState.CONNECTED,
                webOnline = false,
                webChecking = false,
            ),
            wifi = HotspotWifiSnapshot(wifiConnected = true),
        )
        assertEquals("车机离线", connectedCarOffline.carBadgeText)
        assertEquals(PhoneStatusTone.ONLINE, connectedCarOffline.signalingTone)
        assertEquals(null, connectedCarOffline.vpnSignalingHint)

        val connectedCarOnline = CastStartRequestPolicy.resolvePhoneSignalingUi(
            state = CastServiceState(
                running = true,
                paired = true,
                signalingState = SignalingConnectionState.CONNECTED,
                webOnline = true,
            ),
            wifi = HotspotWifiSnapshot(wifiConnected = true),
        )
        assertEquals("车机在线", connectedCarOnline.carBadgeText)
        assertEquals(PhoneStatusTone.ONLINE, connectedCarOnline.carBadgeTone)

        assertEquals(
            "正在连接信令…",
            CastStartRequestPolicy.resolveStartButtonLabel(
                state = CastServiceState(
                    paired = true,
                    signalingState = SignalingConnectionState.CONNECTING,
                ),
                isActivatedReady = true,
            ),
        )
        assertEquals(
            "等待车机上线后开始",
            CastStartRequestPolicy.resolveStartButtonLabel(
                state = CastServiceState(
                    paired = true,
                    signalingState = SignalingConnectionState.CONNECTED,
                    webOnline = false,
                ),
                isActivatedReady = true,
            ),
        )
    }

    @Test
    fun disablesStartCastAndShowsHotspotPromptWhenWifiDisconnected() {
        val readyState = CastServiceState(
            running = true,
            paired = true,
            signalingState = SignalingConnectionState.CONNECTED,
            webOnline = true,
            webChecking = false,
            castRequestPending = false,
        )

        assertFalse(
            CastStartRequestPolicy.canStartCast(
                state = readyState,
                isActivatedReady = true,
                wifiConnected = false,
            ),
        )
        assertEquals(
            "请先连接车机热点",
            CastStartRequestPolicy.resolveStartButtonLabel(
                state = readyState,
                isActivatedReady = true,
                wifiConnected = false,
            ),
        )

        assertTrue(
            CastStartRequestPolicy.canStartCast(
                state = readyState,
                isActivatedReady = true,
                wifiConnected = true,
            ),
        )
        assertEquals(
            "开始投屏",
            CastStartRequestPolicy.resolveStartButtonLabel(
                state = readyState,
                isActivatedReady = true,
                wifiConnected = true,
            ),
        )

        assertEquals(
            "请先完成上方激活",
            CastStartRequestPolicy.resolveStartButtonLabel(
                state = readyState,
                isActivatedReady = false,
                wifiConnected = false,
            ),
        )

        assertFalse(CastStartRequestPolicy.canStartCast(readyState.copy(backgroundStandby = true), true, true))
        assertFalse(CastStartRequestPolicy.canStartCast(readyState.copy(signalingState = SignalingConnectionState.RECONNECTING), true, true))
        assertFalse(CastStartRequestPolicy.canStartCast(readyState.copy(webChecking = true), true, true))
        assertFalse(CastStartRequestPolicy.canStartCast(readyState.copy(webOnline = false), true, true))
        assertFalse(CastStartRequestPolicy.canStartCast(readyState, isActivatedReady = false, wifiConnected = true))
        assertFalse(CastStartRequestPolicy.canStartCast(readyState.copy(castRequestPending = true), true, true))
    }
}
