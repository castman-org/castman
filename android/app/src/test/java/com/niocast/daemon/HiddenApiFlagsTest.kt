package com.niocast.daemon

import com.niocast.privilege.PrivilegeManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HiddenApiFlagsTest {

    @Test
    fun independentAppVirtualDisplayOmitsSystemDecorationsButKeepsTouchAndTrust() {
        val flags = HiddenApi.buildVirtualDisplayFlags(ownContentOnly = true)

        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_PUBLIC) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED) != 0)
    }

    @Test
    fun legacyIndependentAppVirtualDisplayOmitsSystemDecorations() {
        val flags = HiddenApi.buildLegacyIndependentVirtualDisplayFlags()

        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH) != 0)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED) != 0)
    }

    @Test
    fun mainScreenMirrorFallbackPreservesSystemDecorations() {
        val flags = HiddenApi.buildVirtualDisplayFlags(ownContentOnly = false)

        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS) != 0)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY)
        assertEquals(0, flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP)
        assertTrue((flags and HiddenApi.VIRTUAL_DISPLAY_FLAG_TRUSTED) != 0)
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
            packageName = "com.tencent.mm",
            displayId = 42,
            forceFullscreenWindowingMode = true,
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
            packageName = "com.tencent.mm",
            displayId = 42,
            forceFullscreenWindowingMode = false,
        )

        assertTrue(cmd.contains("am start --display 42 -f 0x10000000 "))
        assertFalse(cmd.contains("--windowingMode"))
    }

    @Test
    fun wechatIndependentVirtualDisplayEnablesSystemDecorationsWhileOtherAppsOmitThem() {
        assertTrue(HiddenApi.shouldShowSystemDecorationsForApp("com.tencent.mm"))
        assertFalse(HiddenApi.shouldShowSystemDecorationsForApp("com.ss.android.ugc.aweme"))
        assertFalse(HiddenApi.shouldShowSystemDecorationsForApp("com.autonavi.minimap"))

        val wechatFlags = HiddenApi.buildVirtualDisplayFlags(
            ownContentOnly = true,
            showSystemDecorations = HiddenApi.shouldShowSystemDecorationsForApp("com.tencent.mm"),
        )
        assertTrue((wechatFlags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS) != 0)
        assertTrue((wechatFlags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY) != 0)
        assertTrue((wechatFlags and HiddenApi.VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP) != 0)
        assertEquals(0, wechatFlags and HiddenApi.VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT)

        val legacyWechatFlags = HiddenApi.buildLegacyIndependentVirtualDisplayFlags(
            showSystemDecorations = true,
        )
        assertTrue((legacyWechatFlags and HiddenApi.VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS) != 0)
    }
}
