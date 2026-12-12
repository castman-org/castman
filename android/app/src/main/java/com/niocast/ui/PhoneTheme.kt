package com.niocast.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

internal enum class Appearance(val key: String, val label: String) {
    AUTO("auto", "自动"),
    LIGHT("light", "日间"),
    DARK("dark", "夜间"),
}

// Keep role colors in sync with web/src/styles/main.css.
private val SkylineLight = lightColorScheme(
    primary = Color(0xFF126B80),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD2E8EE),
    onPrimaryContainer = Color(0xFF124E5C),
    secondary = Color(0xFF126B80),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFD9EBF0),
    onSecondaryContainer = Color(0xFF105466),
    tertiary = Color(0xFF08776C),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFCEEEE6),
    onTertiaryContainer = Color(0xFF0B584F),
    background = Color(0xFFEFF3F7),
    onBackground = Color(0xFF172631),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF172631),
    surfaceVariant = Color(0xFFE0E9F0),
    onSurfaceVariant = Color(0xFF516575),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFFFFFF),
    surfaceContainer = Color(0xFFE3EBF2),
    surfaceContainerHigh = Color(0xFFD9E4ED),
    surfaceContainerHighest = Color(0xFFD1DEE7),
    error = Color(0xFFAE3933),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFAE4E1),
    onErrorContainer = Color(0xFF8A2924),
    outline = Color(0xFF516575),
    outlineVariant = Color(0xFFCAD7E0),
)

private val SkylineDark = darkColorScheme(
    primary = Color(0xFF8BD5DF),
    onPrimary = Color(0xFF0B2830),
    primaryContainer = Color(0xFF23404D),
    onPrimaryContainer = Color(0xFFA8E2EB),
    secondary = Color(0xFF8BD5DF),
    onSecondary = Color(0xFF0B2830),
    secondaryContainer = Color(0xFF243D49),
    onSecondaryContainer = Color(0xFFA7DFE8),
    tertiary = Color(0xFF76D8C4),
    onTertiary = Color(0xFF0C302C),
    tertiaryContainer = Color(0xFF163A38),
    onTertiaryContainer = Color(0xFF96E8D7),
    background = Color(0xFF0E151D),
    onBackground = Color(0xFFE6EDF3),
    surface = Color(0xFF1B2632),
    onSurface = Color(0xFFE6EDF3),
    surfaceVariant = Color(0xFF243340),
    onSurfaceVariant = Color(0xFFA6B6C4),
    surfaceContainerLowest = Color(0xFF0E151D),
    surfaceContainerLow = Color(0xFF1B2632),
    surfaceContainer = Color(0xFF16212B),
    surfaceContainerHigh = Color(0xFF253440),
    surfaceContainerHighest = Color(0xFF304351),
    error = Color(0xFFFFA59D),
    onError = Color(0xFF4B1916),
    errorContainer = Color(0xFF3A2528),
    onErrorContainer = Color(0xFFFFC3BC),
    outline = Color(0xFFA6B6C4),
    outlineVariant = Color(0xFF374653),
)

@Immutable
internal data class NioPhoneSemanticColors(
    val warnContainer: Color,
    val onWarnContainer: Color,
    val iconBadgeScrim: Color,
    val onlineBg: Color,
    val onlineText: Color,
    val onlineDot: Color,
    val offlineBg: Color,
    val offlineText: Color,
    val offlineDot: Color,
    val successText: Color,
    val successAction: Color,
    val dangerAction: Color,
    val dangerActionText: Color,
    val dangerText: Color,
    val outlineHairline: Color,
    val badgeDot: Color,
)

private val LightSemanticColors = NioPhoneSemanticColors(
    warnContainer = Color(0xFFFFEED8),
    onWarnContainer = Color(0xFF7C2D12),
    iconBadgeScrim = Color(0x14000000),
    onlineBg = Color(0x2410B981),
    onlineText = Color(0xFF08776C),
    onlineDot = Color(0xFF109487),
    offlineBg = Color(0x2464748B),
    offlineText = Color(0xFF516575),
    offlineDot = Color(0xFF657888),
    successText = Color(0xFF08776C),
    successAction = Color(0xFF08776C),
    dangerAction = Color(0xFFAE3933),
    dangerActionText = Color(0xFFFFFFFF),
    dangerText = Color(0xFFAE3933),
    outlineHairline = Color(0x1F172631),
    badgeDot = Color(0xFFF43F5E),
)

