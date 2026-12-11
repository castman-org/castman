package com.niocast.ui

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.os.Bundle
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.BarcodeCallback
import com.journeyapps.barcodescanner.BarcodeResult
import com.journeyapps.barcodescanner.DecoratedBarcodeView
import com.journeyapps.barcodescanner.DefaultDecoderFactory
import kotlin.math.roundToInt

/**
 * Portrait-locked Material 3 QR scanner activity hosting ZXing [DecoratedBarcodeView].
 */
class PortraitCaptureActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        setContent {
            NioCastTheme(darkTheme = true) {
                PortraitScannerScreen(
                    lifecycleOwner = this@PortraitCaptureActivity,
                    onCancel = {
                        setResult(Activity.RESULT_CANCELED)
                        finish()
                    },
                    onScanned = { text, format ->
                        val data = Intent().apply {
                            putExtra(Intents.Scan.RESULT, text)
                            if (!format.isNullOrBlank()) {
                                putExtra(Intents.Scan.RESULT_FORMAT, format)
                            }
                        }
                        setResult(Activity.RESULT_OK, data)
                        finish()
                    },
                )
            }
        }
    }
}

@Composable
private fun PortraitScannerScreen(
    lifecycleOwner: LifecycleOwner,
    onCancel: () -> Unit,
    onScanned: (String, String?) -> Unit,
) {
    val context = LocalContext.current
    var hasCameraPerm by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var torchEnabled by remember { mutableStateOf(false) }
    var handledResult by remember { mutableStateOf(false) }
    var scannerViewRef by remember { mutableStateOf<DecoratedBarcodeView?>(null) }
    var cutoutRect by remember { mutableStateOf<Rect?>(null) }

    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasCameraPerm = granted
    }

    LaunchedEffect(Unit) {
        if (!hasCameraPerm) {
            permLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    DisposableEffect(lifecycleOwner, hasCameraPerm, scannerViewRef) {
        val view = scannerViewRef
        if (hasCameraPerm && view != null) {
            view.resume()
        }
        val observer = LifecycleEventObserver { _, event ->
            val activeView = scannerViewRef ?: return@LifecycleEventObserver
            when (event) {
                Lifecycle.Event.ON_RESUME -> if (hasCameraPerm) activeView.resume()
                Lifecycle.Event.ON_PAUSE -> activeView.pause()
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            view?.pause()
        }
    }

    val scanTransition = rememberInfiniteTransition(label = "qr_scanline")
    val scanFraction by scanTransition.animateFloat(
        initialValue = 0.05f,
        targetValue = 0.92f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 2200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "qr_scanline_y",
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF0A0A0A)),
    ) {
        if (hasCameraPerm) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    DecoratedBarcodeView(ctx).apply {
                        viewFinder?.visibility = View.GONE
                        statusView?.visibility = View.GONE
                        barcodeView?.decoderFactory = DefaultDecoderFactory(
                            listOf(BarcodeFormat.QR_CODE),
                        )
                        decodeSingle(object : BarcodeCallback {
                            override fun barcodeResult(result: BarcodeResult?) {
                                val text = result?.text ?: return
                                if (handledResult) return
                                handledResult = true
                                pause()
                                onScanned(text, result.barcodeFormat?.name)
                            }
                        })
                        scannerViewRef = this
                    }
                },
            )

            // Scrim with rounded square cutout pixel-aligned to the viewfinder Box below
            Canvas(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen),
            ) {
                drawRect(color = Color(0xA60A0A0A))
                val rect = cutoutRect
                if (rect != null && rect.width > 0f && rect.height > 0f) {
                    drawRoundRect(
                        color = Color.Transparent,
                        topLeft = Offset(rect.left, rect.top),
                        size = Size(rect.width, rect.height),
                        cornerRadius = CornerRadius(26.dp.toPx(), 26.dp.toPx()),
                        blendMode = BlendMode.Clear,
                    )
                }
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.SpaceBetween,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // Top controls
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(Color(0x24FFFFFF))
                        .clickable(onClick = onCancel)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                ) {
                    Text(
                        text = "← 返回",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = Color.White,
                    )
                }

                Text(
                    text = "竖屏扫码配对",
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                )

                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (torchEnabled) Color(0x4D38BDF8) else Color(0x24FFFFFF))
                        .clickable(enabled = hasCameraPerm) {
                            val next = !torchEnabled
                            torchEnabled = next
                            if (next) {
                                scannerViewRef?.setTorchOn()
                            } else {
                                scannerViewRef?.setTorchOff()
                            }
                        }
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    Text(
                        text = if (torchEnabled) "关闭照明" else "照明",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = if (torchEnabled) Color(0xFF7DD3FC) else Color.White,
                    )
                }
            }

            if (hasCameraPerm) {
                val travelPx = with(LocalDensity.current) { (220.dp - 24.dp).toPx() }
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(20.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(220.dp)
                            .onGloballyPositioned { coords ->
                                cutoutRect = coords.boundsInRoot()
                            }
                            .clip(RoundedCornerShape(26.dp))
                            .border(
                                width = 2.dp,
                                color = Color(0xB338BDF8),
                                shape = RoundedCornerShape(26.dp),
                            ),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp)
                                .offset {
                                    IntOffset(
                                        x = 0,
                                        y = (12.dp.toPx() + travelPx * scanFraction).roundToInt(),
                                    )
                                }
                                .height(3.dp)
                                .background(
                                    brush = Brush.horizontalGradient(
                                        listOf(
                                            Color.Transparent,
                                            Color(0xFF38BDF8),
                                            Color(0xFF7DD3FC),
                                            Color(0xFF38BDF8),
                                            Color.Transparent,
                                        ),
                                    ),
                                    shape = CircleShape,
                                ),
                        )
                    }

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier.padding(horizontal = 24.dp),
                    ) {
                        Text(
                            text = "请垂直握持手机，对准车机二维码",
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            color = Color.White,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = "支持自动识别 NIO Cast 车机配对二维码",
                            fontSize = 12.sp,
                            color = Color(0xFF94A3B8),
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            } else {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp)
                        .clip(RoundedCornerShape(24.dp))
                        .background(Color(0xFF1A1D24))
                        .padding(24.dp),
                ) {
                    Text(
                        text = "需要相机权限以扫描车机二维码",
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White,
                        textAlign = TextAlign.Center,
                    )
                    Text(
                        text = "NIO Cast 仅在扫码配对时使用相机，不会录制或上传影像。",
                        fontSize = 12.sp,
                        color = Color(0xFF9AA0A6),
                        textAlign = TextAlign.Center,
                    )
                    Button(
                        onClick = { permLauncher.launch(Manifest.permission.CAMERA) },
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = Color(0xFF38BDF8),
                            contentColor = Color(0xFF082F49),
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("授权相机扫码", fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }

            Spacer(modifier = Modifier.height(12.dp))
        }
    }
}
