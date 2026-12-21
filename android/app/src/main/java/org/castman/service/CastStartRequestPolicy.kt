package org.castman.service

import org.castman.network.HotspotWifiSnapshot
import org.castman.signaling.PairedCarInfo

enum class PhoneStatusTone {
    ONLINE,
    NEUTRAL,
    WARN,
    ERROR,
}

data class PhoneSignalingUiState(
    val carBadgeText: String,
    val carBadgeTone: PhoneStatusTone,
    val signalingStripText: String,
    val signalingActionText: String,
    val signalingTone: PhoneStatusTone,
    val vpnSignalingHint: String? = null,
)

sealed interface StartCastResolution {
    data object Unpaired : StartCastResolution

    data class ReconnectRequired(
        val roomId: String,
        val browserLabel: String,
        val pairEpoch: Int,
        val storedPairing: PairedCarInfo?,
    ) : StartCastResolution

    data class CarOffline(
        val roomId: String,
        val browserLabel: String,
        val pairEpoch: Int,
    ) : StartCastResolution

    data class ReadyToRequest(
        val roomId: String,
        val browserLabel: String,
        val pairEpoch: Int,
    ) : StartCastResolution
}

object CastStartRequestPolicy {
    fun resolve(
        state: CastServiceState,
        storedPairing: PairedCarInfo?,
        signalingConnected: Boolean,
        signalingRoomId: String,
    ): StartCastResolution {
        val effectiveRoomId = state.roomId.trim().ifBlank { storedPairing?.roomId?.trim().orEmpty() }
        val isPaired = (state.paired && state.roomId.isNotBlank()) ||
            (storedPairing != null && storedPairing.roomId.isNotBlank())
        if (!isPaired || effectiveRoomId.isBlank()) {
            return StartCastResolution.Unpaired
        }
        val effectiveLabel = state.browserLabel.trim()
            .ifBlank { storedPairing?.browserLabel?.trim().orEmpty() }
            .ifBlank { "车机浏览器" }
        val effectiveEpoch = if (state.pairEpoch > 0) {
            state.pairEpoch
        } else {
            (storedPairing?.pairEpoch ?: 0).coerceAtLeast(0)
        }
        val connectedToTargetRoom = signalingConnected && signalingRoomId.trim() == effectiveRoomId
        if (!connectedToTargetRoom) {
            return StartCastResolution.ReconnectRequired(
                roomId = effectiveRoomId,
                browserLabel = effectiveLabel,
                pairEpoch = effectiveEpoch,
                storedPairing = storedPairing,
            )
        }
        if (!state.webOnline) {
            return StartCastResolution.CarOffline(
                roomId = effectiveRoomId,
                browserLabel = effectiveLabel,
                pairEpoch = effectiveEpoch,
            )
        }
        return StartCastResolution.ReadyToRequest(
            roomId = effectiveRoomId,
            browserLabel = effectiveLabel,
            pairEpoch = effectiveEpoch,
        )
    }

    fun showCastControls(state: CastServiceState) =
        state.casting && state.webrtcState == "CONNECTED"

    fun shouldShowPendingCastRequest(state: CastServiceState): Boolean {
        return state.paired &&
            state.webOnline &&
            !state.casting &&
            state.castRequestPending &&
            state.lastError.isNullOrBlank()
    }

