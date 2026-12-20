package org.castman.daemon

import org.castman.apps.CarUi
import android.content.ClipData
import android.content.ClipboardManager
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.display.VirtualDisplayConfig
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface

/**
 * Reflection bridge for Android hidden/system APIs executed inside DisplayHostDaemon
 * under shell privileges (UID 2000 via built-in Wireless Debugging or local ADB tcpip 5555).
 * Supports Android 8 through Android 17 (API 37).
 */
object HiddenApi {
    private const val TAG = "CastmanHiddenApi"

    internal const val VIRTUAL_DISPLAY_FLAG_PUBLIC = 1 shl 0
    internal const val VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR = 1 shl 4
    internal const val VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY = 1 shl 3
    internal const val VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH = 1 shl 6
    internal const val VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT = 1 shl 7
    internal const val VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 shl 8
    internal const val VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS = 1 shl 9
    internal const val VIRTUAL_DISPLAY_FLAG_TRUSTED = 1 shl 10
    internal const val VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP = 1 shl 11
    internal const val VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED = 1 shl 12

    internal const val DISPLAY_IME_POLICY_LOCAL = 0
    internal const val WINDOWING_MODE_FULLSCREEN = 1
    internal const val WINDOWING_MODE_MULTI_WINDOW = 6

    private const val FLAG_ACTIVITY_NEW_TASK = "0x10000000"

    /**
     * Apps whose header layout caches Display-0's `status_bar_height` when `isInMultiWindowMode()`
     * is false (e.g. WeChat `LauncherUI` stacking its `ActionBar` at `WindowInsets.top = 0` above
     * its `TaskBarContainer` at cached `~46dp`). Running their virtual display in generic
     * `WINDOWING_MODE_MULTI_WINDOW` (Android 11+ / API 30+) sets `isInMultiWindowMode() = true`
     * so both headers align at `0dp` while still filling the display edge-to-edge without any
     * freeform window caption or shadow.
     */
    private val MULTI_WINDOW_MODE_PACKAGES = setOf(
        "com.tencent.mm",
    )

    private const val POWER_MODE_OFF = 0
    private const val POWER_MODE_NORMAL = 2

    @Volatile
    private var displayControlAttempted = false
    @Volatile
    private var displayControlClass: Class<*>? = null

    private var inputManagerInstance: Any? = null
    private var injectInputMethod: java.lang.reflect.Method? = null
    private var setDisplayIdMethod: java.lang.reflect.Method? = null

    /**
     * Queries the true logical size (respecting current rotation) of a display via DisplayManagerGlobal.
     * Essential for display 0 where physical logical size (e.g. 1440x3200) differs from mirror encoder size,
     * and for virtual displays whose logical size is overridden to match display 0's density.
     */
    fun getDisplayLogicalSize(displayId: Int): Pair<Int, Int>? {
        val info = getDisplayLogicalMetrics(displayId) ?: return null
        return Pair(info.first, info.second)
    }

