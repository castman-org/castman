package org.castman.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.Dp

// Monochrome marks in a 24 × 24 viewport, tinted for both phone themes.
internal enum class BrowserType(val title: String, val mark: String = "") {
    NIO("蔚来车机", "M1 12.8 A11 11 0 0 1 23 12.8 H18 Q17.1 12.8 16.9 12 A5 5 0 0 0 7.1 12 Q6.9 12.8 6 12.8 Z M2.1 17.6 L6.6 13.1 Q6.9 12.8 7.4 12.8 H16.6 Q17.1 12.8 17.4 13.1 L21.9 17.6 A11 11 0 0 1 17.7 22.2 L12.5 17 Q12 16.5 11.5 17 L6.3 22.2 A11 11 0 0 1 2.1 17.6 Z"),
    TESLA("Tesla 车机", "M1 3 Q12 -1 23 3 L22 5 Q12 1 2 5 Z M3 6 Q7 4 10 5 L12 7 L14 5 Q18 4 21 6 L18 9 L15 8 L12 23 L9 8 L6 9 Z"),
    BYD("比亚迪车机", "M0 7H6Q10 7 8 12Q10 17 6 17H0V11H6V9H0Z M2 13V15H6V13Z M10 7H12V11H14V7H16V13H14V17H12V13H10Z M17 7H20Q24 7 24 12Q24 17 20 17H17V11H19V15Q22 15 22 12Q22 9 20 9H17Z"),
    CAR("车机"),
    CHROME("Chrome 浏览器", "M3 6 A11 11 0 0 1 22 7 H12 Q8 7 7 11 Z M22.5 8.5 A11 11 0 0 1 13 23 L17 14 Q18 11 16 8.5 Z M11 23 A11 11 0 0 1 2 8 L7 15 Q9 18 14 17 Z M12 8.5 A3.5 3.5 0 1 0 12 15.5 A3.5 3.5 0 1 0 12 8.5"),
    EDGE("Edge 浏览器", "M1 12 C1 0 16 -3 22 7 C26 16 15 19 11 13 C18 14 16 7 10 7 Q4 7 1 12 Z M10 8 C3 15 15 22 22 16 C17 28 1 23 1 14 Q4 8 10 8 Z"),
    FIREFOX("Firefox 浏览器"),
    SAFARI("Safari 浏览器"),
    BROWSER("浏览器")
}

internal fun browserType(kind: String, label: String): BrowserType {
    BrowserType.entries.firstOrNull { it.name.equals(kind, ignoreCase = true) }?.let { return it }
    val base = label.substringBefore(" · ")
    if (base == "智能座舱") return BrowserType.CAR
    return BrowserType.entries.firstOrNull { base == it.title || base == it.title.removeSuffix(" 浏览器") }
        ?: BrowserType.BROWSER
}

@Composable
internal fun BrowserIcon(browser: BrowserType, size: Dp, tint: Color) {
    if (browser == BrowserType.CAR) {
        PhoneIconCar(size = size, tint = tint)
        return
    }
    val path = remember(browser) {
        val globe = "M12 1 A11 11 0 1 0 12 23 A11 11 0 1 0 12 1 M3 11 Q4 5 8 4 L6 11 Z M3 13 L6 13 L8 20 Q4 19 3 13 M21 11 Q20 5 16 4 L18 11 Z M21 13 L18 13 L16 20 Q20 19 21 13 M8 11 Q12 -4 16 11 Z M8 13 Q12 28 16 13 Z"
        PathParser().parsePathString(browser.mark.ifBlank { globe }).toPath().apply {
            fillType = PathFillType.EvenOdd
        }
    }
    Canvas(Modifier.size(size)) {
        scale(this.size.width / 24f, pivot = androidx.compose.ui.geometry.Offset.Zero) { drawPath(path, tint) }
    }
}