private val DarkSemanticColors = NioPhoneSemanticColors(
    warnContainer = Color(0xFF3C3022),
    onWarnContainer = Color(0xFFFFDCC2),
    iconBadgeScrim = Color(0x24FFFFFF),
    onlineBg = Color(0x2910B981),
    onlineText = Color(0xFF76D8C4),
    onlineDot = Color(0xFF109487),
    offlineBg = Color(0x2964748B),
    offlineText = Color(0xFFA6B6C4),
    offlineDot = Color(0xFFA6B6C4),
    successText = Color(0xFF76D8C4),
    successAction = Color(0xFF08776C),
    dangerAction = Color(0xFFAE3933),
    dangerActionText = Color(0xFFFFFFFF),
    dangerText = Color(0xFFFFA59D),
    outlineHairline = Color(0x1FE6EDF3),
    badgeDot = Color(0xFFF43F5E),
)

internal val LocalNioPhoneColors = staticCompositionLocalOf { LightSemanticColors }

@Composable
internal fun NioCastTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val colorScheme = if (darkTheme) SkylineDark else SkylineLight
    val semanticColors = if (darkTheme) DarkSemanticColors else LightSemanticColors
    CompositionLocalProvider(LocalNioPhoneColors provides semanticColors) {
        MaterialTheme(
            colorScheme = colorScheme,
            content = content,
        )
    }
}

@Composable
internal fun PhoneBrandIcon(
    modifier: Modifier = Modifier,
    size: Dp = 28.dp,
) {
    Canvas(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(size * 0.22f)),
    ) {
        val w = this.size.width
        val h = this.size.height
        fun tx(x: Float): Float = (x - 16f) / 76f * w
        fun ty(y: Float): Float = (y - 16f) / 76f * h
        fun ts(s: Float): Float = s / 76f * w

        drawRect(color = Color(0xFF0B0D12))
        drawRect(
            brush = Brush.radialGradient(
                colors = listOf(Color(0xD91A2433), Color(0xD9090B0F)),
                center = Offset(tx(54f), ty(42f)),
                radius = ts(56f),
            ),
        )
        drawRect(
            brush = Brush.radialGradient(
                colors = listOf(Color(0x2E4AC4D4), Color(0x004AC4D4)),
                center = Offset(tx(54f), ty(25f)),
                radius = ts(42f),
            ),
        )

        val framePath = Path().apply {
            moveTo(tx(28.5f), ty(48.2f))
            lineTo(tx(28.5f), ty(40.7f))
            arcTo(
                rect = Rect(tx(28.5f), ty(34.5f), tx(40.9f), ty(46.9f)),
                startAngleDegrees = 180f,
                sweepAngleDegrees = 90f,
                forceMoveTo = false,
            )
            lineTo(tx(73.3f), ty(34.5f))
            arcTo(
                rect = Rect(tx(67.1f), ty(34.5f), tx(79.5f), ty(46.9f)),
                startAngleDegrees = 270f,
                sweepAngleDegrees = 90f,
                forceMoveTo = false,
            )
            lineTo(tx(79.5f), ty(67.3f))
            arcTo(
                rect = Rect(tx(67.1f), ty(61.1f), tx(79.5f), ty(73.5f)),
                startAngleDegrees = 0f,
                sweepAngleDegrees = 90f,
                forceMoveTo = false,
            )
            lineTo(tx(53.0f), ty(73.5f))
        }
        drawPath(
            path = framePath,
            color = Color(0xFFF3F4F6),
            style = Stroke(width = ts(4.6f), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )

        drawCircle(
            color = Color(0xFF5CD6E5),
            radius = ts(3.0f),
            center = Offset(tx(29.5f), ty(72.5f)),
        )
        drawArc(
            color = Color(0xFF4AC4D4),
            startAngle = -90f,
            sweepAngle = 90f,
            useCenter = false,
            topLeft = Offset(tx(20.3f), ty(63.3f)),
            size = Size(ts(18.4f), ts(18.4f)),
            style = Stroke(width = ts(4.2f), cap = StrokeCap.Round),
        )
        drawArc(
            color = Color(0xFF4AC4D4),
            startAngle = -90f,
            sweepAngle = 90f,
            useCenter = false,
            topLeft = Offset(tx(13.1f), ty(56.1f)),
            size = Size(ts(32.8f), ts(32.8f)),
            style = Stroke(width = ts(4.2f), cap = StrokeCap.Round),
        )

        drawRoundRect(
            color = Color(0x6B4AC4D4),
            topLeft = Offset(tx(50.5f), ty(42.5f)),
            size = Size(ts(9.3f), ts(20.0f)),
            cornerRadius = CornerRadius(ts(2.4f), ts(2.4f)),
        )
        drawRoundRect(
            brush = Brush.verticalGradient(
                colors = listOf(Color(0xFF6CE0EE), Color(0xFF29A3B5)),
                startY = ty(42.5f),
                endY = ty(65.5f),
            ),
            topLeft = Offset(tx(62.6f), ty(42.5f)),
            size = Size(ts(9.8f), ts(23.0f)),
            cornerRadius = CornerRadius(ts(2.4f), ts(2.4f)),
        )

        drawRoundRect(
            color = Color(0x1CFFFFFF),
            topLeft = Offset(w * 0.008f, h * 0.008f),
            size = Size(w * 0.984f, h * 0.984f),
            cornerRadius = CornerRadius(w * 0.212f, h * 0.212f),
            style = Stroke(width = w * 0.015f),
        )
    }
}

