package org.castman.service

import org.castman.signaling.PairedCarInfo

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

    fun shouldShowPendingCastRequest(state: CastServiceState): Boolean {
        return state.paired &&
            state.webOnline &&
            !state.casting &&
            state.castRequestPending &&
            state.lastError.isNullOrBlank()
    }
}
