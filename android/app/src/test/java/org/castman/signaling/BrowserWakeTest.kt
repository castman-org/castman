package org.castman.signaling

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserWakeTest {
    private val browser = PairedCarInfo("room", 4, "browser", "Chrome", "https://example.org", "")
    private val wake = BrowserWake(4, 100_000, 220_000)

    @Test fun acceptsLiveRequestOnlyOnce() {
        assertTrue(wake.validFor(browser, 99_999, 105_000))
        assertFalse(wake.validFor(browser, 100_000, 105_000))
        assertFalse(wake.validFor(browser, 110_000, 115_000))
    }

    @Test fun ignoresCancelledExpiredAndInvalidRequests() {
        assertFalse(BrowserWake(4, 0, 0).validFor(browser, 0, 105_000))
        assertFalse(wake.validFor(browser, 0, 220_000))
        assertFalse(wake.copy(expires = 220_001).validFor(browser, 0, 105_000))
        assertFalse(wake.validFor(browser, 0, 1))
        assertFalse(wake.validFor(browser.copy(pairEpoch = 5), 0, 105_000))
        assertFalse(wake.validFor(browser.copy(browserId = ""), 0, 105_000))
    }
}