@Composable
internal fun PhoneIconCar(
    modifier: Modifier = Modifier,
    size: Dp = 22.dp,
    tint: Color = MaterialTheme.colorScheme.onSurface,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = Stroke(width = w * 0.08f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        val cabin = Path().apply {
            moveTo(w * 0.22f, h * 0.45f)
            lineTo(w * 0.32f, h * 0.24f)
            lineTo(w * 0.68f, h * 0.24f)
            lineTo(w * 0.78f, h * 0.45f)
        }
        drawPath(cabin, color = tint, style = stroke)
        drawRoundRect(
            color = tint,
            topLeft = Offset(w * 0.14f, h * 0.45f),
            size = Size(w * 0.72f, h * 0.28f),
            cornerRadius = CornerRadius(w * 0.10f, w * 0.10f),
            style = stroke,
        )
        drawCircle(
            color = tint,
            radius = w * 0.055f,
            center = Offset(w * 0.29f, h * 0.59f),
        )
        drawCircle(
            color = tint,
            radius = w * 0.055f,
            center = Offset(w * 0.71f, h * 0.59f),
        )
        drawLine(
            color = tint,
            start = Offset(w * 0.25f, h * 0.73f),
            end = Offset(w * 0.25f, h * 0.80f),
            strokeWidth = stroke.width,
            cap = StrokeCap.Round,
        )
        drawLine(
            color = tint,
            start = Offset(w * 0.75f, h * 0.73f),
            end = Offset(w * 0.75f, h * 0.80f),
            strokeWidth = stroke.width,
            cap = StrokeCap.Round,
        )
    }
}

@Composable
internal fun PhoneIconQr(
    modifier: Modifier = Modifier,
    size: Dp = 32.dp,
    tint: Color = MaterialTheme.colorScheme.onPrimaryContainer,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val sw = w * 0.08f
        val stroke = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round)
        val boxSize = Size(w * 0.29f, h * 0.29f)
        val radius = CornerRadius(w * 0.05f, w * 0.05f)
        drawRoundRect(tint, Offset(w * 0.14f, h * 0.14f), boxSize, radius, style = stroke)
        drawRoundRect(tint, Offset(w * 0.57f, h * 0.14f), boxSize, radius, style = stroke)
        drawRoundRect(tint, Offset(w * 0.14f, h * 0.57f), boxSize, radius, style = stroke)

        drawRect(tint, Offset(w * 0.235f, h * 0.235f), Size(w * 0.10f, h * 0.10f))
        drawRect(tint, Offset(w * 0.665f, h * 0.235f), Size(w * 0.10f, h * 0.10f))
        drawRect(tint, Offset(w * 0.235f, h * 0.665f), Size(w * 0.10f, h * 0.10f))

        drawRect(tint, Offset(w * 0.57f, h * 0.57f), Size(w * 0.11f, h * 0.11f))
        drawRect(tint, Offset(w * 0.75f, h * 0.57f), Size(w * 0.11f, h * 0.11f))
        drawRect(tint, Offset(w * 0.57f, h * 0.75f), Size(w * 0.11f, h * 0.11f))
        drawRect(tint, Offset(w * 0.75f, h * 0.75f), Size(w * 0.11f, h * 0.11f))
    }
}

