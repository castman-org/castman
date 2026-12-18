package org.castman.signaling

import org.junit.Assert.assertEquals
import org.junit.Test

class SavedBrowsersTest {
    private val a = PairedCarInfo("a", 3, "first", "Chrome", "https://one", "a-pass")
    private val b = PairedCarInfo("b", 7, "second", "Chrome", "https://one", "b-pass")

    @Test fun switchingBackPreservesBothCredentials() {
        val inactive = inactiveAfterSelection(listOf(a), b)
        assertEquals(listOf(a), inactive)
        assertEquals(listOf(b), inactiveAfterSelection(listOf(b) + inactive, a))
    }

    @Test fun pairingAgainReplacesOnlyTheSameBrowserOnTheSameServer() {
        val other = a.copy(serverUrl = "https://two")
        val updated = a.copy(roomId = "new", pairEpoch = 4)
        assertEquals(listOf(other, b), inactiveAfterSelection(listOf(other, a, b), updated))
    }

    @Test fun manualRoomsWithEmptyBrowserIdsRemainDistinct() {
        val first = a.copy(browserId = "")
        val second = b.copy(browserId = "")
        assertEquals(listOf(second), inactiveAfterSelection(listOf(first, second), a))
        assertEquals(listOf(first), inactiveAfterSelection(listOf(first, second), second))
    }
}