    fun resolvePhoneSignalingUi(
        state: CastServiceState,
        wifi: HotspotWifiSnapshot,
    ): PhoneSignalingUiState {
        val carBadgeText: String
        val carBadgeTone: PhoneStatusTone
        when {
            state.backgroundStandby || state.signalingState == SignalingConnectionState.STANDBY -> {
                carBadgeText = "后台休眠"
                carBadgeTone = PhoneStatusTone.NEUTRAL
            }
            state.signalingState == SignalingConnectionState.CONNECTED -> {
                when {
                    state.webOnline -> {
                        carBadgeText = "车机在线"
                        carBadgeTone = PhoneStatusTone.ONLINE
                    }
                    state.webChecking -> {
                        carBadgeText = "正在确认车机"
                        carBadgeTone = PhoneStatusTone.NEUTRAL
                    }
                    else -> {
                        carBadgeText = "车机离线"
                        carBadgeTone = PhoneStatusTone.NEUTRAL
                    }
                }
            }
            state.signalingState == SignalingConnectionState.CONNECTING -> {
                carBadgeText = "信令连接中"
                carBadgeTone = PhoneStatusTone.NEUTRAL
            }
            state.signalingState == SignalingConnectionState.RECONNECTING -> {
                carBadgeText = "信令重连中"
                carBadgeTone = PhoneStatusTone.WARN
            }
            else -> {
                carBadgeText = "信令未连接"
                carBadgeTone = PhoneStatusTone.ERROR
            }
        }

        val signalingStripText: String
        val signalingActionText: String
        val signalingTone: PhoneStatusTone
        when (state.signalingState) {
            SignalingConnectionState.CONNECTED -> {
                signalingStripText = "已连接（云端信令就绪）"
                signalingActionText = "刷新"
                signalingTone = PhoneStatusTone.ONLINE
            }
            SignalingConnectionState.CONNECTING -> {
                signalingStripText = "正在连接云端信令…"
                signalingActionText = "重试 ›"
                signalingTone = PhoneStatusTone.NEUTRAL
            }
            SignalingConnectionState.RECONNECTING -> {
                val hint = when {
                    wifi.vpnActive -> "（VPN 可能拦截连接）"
                    state.signalingError == "connect_timeout" -> "（连接超时）"
                    else -> ""
                }
                signalingStripText = "重连中$hint"
                signalingActionText = "立即重连 ›"
                signalingTone = PhoneStatusTone.WARN
            }
            SignalingConnectionState.STANDBY -> {
                signalingStripText = "后台休眠中"
                signalingActionText = "唤醒 ›"
                signalingTone = PhoneStatusTone.NEUTRAL
            }
            SignalingConnectionState.ERROR -> {
                val err = state.signalingError?.takeIf { it.isNotBlank() }?.let { "（$it）" }.orEmpty()
                signalingStripText = "连接异常$err"
                signalingActionText = "重连 ›"
                signalingTone = PhoneStatusTone.ERROR
            }
            SignalingConnectionState.DISCONNECTED -> {
                val hint = when {
                    wifi.vpnActive -> "（检测到 VPN 已开启）"
                    state.signalingError == "no_network" -> "（无可用网络）"
                    else -> ""
                }
                signalingStripText = "未连接$hint"
                signalingActionText = "重连 ›"
                signalingTone = PhoneStatusTone.ERROR
            }
        }

        val vpnHint = if (
            wifi.vpnActive &&
            (state.signalingState == SignalingConnectionState.DISCONNECTED ||
                state.signalingState == SignalingConnectionState.RECONNECTING ||
                state.signalingState == SignalingConnectionState.ERROR)
        ) {
            if (wifi.vpnBlocksWifiBind) {
                "检测到 VPN 已开启且禁止绕过，可能阻断车机热点下的信令与投屏，请关闭 VPN 或允许 castman 绕过"
            } else {
                "检测到 VPN 已开启，若信令持续无法连接，请在 VPN 中将 castman 或 go.castman.org 加入绕过规则"
            }
        } else {
            null
        }

        return PhoneSignalingUiState(
            carBadgeText = carBadgeText,
            carBadgeTone = carBadgeTone,
            signalingStripText = signalingStripText,
            signalingActionText = signalingActionText,
            signalingTone = signalingTone,
            vpnSignalingHint = vpnHint,
        )
    }

    fun canStartCast(
        state: CastServiceState,
        isActivatedReady: Boolean,
        wifiConnected: Boolean,
    ): Boolean {
        return !state.backgroundStandby &&
            state.signalingState == SignalingConnectionState.CONNECTED &&
            !state.webChecking &&
            state.webOnline &&
            isActivatedReady &&
            wifiConnected &&
            !state.castRequestPending
    }

    fun resolveStartButtonLabel(
        state: CastServiceState,
        isActivatedReady: Boolean,
        wifiConnected: Boolean = true,
    ): String {
        return when {
            state.backgroundStandby || state.signalingState == SignalingConnectionState.STANDBY ->
                "请先点击唤醒信令"
            state.signalingState == SignalingConnectionState.CONNECTING ->
                "正在连接信令…"
            state.signalingState == SignalingConnectionState.RECONNECTING ->
                "信令重连中，请稍候…"
            state.signalingState == SignalingConnectionState.DISCONNECTED ||
                state.signalingState == SignalingConnectionState.ERROR ->
                "信令未连接，请点击上方重连"
            state.webChecking ->
                "正在确认车机状态…"
            !state.webOnline ->
                "等待车机上线后开始"
            !isActivatedReady ->
                "请先完成上方激活"
            !wifiConnected ->
                "请先连接车机热点"
            state.castRequestPending ->
                "正在发起投屏…"
            else -> "开始投屏"
        }
    }
}
