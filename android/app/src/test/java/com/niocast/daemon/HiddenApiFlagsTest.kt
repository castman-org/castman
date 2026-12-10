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
}