    /**
     * Returns (logicalWidth, logicalHeight, logicalDensityDpi) for the given displayId.
     */
    fun getDisplayLogicalMetrics(displayId: Int): Triple<Int, Int, Int>? {
        return try {
            val dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal")
            val dmg = dmgClass.getMethod("getInstance").invoke(null)
            val info = dmgClass.getMethod("getDisplayInfo", Int::class.javaPrimitiveType)
                .invoke(dmg, displayId) ?: return null
            val infoClass = info.javaClass
            val w = infoClass.getField("logicalWidth").getInt(info)
            val h = infoClass.getField("logicalHeight").getInt(info)
            val dpi = infoClass.getField("logicalDensityDpi").getInt(info)
            if (w > 0 && h > 0) Triple(w, h, if (dpi > 0) dpi else 320) else null
        } catch (t: Throwable) {
            Log.w(TAG, "getDisplayLogicalMetrics($displayId) failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    /**
     * Overrides the logical size of a virtual display (displayId > 0) while keeping
     * the underlying MediaCodec physical surface compact. Native display density is set at
     * creation/resize time via `VirtualDisplayConfig` / `VirtualDisplay.resize` (matching Display 0)
     * rather than `setForcedDisplayDensityForUser`, avoiding persistent `display_settings.xml`
     * entries and MIUI/HyperOS global font/IME density hooks.
     */
    fun setVirtualDisplayLogicalMetrics(
        displayId: Int,
        width: Int,
        height: Int,
        applyPolicy: Boolean = true,
    ): Boolean {
        if (displayId <= 0) return false
        try {
            val wmgClass = Class.forName("android.view.WindowManagerGlobal")
            val wm = wmgClass.getMethod("getWindowManagerService").invoke(null)
            if (wm != null) {
                val wmClass = wm.javaClass
                wmClass.getMethod(
                    "setForcedDisplaySize",
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                ).invoke(wm, displayId, width, height)
                if (applyPolicy) {
                    // Keep virtual displays strictly upright (ROTATION_0) so portrait-locked apps
                    // (e.g. iQIYI home / Douyin) never rotate a landscape car/fullscreen display 90° sideways.
                    runCatching {
                        wmClass.getMethod(
                            "setFixedToUserRotation",
                            Int::class.javaPrimitiveType,
                            Int::class.javaPrimitiveType,
                        ).invoke(wm, displayId, 2) // FIXED_TO_USER_ROTATION_ENABLED
                    }
                    runCatching {
                        wmClass.getMethod(
                            "setIgnoreOrientationRequest",
                            Int::class.javaPrimitiveType,
                            Boolean::class.javaPrimitiveType,
                        ).invoke(wm, displayId, true)
                    }
                    runCatching {
                        val m3 = wmClass.methods.firstOrNull {
                            it.name == "freezeDisplayRotation" && it.parameterTypes.size == 3
                        }
                        val m2 = wmClass.methods.firstOrNull {
                            it.name == "freezeDisplayRotation" && it.parameterTypes.size == 2
                        }
                        when {
                            m3 != null -> m3.invoke(wm, displayId, 0, "castman")
                            m2 != null -> m2.invoke(wm, displayId, 0)
                        }
                    }
                    // Keep soft keyboard (IME) appearing locally on this trusted app virtual display
                    // even though system decorations (status bar / nav bar) are disabled.
                    runCatching {
                        wmClass.getMethod(
                            "setDisplayImePolicy",
                            Int::class.javaPrimitiveType,
                            Int::class.javaPrimitiveType,
                        ).invoke(wm, displayId, DISPLAY_IME_POLICY_LOCAL)
                    }
                }
                Log.i(
                    TAG,
                    "setVirtualDisplayLogicalMetrics(d=$displayId) -> ${width}x${height} (applyPolicy=$applyPolicy) via IWindowManager",
                )
                return true
            }
        } catch (t: Throwable) {
            Log.w(TAG, "IWindowManager display override failed, falling back to wm CLI: ${t.cause?.message ?: t.message}")
        }
        return try {
            val proc = Runtime.getRuntime().exec(
                arrayOf(
                    "sh",
                    "-c",
                    buildForcedSizeShellCommand(displayId, width, height, applyPolicy),
                ),
            )
            val code = proc.waitFor()
            Log.i(TAG, "setVirtualDisplayLogicalMetrics(d=$displayId) -> ${width}x${height} via wm CLI (exit=$code)")
            code == 0
        } catch (t: Throwable) {
            Log.e(TAG, "wm CLI override failed: ${t.message}")
            false
        }
    }

    internal fun buildForcedSizeShellCommand(
        displayId: Int,
        width: Int,
        height: Int,
        applyPolicy: Boolean,
    ): String {
        val policyCmd = if (applyPolicy) {
            " && (" +
                "wm fixed-to-user-rotation -d $displayId enabled 2>/dev/null; " +
                "wm user-rotation -d $displayId lock 0 2>/dev/null; " +
                "wm set-ignore-orientation-request -d $displayId true 2>/dev/null; true)"
        } else {
            ""
        }
        return "wm size ${width}x${height} -d $displayId$policyCmd"
    }

    fun clearStaleForcedDisplayDensity(displayId: Int) {
        if (displayId <= 0) return
        try {
            val wmgClass = Class.forName("android.view.WindowManagerGlobal")
            val wm = wmgClass.getMethod("getWindowManagerService").invoke(null)
            if (wm != null) {
                wm.javaClass.getMethod(
                    "clearForcedDisplayDensityForUser",
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                ).invoke(wm, displayId, 0)
                return
            }
        } catch (_: Throwable) {
        }
        try {
            Runtime.getRuntime().exec(
                arrayOf("sh", "-c", "wm density reset -d $displayId")
            ).waitFor()
        } catch (_: Throwable) {
        }
    }

    /**
     * Sets the default windowing mode of a display. Available on Android 10+ (API 29); returns
     * false on older releases where the IWindowManager method does not exist.
     *
     * Pinning independent virtual displays to fullscreen prevents phones with Developer Options
     * "Force desktop mode" (or OEM freeform secondary-display defaults) from opening casted apps
     * inside freeform windows instead of filling the display edge-to-edge.
     */
    fun setDisplayWindowingMode(displayId: Int, windowingMode: Int): Boolean {
        if (displayId <= 0) return false
        return try {
            val wmgClass = Class.forName("android.view.WindowManagerGlobal")
            val wm = wmgClass.getMethod("getWindowManagerService").invoke(null) ?: return false
            wm.javaClass.getMethod(
                "setWindowingMode",
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
            ).invoke(wm, displayId, windowingMode)
            Log.i(TAG, "setDisplayWindowingMode(d=$displayId) -> mode=$windowingMode via IWindowManager")
            true
        } catch (t: Throwable) {
            Log.w(TAG, "setDisplayWindowingMode(d=$displayId, mode=$windowingMode) failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    /**
     * Mirrors physical main display (displayId = 0) onto the MediaCodec input Surface.
     * On Android 11..17 uses `DisplayManager.createVirtualDisplay(name, w, h, displayIdToMirror, surface)`
     * after SurfaceControl.createDisplay was removed in Android 14.
     */
    fun createMainScreenMirrorVirtualDisplay(
        name: String,
        width: Int,
        height: Int,
        surface: Surface,
    ): VirtualDisplay? {
        // Path 1: Static hidden DisplayManager.createVirtualDisplay(String, int, int, int displayIdToMirror, Surface)
        try {
            val dmClass = DisplayManager::class.java
            val staticMethod = dmClass.getMethod(
                "createVirtualDisplay",
                String::class.java,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Surface::class.java,
            )
            val vd = staticMethod.invoke(null, name, width, height, 0, surface) as? VirtualDisplay
            if (vd != null) {
                Log.i(TAG, "Main mirror created via DisplayManager.createVirtualDisplay(5-arg), id=${vd.display?.displayId}")
                return vd
            }
        } catch (t: Throwable) {
            Log.w(TAG, "5-arg DisplayManager.createVirtualDisplay failed: ${t.cause?.message ?: t.message}")
        }

        // Path 2: DisplayManagerGlobal + VirtualDisplayConfig pure auto-mirror fallback (Android 14..17)
        if (Build.VERSION.SDK_INT < 30) return null
        return try {
            val mirrorDpi = resolveMainScreenMirrorDpi(getDisplayLogicalMetrics(0)?.third)
            val builder = VirtualDisplayConfig.Builder(name, width, height, mirrorDpi)
                .setSurface(surface)
                .setFlags(buildMainScreenMirrorFallbackFlags())
            runCatching {
                builder.javaClass.getMethod("setDisplayIdToMirror", Int::class.javaPrimitiveType)
                    .invoke(builder, 0)
            }
            createVirtualDisplayWithPreparedConfig(builder.build())
        } catch (t: Throwable) {
            Log.w(TAG, "Path 2 main mirror fallback failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    internal fun buildMainScreenMirrorFallbackFlags(): Int = VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR

    internal fun resolveMainScreenMirrorDpi(mainDpi: Int?): Int = (mainDpi ?: 320).coerceIn(160, 640)

    /**
     * Creates an independent privileged VirtualDisplay (for app cast slots) that can host
     * separate Android apps with independent touch injection, without rendering a redundant
     * top status bar / system decoration bar (only the main screen window shows the status bar).
     */
    fun createIndependentVirtualDisplay(
        name: String,
        width: Int,
        height: Int,
        dpi: Int,
        surface: Surface,
        onDiagnostic: (String) -> Unit,
    ): VirtualDisplay? {
        val vd = createVirtualDisplayWithConfig(
            name = name,
            width = width,
            height = height,
            dpi = dpi,
            surface = surface,
            ownContentOnly = true,
            showSystemDecorations = false,
            onDiagnostic = onDiagnostic,
        )
        if (vd != null) return vd

        // Legacy DisplayManager.createVirtualDisplay(name, w, h, dpi, surface, flags)
        return try {
            val appCtx = getSystemContext()
            val dm = appCtx?.getSystemService(DisplayManager::class.java)
            val flags = buildLegacyIndependentVirtualDisplayFlags()
            dm?.createVirtualDisplay(name, width, height, dpi, surface, flags)
        } catch (t: Throwable) {
            Log.e(TAG, "createIndependentVirtualDisplay failed: ${t.cause?.message ?: t.message}")
            onDiagnostic("legacy display failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    internal fun buildVirtualDisplayFlags(
        ownContentOnly: Boolean,
        showSystemDecorations: Boolean = !ownContentOnly,
    ): Int {
        // Intentionally omit VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT so portrait-locked apps
        // never rotate a landscape fullscreen virtual display 90° sideways on the car browser.
        // Also omit VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL so VirtualDisplay.release()
        // falls back to REMOVE_MODE_MOVE_CONTENT_TO_PRIMARY, sending tasks to the primary display's
        // background instead of finishing/destroying activities.
        // Independent app cast displays (ownContentOnly = true) also omit
        // VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS so Android does not draw a
        // redundant top status bar inside app cast windows (only the main screen mirror keeps it).
        var flags = VIRTUAL_DISPLAY_FLAG_PUBLIC or
            VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH or
            VIRTUAL_DISPLAY_FLAG_TRUSTED or
            VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED
        if (showSystemDecorations) {
            flags = flags or VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS
        }
        if (ownContentOnly) {
            flags = flags or VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY or VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP
        }
        return flags
    }

    internal fun buildLegacyIndependentVirtualDisplayFlags(): Int {
        return VIRTUAL_DISPLAY_FLAG_PUBLIC or
            VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY or
            VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH or
            VIRTUAL_DISPLAY_FLAG_TRUSTED
    }

    private fun createVirtualDisplayWithConfig(
        name: String,
        width: Int,
        height: Int,
        dpi: Int,
        surface: Surface,
        ownContentOnly: Boolean,
        showSystemDecorations: Boolean = !ownContentOnly,
        onDiagnostic: (String) -> Unit = {},
    ): VirtualDisplay? {
        if (Build.VERSION.SDK_INT < 30) return null
        return try {
            val flags = buildVirtualDisplayFlags(
                ownContentOnly = ownContentOnly,
                showSystemDecorations = showSystemDecorations,
            )

            val builder = VirtualDisplayConfig.Builder(name, width, height, dpi)
                .setSurface(surface)
                .setFlags(flags)
            createVirtualDisplayWithPreparedConfig(builder.build(), onDiagnostic)
        } catch (t: Throwable) {
            Log.w(TAG, "createVirtualDisplayWithConfig failed: ${t.cause?.message ?: t.message}")
            onDiagnostic("display configuration failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    private fun createVirtualDisplayWithPreparedConfig(
        config: VirtualDisplayConfig, onDiagnostic: (String) -> Unit = {},
    ): VirtualDisplay? {
        if (Build.VERSION.SDK_INT < 30) return null
        return try {
            val dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal")
            val dmg = dmgClass.getMethod("getInstance").invoke(null)
            val ctx = getSystemContext()

            // Try 5-arg createVirtualDisplay(Context, MediaProjection, VirtualDisplayConfig, Callback, Executor)
            for (m in dmgClass.methods) {
                if (m.name != "createVirtualDisplay") continue
                val p = m.parameterTypes
                if (p.size == 5 && p[2].name.endsWith("VirtualDisplayConfig")) {
                    val vd = m.invoke(dmg, ctx, null, config, null, null) as? VirtualDisplay
                    if (vd != null) {
                        Log.i(TAG, "VirtualDisplay created via DisplayManagerGlobal (${p.size}-arg), id=${vd.display?.displayId}")
                        return vd
                    }
                } else if (p.size == 6 && p[2].name.endsWith("VirtualDisplayConfig")) {
                    val vd = m.invoke(dmg, ctx, null, config, null, null, null) as? VirtualDisplay
                    if (vd != null) {
                        Log.i(TAG, "VirtualDisplay created via DisplayManagerGlobal (${p.size}-arg), id=${vd.display?.displayId}")
                        return vd
                    }
                }
            }
            null
        } catch (t: Throwable) {
            Log.w(TAG, "createVirtualDisplayWithPreparedConfig failed: ${t.cause?.message ?: t.message}")
            onDiagnostic("system display failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    /**
     * Legacy Android 8..13 SurfaceControl mirror fallback.
     */
    fun createLegacyMainScreenMirror(
        name: String,
        width: Int,
        height: Int,
        layerStack: Int,
        surface: Surface,
    ): IBinder? {
        return try {
            val scClass = Class.forName("android.view.SurfaceControl")
            val createDisplay = scClass.getMethod(
                "createDisplay",
                String::class.java,
                Boolean::class.javaPrimitiveType,
            )
            val displayToken = createDisplay.invoke(null, name, false) as IBinder
            val openTx = scClass.getMethod("openTransaction")
            val closeTx = scClass.getMethod("closeTransaction")
            val setSurface = scClass.getMethod("setDisplaySurface", IBinder::class.java, Surface::class.java)
            val setProjection = scClass.getMethod(
                "setDisplayProjection",
                IBinder::class.java,
                Int::class.javaPrimitiveType,
                android.graphics.Rect::class.java,
                android.graphics.Rect::class.java,
            )
            val setLayerStack = scClass.getMethod(
                "setDisplayLayerStack",
                IBinder::class.java,
                Int::class.javaPrimitiveType,
            )
            val rect = android.graphics.Rect(0, 0, width, height)
            openTx.invoke(null)
            try {
                setSurface.invoke(null, displayToken, surface)
                setProjection.invoke(null, displayToken, 0, rect, rect)
                setLayerStack.invoke(null, displayToken, layerStack)
            } finally {
                closeTx.invoke(null)
            }
            displayToken
        } catch (t: Throwable) {
            Log.w(TAG, "createLegacyMainScreenMirror unavailable: ${t.message}")
            null
        }
    }

    fun destroyMirrorDisplay(token: IBinder?) {
        if (token == null) return
        try {
            val scClass = Class.forName("android.view.SurfaceControl")
            scClass.getMethod("destroyDisplay", IBinder::class.java).invoke(null, token)
        } catch (_: Throwable) {
        }
    }

    /**
     * Turns physical screen(s) off/on without locking the device or stopping encoders.
     * On Android 14+ (API 34+), `DisplayControl` lives in `SYSTEMSERVERCLASSPATH` (`/system/framework/services.jar`)
     * and binds native JNI via `/system/lib64/libandroid_servers.so`.
     */
    fun setPhysicalScreenPower(screenOn: Boolean): Boolean {
        return try {
            val scClass = Class.forName("android.view.SurfaceControl")
            val tokens = getPhysicalDisplayTokens(scClass)
            if (tokens.isEmpty()) {
                runCatching { Log.w(TAG, "setPhysicalScreenPower($screenOn): no physical display tokens found") }
                return false
            }
            val setPower = scClass.getMethod(
                "setDisplayPowerMode",
                IBinder::class.java,
                Int::class.javaPrimitiveType,
            )
            val mode = if (screenOn) POWER_MODE_NORMAL else POWER_MODE_OFF
            var succeededCount = 0
            var hadError = false
            for (token in tokens) {
                try {
                    setPower.invoke(null, token, mode)
                    succeededCount++
                } catch (t: Throwable) {
                    hadError = true
                    runCatching {
                        Log.w(
                            TAG,
                            "setDisplayPowerMode(mode=$mode) failed for token: ${t.cause?.message ?: t.message}",
                        )
                    }
                }
            }
            val ok = succeededCount > 0 && !hadError
            runCatching {
                Log.i(TAG, "setPhysicalScreenPower(screenOn=$screenOn, tokens=${tokens.size}) -> ok=$ok")
            }
            ok
        } catch (t: Throwable) {
            runCatching { Log.w(TAG, "setPhysicalScreenPower failed: ${t.cause?.message ?: t.message}") }
            false
        }
    }

    @Synchronized
    private fun loadDisplayControlClass(): Class<*>? {
        if (displayControlAttempted) return displayControlClass
        displayControlAttempted = true
        if (Build.VERSION.SDK_INT < 34) return null
        return try {
            val sysServerClasspath = System.getenv("SYSTEMSERVERCLASSPATH")
                ?.takeIf { it.isNotBlank() }
                ?: "/system/framework/services.jar"
            val sysLoader = ClassLoader.getSystemClassLoader()
            val classLoader: ClassLoader = runCatching {
                val clf = Class.forName("com.android.internal.os.ClassLoaderFactory")
                val createMethod = clf.getMethod(
                    "createClassLoader",
                    String::class.java,
                    ClassLoader::class.java,
                    Int::class.javaPrimitiveType,
                    Boolean::class.javaPrimitiveType,
                    String::class.java,
                )
                createMethod.invoke(null, sysServerClasspath, sysLoader, 0, true, null) as ClassLoader
            }.getOrElse {
                dalvik.system.PathClassLoader(sysServerClasspath, sysLoader)
            }
            val dcClass = classLoader.loadClass("com.android.server.display.DisplayControl")
            loadNativeLibraryIntoClass(dcClass, "android_servers")
            displayControlClass = dcClass
            Log.i(TAG, "Loaded DisplayControl + libandroid_servers.so from $sysServerClasspath")
            dcClass
        } catch (t: Throwable) {
            Log.w(TAG, "loadDisplayControlClass failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    @android.annotation.SuppressLint("BlockedPrivateApi", "DiscouragedPrivateApi")
    private fun loadNativeLibraryIntoClass(clazz: Class<*>, libName: String) {
        val runtime = Runtime.getRuntime()
        val rtClass = Runtime::class.java
        runCatching {
            val m = rtClass.getDeclaredMethod("loadLibrary0", Class::class.java, String::class.java)
            m.isAccessible = true
            m.invoke(runtime, clazz, libName)
        }.onSuccess { return }

        runCatching {
            val m = rtClass.getDeclaredMethod(
                "loadLibrary0",
                ClassLoader::class.java,
                Class::class.java,
                String::class.java,
            )
            m.isAccessible = true
            m.invoke(runtime, clazz.classLoader, clazz, libName)
        }.onSuccess { return }

        val m = rtClass.getDeclaredMethod(
            "loadLibrary0",
            ClassLoader::class.java,
            String::class.java,
        )
        m.isAccessible = true
        m.invoke(runtime, clazz.classLoader, libName)
    }

    private fun getPhysicalDisplayTokens(scClass: Class<*>): List<IBinder> {
        val tokens = LinkedHashSet<IBinder>()

        // (A) Android 14+ (API 34+): com.android.server.display.DisplayControl in SYSTEMSERVERCLASSPATH
        if (Build.VERSION.SDK_INT >= 34) {
            runCatching {
                val dcClass = loadDisplayControlClass() ?: return@runCatching
                val ids = dcClass.getMethod("getPhysicalDisplayIds").invoke(null) as? LongArray
                if (ids != null && ids.isNotEmpty()) {
                    val getToken = dcClass.getMethod(
                        "getPhysicalDisplayToken",
                        Long::class.javaPrimitiveType,
                    )
                    for (id in ids) {
                        val token = getToken.invoke(null, id) as? IBinder
                        if (token != null) tokens.add(token)
                    }
                }
            }.onFailure { t ->
                Log.w(TAG, "DisplayControl token lookup failed: ${t.cause?.message ?: t.message}")
            }
            if (tokens.isNotEmpty()) return tokens.toList()
        }

        // (B) Android 10–13: SurfaceControl.getPhysicalDisplayIds / getPhysicalDisplayToken
        runCatching {
            val ids = scClass.getMethod("getPhysicalDisplayIds").invoke(null) as? LongArray
            if (ids != null && ids.isNotEmpty()) {
                val getToken = scClass.getMethod(
                    "getPhysicalDisplayToken",
                    Long::class.javaPrimitiveType,
                )
                for (id in ids) {
                    val token = getToken.invoke(null, id) as? IBinder
                    if (token != null) tokens.add(token)
                }
            }
        }
        if (tokens.isNotEmpty()) return tokens.toList()

        // (C) Legacy fallback: getInternalDisplayToken() / getBuiltInDisplay(0)
        runCatching {
            val token = scClass.getMethod("getInternalDisplayToken").invoke(null) as? IBinder
            if (token != null) tokens.add(token)
        }
        if (tokens.isNotEmpty()) return tokens.toList()

        runCatching {
            val token = scClass.getMethod("getBuiltInDisplay", Int::class.javaPrimitiveType)
                .invoke(null, 0) as? IBinder
            if (token != null) tokens.add(token)
        }
        return tokens.toList()
    }

    fun injectMotionEvent(
        displayId: Int,
        action: Int,
        x: Float,
        y: Float,
        downTime: Long,
        eventTime: Long = SystemClock.uptimeMillis(),
    ): Boolean {
        val ev = MotionEvent.obtain(
            downTime,
            eventTime,
            action,
            x,
            y,
            if (action == MotionEvent.ACTION_UP) 0f else 1f,
            1f,
            0,
            1f,
            1f,
            0,
            0,
        )
        ev.source = InputDevice.SOURCE_TOUCHSCREEN
        return try {
            setDisplayId(ev, displayId) && injectEvent(ev)
        } finally {
            ev.recycle()
        }
    }

    fun injectKeyCode(displayId: Int, keyCode: Int, metaState: Int = 0): Boolean {
        val now = SystemClock.uptimeMillis()
        val down = KeyEvent(
            now,
            now,
            KeyEvent.ACTION_DOWN,
            keyCode,
            0,
            metaState,
            KeyCharacterMap.VIRTUAL_KEYBOARD,
            0,
            0,
            InputDevice.SOURCE_KEYBOARD,
        )
        val up = KeyEvent(
            now,
            now,
            KeyEvent.ACTION_UP,
            keyCode,
            0,
            metaState,
            KeyCharacterMap.VIRTUAL_KEYBOARD,
            0,
            0,
            InputDevice.SOURCE_KEYBOARD,
        )
        if (!setDisplayId(down, displayId) || !setDisplayId(up, displayId)) return false
        return injectEvent(down) && injectEvent(up)
    }

    fun launchAppOnDisplay(
        packageName: String,
        displayId: Int,
        logicalWidth: Int = 0,
        logicalHeight: Int = 0,
        logicalDpi: Int = 0,
        carUi: Boolean = false,
        active: () -> Boolean = { true },
        onCarFallback: () -> Unit = {},
        onLogicalMetricsFailed: (() -> Unit)? = null,
        onDiagnostic: (String) -> Unit = {},
    ) {
        Thread({
            try {
                // Allow WindowManagerService to finish attaching DisplayContent before configuring/moving tasks
                Thread.sleep(140)
                val initial = getDisplayLogicalMetrics(displayId)
                if (logicalDpi > 0 && initial != null && initial.third != logicalDpi) {
                    Log.w(
                        TAG,
                        "Detected stale persisted forced density on d=$displayId (${initial.third}dpi != ${logicalDpi}dpi); clearing once",
                    )
                    clearStaleForcedDisplayDensity(displayId)
                    Thread.sleep(40)
                }
                if (logicalWidth > 0 && logicalHeight > 0) {
                    var confirmed = false
                    var anyApplied = false
                    for (attempt in 1..3) {
                        val applied = setVirtualDisplayLogicalMetrics(
                            displayId = displayId,
                            width = logicalWidth,
                            height = logicalHeight,
                            applyPolicy = true,
                        )
                        anyApplied = anyApplied || applied
                        Thread.sleep(60)
                        val actual = getDisplayLogicalMetrics(displayId)
                        if (actual != null &&
                            actual.first == logicalWidth &&
                            actual.second == logicalHeight &&
                            (logicalDpi <= 0 || actual.third == logicalDpi)
                        ) {
                            confirmed = true
                            break
                        }
                        if (attempt < 3) {
                            Thread.sleep(80)
                        }
                    }
                    if (!confirmed && !anyApplied) {
                        Log.w(TAG, "Logical metrics override failed for d=$displayId; falling back to compact DPI")
                        onLogicalMetricsFailed?.invoke()
                    }
                }
                // Pin the virtual display to fullscreen (Android 10+) so phones with forced desktop
                // mode or OEM freeform secondary-display defaults keep casted apps edge-to-edge,
                // except apps in MULTI_WINDOW_MODE_PACKAGES which use generic multi-window (mode 6)
                // on Android 11+ to suppress stale Display-0 status-bar header offsets.
                val targetWindowingMode = resolveTargetWindowingMode(packageName, Build.VERSION.SDK_INT)
                if (displayId > 0 && targetWindowingMode != null && Build.VERSION.SDK_INT >= 29) {
                    if (!setDisplayWindowingMode(displayId, targetWindowingMode) &&
                        targetWindowingMode != WINDOWING_MODE_FULLSCREEN
                    ) {
                        setDisplayWindowingMode(displayId, WINDOWING_MODE_FULLSCREEN)
                    }
                }
                if (!active()) return@Thread
                if (carUi) {
                    val launched = runCatching { launchCarUi(packageName, displayId, active) }.getOrDefault(false)
                    if (launched || !active()) return@Thread
                    onDiagnostic("car UI unavailable, launching native")
                    onCarFallback()
                }
                val movedViaBinder = if (!carUi && displayId > 0 && Build.VERSION.SDK_INT >= 29) {
                    moveExistingTaskToDisplay(packageName, displayId)
                } else {
                    false
                }
                val moveCmd = arrayOf(
                    "sh",
                    "-c",
                    buildLaunchAppShellCommand(
                        packageName = packageName,
                        displayId = displayId,
                        windowingMode = targetWindowingMode,
                        skipLegacyStackMove = carUi || movedViaBinder,
                    ),
                )
                val proc = Runtime.getRuntime().exec(moveCmd)
                val out = proc.inputStream.bufferedReader().readText().trim()
                val err = proc.errorStream.bufferedReader().readText().trim()
                val exitCode = proc.waitFor()
                onDiagnostic("launch command exit=$exitCode moved=$movedViaBinder error=${err.contains("Error:")}")
                Log.i(TAG, "launchAppOnDisplay($packageName -> display $displayId): out=$out err=$err")
            } catch (t: Throwable) {
                onDiagnostic("launch failed: ${t.javaClass.simpleName}")
                Log.e(TAG, "launchAppOnDisplay failed: ${t.message}")
            }
        }, "launch-$packageName").start()
    }

    internal fun buildGetTasksArgs(
        paramTypes: Array<Class<*>>,
        maxNum: Int = 50,
    ): Array<Any?>? {
        if (paramTypes.isEmpty()) return null
        if (paramTypes[0] != Int::class.javaPrimitiveType && paramTypes[0] != Int::class.javaObjectType) {
            return null
        }
        val args = arrayOfNulls<Any?>(paramTypes.size)
        args[0] = maxNum
        for (i in 1 until paramTypes.size) {
            args[i] = when (paramTypes[i]) {
                Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> false
                Int::class.javaPrimitiveType, Int::class.javaObjectType -> -1 // Display.INVALID_DISPLAY
                else -> return null
            }
        }
        return args
    }

    // Return only flags for the cast target. Never retain unrelated task names or intents.
    private fun launchCarUi(pkg: String, display: Int, active: () -> Boolean): Boolean {
        val entry = CarUi.entry(pkg) ?: return false
        val args = CarUi.launchArgs(pkg, display) ?: return false
        val proc = ProcessBuilder(args).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().use { it.readText() }
        if (proc.waitFor() != 0 || output.contains("Error:") || output.contains("Exception occurred")) return false

        // A successful am start can still redirect to the ordinary launcher or finish immediately.
        var stable = 0
        repeat(75) { attempt ->
            if (!active()) return false
            Thread.sleep(400)
            val top = runningTasks().firstOrNull {
                it.javaClass.getField("displayId").getInt(it) == display
            }?.topActivity
            stable = if (top?.packageName == pkg && top.className == entry.screen) stable + 1 else 0
            if (stable >= 3) return true
            // Baidu may keep its welcome activity on screen during a slow cold start.
            val waitingForMap = entry.launcher != entry.screen &&
                top?.packageName == pkg && top.className == entry.launcher
            if (attempt >= 23 && stable == 0 && !waitingForMap) return false
        }
        return false
    }

    private fun runningTasks(): List<android.app.ActivityManager.RunningTaskInfo> {
        val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java)
            .invoke(null, "activity_task") as IBinder
        val atm = Class.forName("android.app.IActivityTaskManager\$Stub")
            .getMethod("asInterface", IBinder::class.java).invoke(null, binder) ?: return emptyList()
        return atm.javaClass.methods.filter { it.name == "getTasks" }.firstNotNullOfOrNull { method ->
            val args = buildGetTasksArgs(method.parameterTypes) ?: return@firstNotNullOfOrNull null
            runCatching { method.invoke(atm, *args) as? List<*> }.getOrNull()
        }?.filterIsInstance<android.app.ActivityManager.RunningTaskInfo>().orEmpty()
    }

    internal fun castTaskStates(targets: List<VirtualDisplaySession>): Map<VirtualDisplaySession, String> {
        val tasks = runningTasks()
        return targets.associateWith { target ->
            val item = tasks.firstOrNull {
                (it.topActivity?.packageName == target.packageName || it.baseActivity?.packageName == target.packageName) &&
                    it.javaClass.getField("displayId").getInt(it) == target.displayId
            } ?: return@associateWith "not observed"
            fun flag(name: String) = runCatching { item.javaClass.getField(name).getBoolean(item).toString() }.getOrDefault("?")
            "running=${flag("isRunning")} visible=${flag("isVisible")} focused=${flag("isFocused")}"
        }
    }

    private fun moveExistingTaskToDisplay(packageName: String, displayId: Int): Boolean {
        if (displayId <= 0 || packageName.isBlank()) return false
        return try {
            val smClass = Class.forName("android.os.ServiceManager")
            val binder = smClass.getMethod("getService", String::class.java)
                .invoke(null, "activity_task") as? IBinder ?: return false
            val stubClass = Class.forName("android.app.IActivityTaskManager\$Stub")
            val atm = stubClass.getMethod("asInterface", IBinder::class.java)
                .invoke(null, binder) ?: return false

            val getTasksCandidates = atm.javaClass.methods
                .filter { it.name == "getTasks" }
                .sortedByDescending { it.parameterTypes.size }
            val tasks = getTasksCandidates.firstNotNullOfOrNull { method ->
                val args = buildGetTasksArgs(method.parameterTypes) ?: return@firstNotNullOfOrNull null
                method.invoke(atm, *args) as? List<*>
            } ?: return false

            val moveMethod = atm.javaClass.methods.firstOrNull { m ->
                (m.name == "moveRootTaskToDisplay" || m.name == "moveStackToDisplay") &&
                    m.parameterTypes.size == 2 &&
                    m.parameterTypes[0] == Int::class.javaPrimitiveType &&
                    m.parameterTypes[1] == Int::class.javaPrimitiveType
            } ?: return false

            for (item in tasks) {
                val taskInfo = item as? android.app.ActivityManager.RunningTaskInfo ?: continue
                val matches = taskInfo.baseActivity?.packageName == packageName ||
                    taskInfo.topActivity?.packageName == packageName ||
                    (Build.VERSION.SDK_INT >= 29 && taskInfo.baseIntent?.component?.packageName == packageName)
                if (!matches) continue

                @Suppress("DEPRECATION")
                val taskId = if (Build.VERSION.SDK_INT >= 29) taskInfo.taskId else taskInfo.id
                if (taskId <= 0) continue

                val currentDisplayId = runCatching {
                    taskInfo.javaClass.getField("displayId").getInt(taskInfo)
                }.getOrNull()
                if (currentDisplayId == displayId) return true

                moveMethod.invoke(atm, taskId, displayId)
                Log.i(TAG, "Moved existing task $taskId ($packageName) -> display $displayId via ${moveMethod.name}")
                return true
            }
            false
        } catch (t: Throwable) {
            Log.w(TAG, "moveExistingTaskToDisplay($packageName -> d=$displayId) failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    internal fun resolveTargetWindowingMode(
        packageName: String,
        sdkInt: Int = Build.VERSION.SDK_INT,
    ): Int? {
        if (sdkInt < 28) return null
        if (packageName in MULTI_WINDOW_MODE_PACKAGES && sdkInt >= 30) {
            return WINDOWING_MODE_MULTI_WINDOW
        }
        return WINDOWING_MODE_FULLSCREEN
    }

    /**
     * Builds the shell snippet that moves an already-running task onto [displayId] and starts the
     * app's launcher activity there.
     *
     * `--windowingMode` is only accepted by `am` on Android 9+ (API 28+). Standard apps use `1`
     * (`WINDOWING_MODE_FULLSCREEN`) so phones defaulting secondary displays to freeform desktop
     * mode keep casted apps edge-to-edge; [MULTI_WINDOW_MODE_PACKAGES] use `6`
     * (`WINDOWING_MODE_MULTI_WINDOW`, Android 11+) so `isInMultiWindowMode()` is true without
     * freeform window captions or bounds shrinkage.
     */
    internal fun buildLaunchAppShellCommand(
        packageName: String,
        displayId: Int,
        windowingMode: Int?,
        skipLegacyStackMove: Boolean = false,
    ): String {
        val windowingModeArg = if (windowingMode != null) "--windowingMode $windowingMode " else ""
        val legacyMovePrefix = if (skipLegacyStackMove) {
            ""
        } else {
            "TASK_ID=\$(am stack list | grep ' $packageName/' | head -n 1 | sed -n 's/.*taskId=\\([0-9]*\\):.*/\\1/p'); " +
                "if [ -n \"\$TASK_ID\" ]; then am display move-stack \"\$TASK_ID\" $displayId; fi; "
        }
        return legacyMovePrefix +
            "COMP=\$(cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER $packageName | tail -n 1); " +
            "if [ -n \"\$COMP\" ] && [ \"\$COMP\" != \"No activity found\" ]; then " +
            "am start --display $displayId ${windowingModeArg}-f $FLAG_ACTIVITY_NEW_TASK -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n \"\$COMP\"; fi"
    }

    /**
     * Injects arbitrary Unicode/Chinese/ASCII text into the focused input field on `displayId`
     * (both main display 0 and virtual displays > 0).
     *
     * Primary path: sets system clipboard in-process via `IClipboard.setPrimaryClip` under shell
     * identity (`com.android.shell`, bypassing Android 10-15 background clipboard restrictions),
     * then injects `KeyEvent.KEYCODE_PASTE` explicitly targeted to `displayId`.
     * Fallback: if clipboard service is unavailable and the text is pure printable ASCII/newline,
     * injects KeyEvents directly via `KeyCharacterMap.VIRTUAL_KEYBOARD` targeted to `displayId`.
     */
    fun injectText(displayId: Int, text: String): Boolean {
        if (text.isEmpty()) return false
        val clipOk = setClipboardText(text)
        if (clipOk) {
            try {
                Thread.sleep(35)
            } catch (_: InterruptedException) {
            }
            val pasted = injectKeyCode(displayId, KeyEvent.KEYCODE_PASTE)
            Log.i(TAG, "injectText(d=$displayId, len=${text.length}) clipboard+paste=$pasted")
            return pasted
        }
        if (isPureAsciiInjectable(text)) {
            val typed = injectAsciiViaKeyMap(displayId, text)
            Log.i(TAG, "injectText(d=$displayId, len=${text.length}) KeyCharacterMap fallback=$typed")
            return typed
        }
        Log.e(TAG, "injectText(d=$displayId, len=${text.length}) failed: clipboard unavailable for non-ASCII text")
        return false
    }

    /**
     * Writes plain text to the Android system clipboard in-process via `IClipboard` Binder
     * reflection (supporting Android 8 through Android 17 + OEM signatures), with
     * `ClipboardManager` via shell context as secondary fallback.
     */
    fun setClipboardText(text: String): Boolean {
        val clip = ClipData.newPlainText(null, text)
        if (setClipboardViaBinder(clip)) return true
        return try {
            val cm = getShellContext()?.getSystemService(ClipboardManager::class.java)
            if (cm != null) {
                cm.setPrimaryClip(clip)
                true
            } else {
                false
            }
        } catch (t: Throwable) {
            Log.w(TAG, "ClipboardManager fallback failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    private fun setClipboardViaBinder(clip: ClipData): Boolean {
        return try {
            val smClass = Class.forName("android.os.ServiceManager")
            val binder = smClass.getMethod("getService", String::class.java)
                .invoke(null, "clipboard") as? IBinder ?: return false
            val stubClass = Class.forName("android.content.IClipboard\$Stub")
            val clipboard = stubClass.getMethod("asInterface", IBinder::class.java)
                .invoke(null, binder) ?: return false

            val candidates = clipboard.javaClass.methods
                .filter { it.name == "setPrimaryClip" }
                .sortedByDescending { it.parameterTypes.size }
            for (method in candidates) {
                val args = buildSetPrimaryClipArgs(method.parameterTypes, clip) ?: continue
                try {
                    method.invoke(clipboard, *args)
                    return true
                } catch (t: Throwable) {
                    Log.w(
                        TAG,
                        "IClipboard.setPrimaryClip(${method.parameterTypes.size}-arg) failed: ${t.cause?.message ?: t.message}",
                    )
                }
            }

            val asPkgCandidates = clipboard.javaClass.methods
                .filter { it.name == "setPrimaryClipAsPackage" }
                .sortedByDescending { it.parameterTypes.size }
            for (method in asPkgCandidates) {
                val args = buildSetPrimaryClipAsPackageArgs(method.parameterTypes, clip) ?: continue
                try {
                    method.invoke(clipboard, *args)
                    return true
                } catch (t: Throwable) {
                    Log.w(
                        TAG,
                        "IClipboard.setPrimaryClipAsPackage(${method.parameterTypes.size}-arg) failed: ${t.cause?.message ?: t.message}",
                    )
                }
            }
            false
        } catch (t: Throwable) {
            Log.w(TAG, "setClipboardViaBinder failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    internal fun buildSetPrimaryClipArgs(
        paramTypes: Array<Class<*>>,
        clip: Any,
        packageName: String = "com.android.shell",
    ): Array<Any?>? {
        if (paramTypes.size < 2) return null
        if (paramTypes[0].name != "android.content.ClipData" && !paramTypes[0].isInstance(clip)) return null
        if (paramTypes[1] != String::class.java) return null
        val args = arrayOfNulls<Any?>(paramTypes.size)
        args[0] = clip
        args[1] = packageName
        for (i in 2 until paramTypes.size) {
            args[i] = when (paramTypes[i]) {
                String::class.java -> null // attributionTag
                Int::class.javaPrimitiveType, Int::class.javaObjectType -> 0 // userId / deviceId (DEVICE_ID_DEFAULT)
                Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> false
                else -> return null
            }
        }
        return args
    }

    internal fun buildSetPrimaryClipAsPackageArgs(
        paramTypes: Array<Class<*>>,
        clip: Any,
        packageName: String = "com.android.shell",
    ): Array<Any?>? {
        if (paramTypes.size < 3) return null
        if (paramTypes[0].name != "android.content.ClipData" && !paramTypes[0].isInstance(clip)) return null
        if (paramTypes[1] != String::class.java) return null
        val lastStringIdx = paramTypes.indexOfLast { it == String::class.java }
        val args = arrayOfNulls<Any?>(paramTypes.size)
        args[0] = clip
        args[1] = packageName
        for (i in 2 until paramTypes.size) {
            args[i] = when (paramTypes[i]) {
                String::class.java -> if (i == lastStringIdx) packageName else null
                Int::class.javaPrimitiveType, Int::class.javaObjectType -> 0
                Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> false
                else -> return null
            }
        }
        return args
    }

    internal fun isPureAsciiInjectable(text: String): Boolean {
        if (text.isEmpty()) return false
        return text.all { ch -> ch == '\n' || ch.code in 0x20..0x7E }
    }

    private fun injectAsciiViaKeyMap(displayId: Int, text: String): Boolean {
        return try {
            val kcm = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
            val events = kcm.getEvents(text.toCharArray()) ?: return false
            var allOk = true
            for (ev in events) {
                ev.source = InputDevice.SOURCE_KEYBOARD
                if (!setDisplayId(ev, displayId) || !injectEvent(ev)) {
                    allOk = false
                }
            }
            allOk
        } catch (t: Throwable) {
            Log.e(TAG, "injectAsciiViaKeyMap failed: ${t.message}")
            false
        }
    }

    internal fun shouldApplyDisplayId(displayId: Int): Boolean = displayId >= 0

    private fun setDisplayId(event: InputEvent, displayId: Int): Boolean {
        if (!shouldApplyDisplayId(displayId)) return false
        return try {
            if (setDisplayIdMethod == null) {
                setDisplayIdMethod = InputEvent::class.java.getMethod(
                    "setDisplayId",
                    Int::class.javaPrimitiveType,
                )
            }
            val setter = setDisplayIdMethod ?: return false
            setter.invoke(event, displayId)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun injectEvent(event: InputEvent): Boolean {
        return try {
            if (inputManagerInstance == null) {
                val cls = try {
                    Class.forName("android.hardware.input.InputManagerGlobal")
                } catch (_: ClassNotFoundException) {
                    Class.forName("android.hardware.input.InputManager")
                }
                inputManagerInstance = cls.getMethod("getInstance").invoke(null)
                injectInputMethod = cls.getMethod(
                    "injectInputEvent",
                    InputEvent::class.java,
                    Int::class.javaPrimitiveType,
                )
            }
            (injectInputMethod?.invoke(inputManagerInstance, event, 0) as? Boolean) ?: false
        } catch (t: Throwable) {
            Log.e(TAG, "injectInputEvent failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    @android.annotation.SuppressLint("PrivateApi", "BlockedPrivateApi", "DiscouragedPrivateApi")
    private fun getDeviceIdleController(): Any? = runCatching {
        val smClass = Class.forName("android.os.ServiceManager")
        val binder = smClass.getMethod("getService", String::class.java)
            .invoke(null, "deviceidle") as? IBinder ?: return@runCatching null
        val stubClass = Class.forName("android.os.IDeviceIdleController\$Stub")
        stubClass.getMethod("asInterface", IBinder::class.java)
            .invoke(null, binder)
    }.getOrNull()

    /**
     * Queries whether [packageName] is currently on the system Doze power-save whitelist.
     * Returns null when the Binder query is unavailable.
     */
    fun isPowerSaveWhitelisted(packageName: String): Boolean? {
        return runCatching {
            val controller = getDeviceIdleController() ?: return@runCatching null
            controller.javaClass.getMethod("isPowerSaveWhitelistApp", String::class.java)
                .invoke(controller, packageName) as? Boolean
        }.getOrNull()
    }

    /**
     * Adds [packageName] to the system Doze power-save whitelist using UID-2000 shell privileges
     * via `IDeviceIdleController.addPowerSaveWhitelistApp`, falling back to `dumpsys deviceidle`.
     */
    fun addPowerSaveWhitelistApp(packageName: String): Boolean {
        val binderOk = runCatching {
            val controller = getDeviceIdleController() ?: return@runCatching false
            controller.javaClass.getMethod("addPowerSaveWhitelistApp", String::class.java)
                .invoke(controller, packageName)
            Log.i(TAG, "Whitelisted $packageName in Doze via IDeviceIdleController")
            true
        }.getOrElse { t ->
            Log.w(TAG, "IDeviceIdleController whitelist failed: ${t.cause?.message ?: t.message}")
            false
        }
        if (binderOk) return true
        return runCatching {
            val proc = Runtime.getRuntime().exec(
                arrayOf("dumpsys", "deviceidle", "whitelist", "+$packageName"),
            )
            val code = proc.waitFor()
            Log.i(TAG, "Whitelisted $packageName via dumpsys deviceidle (exit=$code)")
            code == 0
        }.getOrElse { t ->
            Log.w(TAG, "dumpsys deviceidle whitelist failed: ${t.message}")
            false
        }
    }

    /**
     * Removes [packageName] from the system Doze power-save whitelist using UID-2000 shell privileges
     * via `IDeviceIdleController.removePowerSaveWhitelistApp`, falling back to `dumpsys deviceidle`.
     */
    fun removePowerSaveWhitelistApp(packageName: String): Boolean {
        val binderOk = runCatching {
            val controller = getDeviceIdleController() ?: return@runCatching false
            controller.javaClass.getMethod("removePowerSaveWhitelistApp", String::class.java)
                .invoke(controller, packageName)
            Log.i(TAG, "Removed $packageName from Doze whitelist via IDeviceIdleController")
            true
        }.getOrElse { t ->
            Log.w(TAG, "IDeviceIdleController remove whitelist failed: ${t.cause?.message ?: t.message}")
            false
        }
        if (binderOk) return true
        return runCatching {
            val proc = Runtime.getRuntime().exec(
                arrayOf("dumpsys", "deviceidle", "whitelist", "-$packageName"),
            )
            val code = proc.waitFor()
            Log.i(TAG, "Removed $packageName from Doze whitelist via dumpsys deviceidle (exit=$code)")
            code == 0
        }.getOrElse { t ->
            Log.w(TAG, "dumpsys deviceidle remove whitelist failed: ${t.message}")
            false
        }
    }

    /**
     * Grants [packageName] a temporary Doze/background power-save whitelist lease ([durationMs])
     * so OEM background controllers keep the active cast app unfrozen even during muted/static scenes.
     */
    @android.annotation.SuppressLint("PrivateApi", "BlockedPrivateApi", "DiscouragedPrivateApi")
    fun addPowerSaveTempWhitelistApp(packageName: String, durationMs: Long = 300_000L): Boolean {
        val binderOk = runCatching {
            val controller = getDeviceIdleController() ?: return@runCatching false
            val methods = controller.javaClass.methods.filter { it.name == "addPowerSaveTempWhitelistApp" }
            for (m in methods) {
                val p = m.parameterTypes
                val args: Array<Any?>? = when {
                    p.size == 5 &&
                        p[0] == String::class.java &&
                        p[1] == Long::class.javaPrimitiveType &&
                        p[2] == Int::class.javaPrimitiveType &&
                        p[3] == Int::class.javaPrimitiveType &&
                        p[4] == String::class.java ->
                        arrayOf(packageName, durationMs, 0, 0, "castman")
                    p.size == 4 &&
                        p[0] == String::class.java &&
                        p[1] == Long::class.javaPrimitiveType &&
                        p[2] == Int::class.javaPrimitiveType &&
                        p[3] == String::class.java ->
                        arrayOf(packageName, durationMs, 0, "castman")
                    else -> null
                }
                if (args != null) {
                    m.invoke(controller, *args)
                    return@runCatching true
                }
            }
            false
        }.getOrElse { t ->
            Log.w(TAG, "IDeviceIdleController tempwhitelist failed: ${t.cause?.message ?: t.message}")
            false
        }
        if (binderOk) return true
        return runCatching {
            val proc = Runtime.getRuntime().exec(
                arrayOf("cmd", "deviceidle", "tempwhitelist", "-u", "0", "-d", durationMs.toString(), packageName),
            )
            proc.waitFor() == 0
        }.getOrDefault(false)
    }

    internal fun buildSetStandbyBucketArgs(
        paramTypes: Array<Class<*>>,
        packageName: String,
        bucket: Int,
        userId: Int = 0,
    ): Array<Any?>? {
        return when {
            paramTypes.size == 3 &&
                paramTypes[0] == String::class.java &&
                paramTypes[1] == Int::class.javaPrimitiveType &&
                paramTypes[2] == Int::class.javaPrimitiveType ->
                arrayOf(packageName, bucket, userId)
            paramTypes.size == 2 &&
                paramTypes[0] == String::class.java &&
                paramTypes[1] == Int::class.javaPrimitiveType ->
                arrayOf(packageName, bucket)
            else -> null
        }
    }

    /**
     * Promotes [packageName] to `STANDBY_BUCKET_ACTIVE` (10) so OEM thermal/freezer daemons
     * do not classify an active virtual-display app as `RARE` (40).
     */
    @android.annotation.SuppressLint("PrivateApi", "BlockedPrivateApi", "DiscouragedPrivateApi")
    fun setAppStandbyBucketActive(packageName: String): Boolean {
        val binderOk = runCatching {
            val smClass = Class.forName("android.os.ServiceManager")
            val binder = smClass.getMethod("getService", String::class.java)
                .invoke(null, "usagestats") as? IBinder ?: return@runCatching false
            val stubClass = Class.forName("android.app.usage.IUsageStatsManager\$Stub")
            val mgr = stubClass.getMethod("asInterface", IBinder::class.java)
                .invoke(null, binder) ?: return@runCatching false
            val methods = mgr.javaClass.methods.filter { it.name == "setAppStandbyBucket" }
            for (m in methods) {
                val args = buildSetStandbyBucketArgs(
                    paramTypes = m.parameterTypes,
                    packageName = packageName,
                    bucket = 10,
                    userId = 0,
                )
                if (args != null) {
                    m.invoke(mgr, *args)
                    return@runCatching true
                }
            }
            false
        }.getOrElse { t ->
            Log.w(TAG, "IUsageStatsManager.setAppStandbyBucket failed: ${t.cause?.message ?: t.message}")
            false
        }
        if (binderOk) return true
        return runCatching {
            val proc = Runtime.getRuntime().exec(
                arrayOf("am", "set-standby-bucket", packageName, "active"),
            )
            proc.waitFor() == 0
        }.getOrDefault(false)
    }

    /**
     * Acquires a session-scoped `PARTIAL_WAKE_LOCK` inside DisplayHostDaemon (UID 2000)
     * so physical screen-off never throttles MediaCodec encoding.
     */
    fun acquireShellPartialWakeLock(
        tag: String = "castman:daemon_wakelock",
        timeoutMs: Long = 12 * 60 * 60 * 1000L,
    ): android.os.PowerManager.WakeLock? {
        return runCatching {
            val pm = getShellContext()?.getSystemService(android.os.PowerManager::class.java)
                ?: return@runCatching null
            val wl = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, tag)
            wl.setReferenceCounted(false)
            wl.acquire(timeoutMs)
            Log.i(TAG, "Acquired UID-2000 PARTIAL_WAKE_LOCK ($tag)")
            wl
        }.getOrElse { t ->
            Log.w(TAG, "acquireShellPartialWakeLock failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    fun isInteractive(): Boolean {
        return runCatching {
            val pm = getShellContext()?.getSystemService(android.os.PowerManager::class.java)
            pm?.isInteractive == true
        }.getOrDefault(false)
    }

    /**
     * Acquires a UID-2000 `SCREEN_DIM_WAKE_LOCK` (`stay-awake` without panel backlight once
     * `setPhysicalScreenPower(false)` is applied) so Display 0 remains logically `mScreenOn = true`
     * and Android/Xiaomi Greeze does not treat virtual-display apps as screen-off background.
     */
    @Suppress("DEPRECATION")
    fun acquireShellScreenDimWakeLock(
        tag: String = "castman:screen_off_stay_awake",
        wakeIfAsleep: Boolean = true,
        timeoutMs: Long = 12 * 60 * 60 * 1000L,
    ): android.os.PowerManager.WakeLock? {
        return runCatching {
            val pm = getShellContext()?.getSystemService(android.os.PowerManager::class.java)
                ?: return@runCatching null
            var flags = android.os.PowerManager.SCREEN_DIM_WAKE_LOCK
            if (wakeIfAsleep && !pm.isInteractive) {
                flags = flags or android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP
            }
            val wl = pm.newWakeLock(flags, tag)
            wl.setReferenceCounted(false)
            wl.acquire(timeoutMs)
            Log.i(TAG, "Acquired UID-2000 SCREEN_DIM_WAKE_LOCK ($tag, wakeIfAsleep=$wakeIfAsleep)")
            wl
        }.getOrElse { t ->
            Log.w(TAG, "acquireShellScreenDimWakeLock failed: ${t.cause?.message ?: t.message}")
            null
        }
    }

    /**
     * Pulses a short `ACQUIRE_CAUSES_WAKEUP` wake lock when Display 0 is asleep (e.g. after Power
     * key or idle timeout) so `PowerManager` transitions interactive before SurfaceControl turns
     * the physical panel back on.
     */
    @Suppress("DEPRECATION")
    @android.annotation.SuppressLint("WakelockTimeout", "Wakelock")
    fun wakeUpPhysicalDisplay(
        tag: String = "castman:screen_wake_pulse",
        pulseMs: Long = 250L,
    ): Boolean {
        return runCatching {
            val pm = getShellContext()?.getSystemService(android.os.PowerManager::class.java)
                ?: return@runCatching false
            val wasInteractive = pm.isInteractive
            val releaseDelayMs = pulseMs.coerceIn(100L, 2_000L)
            val wl = pm.newWakeLock(
                android.os.PowerManager.SCREEN_BRIGHT_WAKE_LOCK or android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP,
                tag,
            )
            wl.setReferenceCounted(false)
            wl.acquire(releaseDelayMs)
            // DisplayHostDaemon calls Looper.prepareMainLooper() without Looper.loop(), so
            // WakeLock's internal auto-release handler never runs unless released explicitly.
            Thread(
                {
                    runCatching { Thread.sleep(releaseDelayMs) }
                    releaseShellWakeLock(wl)
                },
                "castman-wake-pulse-release",
            ).apply {
                isDaemon = true
                start()
            }
            Log.i(TAG, "Pulsed UID-2000 wakeup lock ($tag, wasInteractive=$wasInteractive, pulseMs=$releaseDelayMs)")
            true
        }.getOrElse { t ->
            Log.w(TAG, "wakeUpPhysicalDisplay failed: ${t.cause?.message ?: t.message}")
            false
        }
    }

    fun releaseShellWakeLock(wakeLock: android.os.PowerManager.WakeLock?) {
        if (wakeLock == null) return
        runCatching {
            if (wakeLock.isHeld) {
                wakeLock.release()
                Log.i(TAG, "Released UID-2000 WakeLock")
            }
        }
    }

    fun getShellContext(packageName: String = "com.android.shell"): android.content.Context? =
        getSystemContext(packageName)

    /**
     * Best-effort UID 2000 grant for `CastNotificationListenerService` so users do not have to
     * manually hunt through Restricted Settings / Special App Access after Wireless ADB activation.
     */
    fun allowNotificationListener(componentFlatName: String): Boolean {
        return runCatching {
            val proc = Runtime.getRuntime().exec(
                arrayOf("cmd", "notification", "allow_listener", componentFlatName),
            )
            val code = proc.waitFor()
            Log.i(TAG, "cmd notification allow_listener $componentFlatName -> exit=$code")
            code == 0
        }.getOrElse { t ->
            Log.w(TAG, "allowNotificationListener failed: ${t.message}")
            false
        }
    }

    /**
     * Queries the requested screen orientation of the foreground activity on [displayId] (> 0).
     * Returns `true` for explicit landscape, `false` for explicit portrait, or `null` if unspecified.
     */
    fun windowDisplaySnapshot(): String? {
        return runCatching {
            val proc = Runtime.getRuntime().exec(arrayOf("dumpsys", "window", "displays"))
            val out = proc.inputStream.bufferedReader().readText()
            proc.waitFor()
            out
        }.getOrNull()
    }

    internal fun parseRequestedLandscapeFromDumpsys(dumpsysOutput: String, displayId: Int): Boolean? {
        if (displayId <= 0 || dumpsysOutput.isBlank()) return null
        val markers = listOf("Display: mDisplayId=$displayId", "Display #$displayId", "displayId=$displayId")
        val startIdx = markers.mapNotNull { m ->
            val idx = dumpsysOutput.indexOf(m)
            if (idx >= 0) idx else null
        }.minOrNull() ?: return null

        val rest = dumpsysOutput.substring(startIdx)
        val nextDisplayIdx = Regex("\\n\\s*Display(?:\\s*#|: mDisplayId=)\\d+")
            .find(rest, startIndex = 1)?.range?.first ?: rest.length
        val section = rest.substring(0, nextDisplayIdx)

        val oriLine = section.lineSequence().firstOrNull { line ->
            val trimmed = line.trim()
            trimmed.contains("mLastOrientation=") ||
                trimmed.contains("mOrientation=") ||
                trimmed.contains("requestedOrientation=")
        } ?: return null

        return when {
            oriLine.contains("SCREEN_ORIENTATION_LANDSCAPE") ||
                oriLine.contains("SCREEN_ORIENTATION_SENSOR_LANDSCAPE") ||
                oriLine.contains("SCREEN_ORIENTATION_REVERSE_LANDSCAPE") ||
                oriLine.contains("SCREEN_ORIENTATION_USER_LANDSCAPE") -> true
            oriLine.contains("SCREEN_ORIENTATION_PORTRAIT") ||
                oriLine.contains("SCREEN_ORIENTATION_SENSOR_PORTRAIT") ||
                oriLine.contains("SCREEN_ORIENTATION_REVERSE_PORTRAIT") ||
                oriLine.contains("SCREEN_ORIENTATION_USER_PORTRAIT") -> false
            else -> null
        }
    }

    private fun getSystemContext(packageName: String = "com.android.shell"): android.content.Context? {
        return try {
            val atClass = Class.forName("android.app.ActivityThread")
            val at = atClass.getMethod("currentActivityThread").invoke(null)
                ?: atClass.getMethod("systemMain").invoke(null)
            val base = atClass.getMethod("getSystemContext").invoke(at) as? android.content.Context
                ?: return null
            // DisplayHostDaemon runs under UID 2000 (shell), so packageName/opPackageName/AttributionSource
            // MUST match the shell identity ("com.android.shell" on Android 12–15, "shell" on Android 16+)
            // to satisfy DisplayManager & AudioRecord UID checks.
            object : android.content.ContextWrapper(base) {
                override fun getPackageName(): String = packageName
                override fun getOpPackageName(): String = packageName
                override fun getApplicationContext(): android.content.Context = this
                override fun getAttributionSource(): android.content.AttributionSource {
                    return if (Build.VERSION.SDK_INT >= 31) {
                        android.content.AttributionSource.Builder(android.os.Process.myUid())
                            .setPackageName(packageName)
                            .build()
                    } else {
                        super.getAttributionSource()
                    }
                }
            }
        } catch (_: Throwable) {
            null
        }
    }
}