@Composable
internal fun PhoneIconWifi(
    modifier: Modifier = Modifier,
    size: Dp = 18.dp,
    tint: Color = MaterialTheme.colorScheme.onSurface,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = Stroke(width = w * 0.09f, cap = StrokeCap.Round)
        drawArc(
            color = tint,
            startAngle = -135f,
            sweepAngle = 90f,
            useCenter = false,
            topLeft = Offset(w * 0.08f, h * 0.20f),
            size = Size(w * 0.84f, h * 0.84f),
            style = stroke,
        )
        drawArc(
            color = tint,
            startAngle = -135f,
            sweepAngle = 90f,
            useCenter = false,
            topLeft = Offset(w * 0.24f, h * 0.36f),
            size = Size(w * 0.52f, h * 0.52f),
            style = stroke,
        )
        drawCircle(
            color = tint,
            radius = w * 0.065f,
            center = Offset(w * 0.50f, h * 0.76f),
        )
    }
}

@Composable
internal fun PhoneIconBolt(
    modifier: Modifier = Modifier,
    size: Dp = 18.dp,
    tint: Color = MaterialTheme.colorScheme.onErrorContainer,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val path = Path().apply {
            moveTo(w * 0.54f, h * 0.10f)
            lineTo(w * 0.20f, h * 0.56f)
            lineTo(w * 0.48f, h * 0.56f)
            lineTo(w * 0.42f, h * 0.90f)
            lineTo(w * 0.80f, h * 0.44f)
            lineTo(w * 0.52f, h * 0.44f)
            close()
        }
        drawPath(
            path = path,
            color = tint,
            style = Stroke(width = w * 0.085f, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

@Composable
internal fun PhoneIconRefresh(
    modifier: Modifier = Modifier,
    size: Dp = 18.dp,
    tint: Color = LocalNioPhoneColors.current.onWarnContainer,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val sw = w * 0.09f
        val stroke = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round)
        drawArc(
            color = tint,
            startAngle = -50f,
            sweepAngle = 285f,
            useCenter = false,
            topLeft = Offset(w * 0.16f, h * 0.16f),
            size = Size(w * 0.68f, h * 0.68f),
            style = stroke,
        )
        val arrow = Path().apply {
            moveTo(w * 0.66f, h * 0.15f)
            lineTo(w * 0.82f, h * 0.28f)
            lineTo(w * 0.64f, h * 0.34f)
        }
        drawPath(arrow, color = tint, style = stroke)
    }
}

@Composable
internal fun PhoneIconCheck(
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
    tint: Color = MaterialTheme.colorScheme.onTertiaryContainer,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val path = Path().apply {
            moveTo(w * 0.18f, h * 0.54f)
            lineTo(w * 0.40f, h * 0.76f)
            lineTo(w * 0.84f, h * 0.26f)
        }
        drawPath(
            path = path,
            color = tint,
            style = Stroke(width = w * 0.12f, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

@Composable
internal fun PhoneIconSettings(
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    tint: Color = MaterialTheme.colorScheme.onSurface,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val cx = w / 2f
        val cy = this.size.height / 2f
        val sw = w * 0.085f
        val stroke = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round)
        drawCircle(color = tint, radius = w * 0.25f, center = Offset(cx, cy), style = stroke)
        drawCircle(color = tint, radius = w * 0.10f, center = Offset(cx, cy), style = stroke)
        val innerR = w * 0.27f
        val outerR = w * 0.40f
        for (i in 0 until 8) {
            val angle = i * (PI / 4.0)
            val cosA = cos(angle).toFloat()
            val sinA = sin(angle).toFloat()
            drawLine(
                color = tint,
                start = Offset(cx + innerR * cosA, cy + innerR * sinA),
                end = Offset(cx + outerR * cosA, cy + outerR * sinA),
                strokeWidth = sw,
                cap = StrokeCap.Round,
            )
        }
    }
}

@Composable
internal fun PhoneIconBack(
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
    tint: Color = MaterialTheme.colorScheme.onSurface,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val sw = w * 0.11f
        val stroke = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round)
        drawLine(
            color = tint,
            start = Offset(w * 0.78f, h * 0.50f),
            end = Offset(w * 0.22f, h * 0.50f),
            strokeWidth = sw,
            cap = StrokeCap.Round,
        )
        val head = Path().apply {
            moveTo(w * 0.46f, h * 0.24f)
            lineTo(w * 0.20f, h * 0.50f)
            lineTo(w * 0.46f, h * 0.76f)
        }
        drawPath(head, color = tint, style = stroke)
    }
}

@Composable
internal fun PhoneIconChevronRight(
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val path = Path().apply {
            moveTo(w * 0.36f, h * 0.22f)
            lineTo(w * 0.64f, h * 0.50f)
            lineTo(w * 0.36f, h * 0.78f)
        }
        drawPath(
            path = path,
            color = tint,
            style = Stroke(width = w * 0.11f, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}
