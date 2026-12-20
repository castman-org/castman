package org.castman.protocol

import org.junit.Assert.*
import org.junit.Test

class WireNegotiationTest {
    @Test fun highestCommonUsesOnlyValidFourBitVersions() {
        assertEquals(2, WireNegotiation.highestCommon(listOf(3, 1, 2), listOf(2, 1, 4)))
        for (remote in listOf(emptyList(), listOf(0, 1), listOf(1, 16), listOf("1"), listOf(2))) {
            assertNull(WireNegotiation.select(remote, emptyList<String>(), null))
        }
    }

    @Test fun previousWebMayOmitDeclarationAndAnswerVersion() {
        if (org.castman.Channel.PREVIEW) {
            assertNull(WireNegotiation.fromRequest(null))
            return
        }
        val choice = WireNegotiation.fromRequest(null)!!
        assertEquals(1, choice.selected)
        assertTrue(choice.legacy)
        assertTrue(choice.acceptsAnswer(null))
        assertFalse(choice.acceptsAnswer(2))
        assertTrue(choice.supports("notification_sync"))
    }

    @Test fun explicitNegotiationRequiresMatchingAnswerAndFeatures() {
        val choice = WireNegotiation.select(listOf(2, 1), listOf("lan_signal", "future_feature"), "1.0.3")!!
        assertEquals(1, choice.selected)
        assertEquals(listOf("lan_signal"), choice.features)
        assertFalse(choice.supports("notification_sync"))
        assertTrue(choice.acceptsAnswer(1))
        assertFalse(choice.acceptsAnswer(null))
        assertFalse(choice.acceptsAnswer(2))
        assertFalse(choice.acceptsAnswer("1"))
        assertNull(WireNegotiation.select(listOf(1), listOf(42), null))
    }

    @Test fun validatesOptionalWebBuildMetadataWithoutBreakingNegotiation() {
        val valid = WireNegotiation.select(
            remote = listOf(1),
            caps = listOf("lan_signal"),
            web = "1.0.4",
            webCommit = "b45d09a",
            webBuildTime = "2026-12-15T03:25:05Z",
        )!!
        assertEquals("1.0.4", valid.diagnostics()["webVersion"])
        assertEquals("b45d09a", valid.diagnostics()["webCommit"])
        assertEquals("2026-12-15T03:25:05Z", valid.diagnostics()["webBuildTime"])

        val invalid = WireNegotiation.select(
            remote = listOf(1),
            caps = listOf("lan_signal"),
            web = "bad version",
            webCommit = "dev",
            webBuildTime = "not-a-date",
        )!!
        assertNull(invalid.diagnostics()["webVersion"])
        assertNull(invalid.diagnostics()["webCommit"])
        assertNull(invalid.diagnostics()["webBuildTime"])
    }
}
