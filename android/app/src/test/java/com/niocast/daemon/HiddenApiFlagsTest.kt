package com.niocast.daemon

import android.content.Intent
import com.niocast.privilege.PrivilegeManager
import com.niocast.service.NioCastSessionService
import com.niocast.service.NioCastSessionService.ScreenReceiverDecision
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HiddenApiFlagsTest {

    @Test
    fun independentAppVirtualDisplayOmitsSystemDecorationsButKeepsTouchAndTrust() {
        val flags = HiddenApi.buildVirtualDisplayFlags(ownContentOnly = true)

        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_PUBLIC) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED) != 0)
    }

    @Test
    fun legacyIndependentAppVirtualDisplayOmitsSystemDecorations() {
        val flags = HiddenApi.buildLegacyIndependentVirtualDisplayFlags()

        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED) != 0)
    }

    @Test
    fun mainScreenMirrorFallbackUsesPureAutoMirrorAndMainDpi() {
        val flags = HiddenApi.buildMainScreenMirrorFallbackFlags()

        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR) != 0)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_PUBLIC)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH)

        assertEquals(560, HiddenApi.resolveMainScreenMirrorDpi(560))
        assertEquals(320, HiddenApi.resolveMainScreenMirrorDpi(null))
        assertEquals(160, HiddenApi.resolveMainScreenMirrorDpi(80))
        assertEquals(640, HiddenApi.resolveMainScreenMirrorDpi(800))
    }

    @Test
    fun forcedSizeShellCommandNeverMutatesDisplayDensity() {
        val cmdWithPolicy = HiddenApi.buildForcedSizeShellCommand(42, 1440, 3200, applyPolicy = true)
        assertTrue(cmdWithPolicy.contains("wm size 1440x3200 -d 42"))
        assertFalse(cmdWithPolicy.contains("wm density"))

        val cmdNoPolicy = HiddenApi.buildForcedSizeShellCommand(42, 1440, 3200, applyPolicy = false)
        assertEquals("wm size 1440x3200 -d 42", cmdNoPolicy)
    }

    @Test
    fun daemonLaunchCommandAvoidsSelfMatchingPkillAndTargetsApkPath() {
        val apkPath = "/data/app/~~abc==/com.niocast.cloud-xyz==/base.apk"
        val cmd = PrivilegeManager.buildDaemonLaunchCommandForApk(apkPath)

        assertFalse(cmd.contains("com.niocast.daemon.DisplayHostDaemon"))
        assertTrue(cmd.contains("S=DisplayHostDaemon"))
        assertTrue(cmd.contains("pkill -f"))
        assertTrue(cmd.contains("CLASSPATH=\"$apkPath\""))
        assertTrue(cmd.contains("exec app_process /"))
    }

    @Test
    fun appLaunchForcesFullscreenWindowingModeOnAndroid9Plus() {
        val cmd = HiddenApi.buildLaunchAppShellCommand(
            packageName = "com.autonavi.minimap",
            displayId = 42,
            windowingMode = HiddenApi.resolveTargetWindowingMode("com.autonavi.minimap", sdkInt = 34),
        )

        assertTrue(cmd.contains("am display move-stack \"\$TASK_ID\" 42"))
        assertTrue(
            cmd.contains(
                "am start --display 42 --windowingMode 1 -f 0x10000000 " +
                    "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n \"\$COMP\"",
            ),
        )
    }

    @Test
    fun appLaunchOmitsWindowingModeOnLegacyAndroid() {
        val cmd = HiddenApi.buildLaunchAppShellCommand(
            packageName = "com.autonavi.minimap",
            displayId = 42,
            windowingMode = HiddenApi.resolveTargetWindowingMode("com.autonavi.minimap", sdkInt = 27),
        )

        assertTrue(cmd.contains("am start --display 42 -f 0x10000000 "))
        assertFalse(cmd.contains("--windowingMode"))
    }

    @Test
    fun wechatUsesMultiWindowModeOnAndroid11PlusWithoutClearingTask() {
        assertEquals(
            HiddenApi.WINDOWING_MODE_MULTI_WINDOW,
            HiddenApi.resolveTargetWindowingMode("com.tencent.mm", sdkInt = 34),
        )
        assertEquals(
            HiddenApi.WINDOWING_MODE_MULTI_WINDOW,
            HiddenApi.resolveTargetWindowingMode("com.tencent.mm", sdkInt = 30),
        )
        assertEquals(
            HiddenApi.WINDOWING_MODE_FULLSCREEN,
            HiddenApi.resolveTargetWindowingMode("com.tencent.mm", sdkInt = 29),
        )
        assertNull(HiddenApi.resolveTargetWindowingMode("com.tencent.mm", sdkInt = 27))
        assertEquals(
            HiddenApi.WINDOWING_MODE_FULLSCREEN,
            HiddenApi.resolveTargetWindowingMode("com.autonavi.minimap", sdkInt = 34),
        )

        val cmd = HiddenApi.buildLaunchAppShellCommand(
            packageName = "com.tencent.mm",
            displayId = 42,
            windowingMode = HiddenApi.resolveTargetWindowingMode("com.tencent.mm", sdkInt = 34),
            skipLegacyStackMove = true,
        )

        assertFalse(cmd.contains("am display move-stack"))
        assertFalse(cmd.contains("0x10008000"))
        assertTrue(
            cmd.contains(
                "am start --display 42 --windowingMode 6 -f 0x10000000 " +
                    "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n \"\$COMP\"",
            ),
        )
    }

    @Test
    fun getTasksArgsMatchAndroid10Through16Signatures() {
        assertArrayEquals(
            arrayOf<Any?>(50),
            HiddenApi.buildGetTasksArgs(arrayOf(Int::class.javaPrimitiveType!!)),
        )
        assertArrayEquals(
            arrayOf<Any?>(50, false, false),
            HiddenApi.buildGetTasksArgs(
                arrayOf(
                    Int::class.javaPrimitiveType!!,
                    Boolean::class.javaPrimitiveType!!,
                    Boolean::class.javaPrimitiveType!!,
                ),
            ),
        )
        assertArrayEquals(
            arrayOf<Any?>(50, false, false, -1),
            HiddenApi.buildGetTasksArgs(
                arrayOf(
                    Int::class.javaPrimitiveType!!,
                    Boolean::class.javaPrimitiveType!!,
                    Boolean::class.javaPrimitiveType!!,
                    Int::class.javaPrimitiveType!!,
                ),
            ),
        )
        assertNull(HiddenApi.buildGetTasksArgs(arrayOf(String::class.java)))
        assertNull(
            HiddenApi.buildGetTasksArgs(
                arrayOf(Int::class.javaPrimitiveType!!, String::class.java),
            ),
        )
    }

    @Test
    fun appLaunchSkipsLegacyStackMoveWhenBinderAlreadyMovedTask() {
        val cmd = HiddenApi.buildLaunchAppShellCommand(
            packageName = "com.ss.android.ugc.aweme",
            displayId = 42,
            windowingMode = HiddenApi.WINDOWING_MODE_FULLSCREEN,
            skipLegacyStackMove = true,
        )

        assertFalse(cmd.contains("am stack list"))
        assertFalse(cmd.contains("am display move-stack"))
        assertTrue(
            cmd.contains(
                "am start --display 42 --windowingMode 1 -f 0x10000000 " +
                    "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n \"\$COMP\"",
            ),
        )
    }

    @Test
    fun daemonStaleCheckDetectsApkVersionOrPathChangeInSameBoot() {
        val apkA = "/data/app/~~aaa==/com.niocast.cloud-aaa==/base.apk"
        val apkB = "/data/app/~~bbb==/com.niocast.cloud-bbb==/base.apk"

        // Not activated in this boot -> not "stale" (regular unactivated flow handles it)
        assertFalse(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = -1,
                currentBootCount = 10,
                savedVersionCode = -1,
                currentVersionCode = 116,
                savedApkPath = "",
                currentApkPath = apkA,
            ),
        )
        assertFalse(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = 9,
                currentBootCount = 10,
                savedVersionCode = 115,
                currentVersionCode = 116,
                savedApkPath = apkA,
                currentApkPath = apkB,
            ),
        )

        // Same boot, same versionCode and same APK path -> fresh
        assertFalse(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = 10,
                currentBootCount = 10,
                savedVersionCode = 116,
                currentVersionCode = 116,
                savedApkPath = apkA,
                currentApkPath = apkA,
            ),
        )

        // Same boot, upgraded from older build that never recorded versionCode/apkPath -> stale
        assertTrue(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = 10,
                currentBootCount = 10,
                savedVersionCode = -1,
                currentVersionCode = 116,
                savedApkPath = "",
                currentApkPath = apkA,
            ),
        )

        // Same boot, versionCode changed -> stale
        assertTrue(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = 10,
                currentBootCount = 10,
                savedVersionCode = 115,
                currentVersionCode = 116,
                savedApkPath = apkA,
                currentApkPath = apkA,
            ),
        )

        // Same boot, same versionCode (e.g. local debug reinstall) but APK path changed -> stale
        assertTrue(
            PrivilegeManager.isDaemonVersionStale(
                savedBootCount = 10,
                currentBootCount = 10,
                savedVersionCode = 116,
                currentVersionCode = 116,
                savedApkPath = apkA,
                currentApkPath = apkB,
            ),
        )
    }

    @Test
    fun physicalScreenPowerFallsBackSafelyWithoutFrameworkClassesOnJvm() {
        assertFalse(HiddenApi.setPhysicalScreenPower(false))
        assertFalse(HiddenApi.setPhysicalScreenPower(true))
    }

    @Test
    fun standbyBucketArgsMatchAndroidApiVariants() {
        assertArrayEquals(
            arrayOf<Any?>("com.xingin.xhs", 10, 0),
            HiddenApi.buildSetStandbyBucketArgs(
                arrayOf(String::class.java, Int::class.javaPrimitiveType!!, Int::class.javaPrimitiveType!!),
                "com.xingin.xhs",
                10,
                0,
            ),
        )
        assertArrayEquals(
            arrayOf<Any?>("com.xingin.xhs", 10),
            HiddenApi.buildSetStandbyBucketArgs(
                arrayOf(String::class.java, Int::class.javaPrimitiveType!!),
                "com.xingin.xhs",
                10,
                0,
            ),
        )
        assertNull(HiddenApi.buildSetStandbyBucketArgs(arrayOf(String::class.java), "com.xingin.xhs", 10, 0))
    }

    @Test
    fun screenReceiverHandlesPowerWakeAndIdleSleepDuringCast() {
        // Synthetic ACTION_SCREEN_ON / ACTION_SCREEN_OFF immediately after hardware screen-off are ignored.
        assertEquals(
            ScreenReceiverDecision.NONE,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_ON,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = true,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 500L,
                sinceRestoreMs = 10_000L,
            ),
        )
        assertEquals(
            ScreenReceiverDecision.NONE,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = true,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 500L,
                sinceRestoreMs = 10_000L,
            ),
        )

        // Later user wake-up / Power key while hardware screen-off is active -> restore physical panel power.
        assertEquals(
            ScreenReceiverDecision.RESTORE_POWER_ON,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_ON,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = true,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 3_000L,
                sinceRestoreMs = 10_000L,
            ),
        )
        assertEquals(
            ScreenReceiverDecision.RESTORE_POWER_ON,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = true,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 2_000L,
                sinceRestoreMs = 10_000L,
            ),
        )

        // Screen off via Power key / timeout while casting with panel on -> re-engage stay-awake hardware screen-off.
        assertEquals(
            ScreenReceiverDecision.ENGAGE_STAY_AWAKE_OFF,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = false,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 20_000L,
                sinceRestoreMs = 2_000L,
            ),
        )

        // Do not bounce immediately after restore, when unsupported, or in standby.
        assertEquals(
            ScreenReceiverDecision.NONE,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = false,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 20_000L,
                sinceRestoreMs = 400L,
            ),
        )
        assertEquals(
            ScreenReceiverDecision.NONE,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = true,
                stopping = false,
                daemonScreenPoweredOff = false,
                screenPowerUnsupported = true,
                sinceScreenOffMs = 20_000L,
                sinceRestoreMs = 5_000L,
            ),
        )
        assertEquals(
            ScreenReceiverDecision.NONE,
            NioCastSessionService.decideScreenReceiverAction(
                action = Intent.ACTION_SCREEN_OFF,
                casting = false,
                stopping = false,
                daemonScreenPoweredOff = false,
                screenPowerUnsupported = false,
                sinceScreenOffMs = 20_000L,
                sinceRestoreMs = 5_000L,
            ),
        )
    }
}
