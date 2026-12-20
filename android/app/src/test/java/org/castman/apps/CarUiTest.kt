package org.castman.apps

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CarUiTest {
    @Test fun onlyKnownAppsOnSecondaryDisplaysCanLaunch() {
        assertNull(CarUi.launchArgs("com.autonavi.minimap", 3))
        assertNull(CarUi.launchArgs("com.tencent.qqmusic; echo", 3))
        assertNull(CarUi.launchArgs("com.tencent.qqmusic", 0))
        for (pkg in listOf("com.tencent.qqmusic", "com.baidu.BaiduMap", "com.ximalaya.ting.android")) {
            val args = requireNotNull(CarUi.launchArgs(pkg, 9))
            assertEquals("9", args[3])
            assertEquals("$pkg/${CarUi.entry(pkg)!!.launcher}", args.last())
        }
        assertEquals("com.baidu.hicar.HiCarMapsActivity", CarUi.entry("com.baidu.BaiduMap")?.screen)
    }
}
