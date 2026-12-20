package org.castman.apps

/** Only locally verified launch targets. The browser never supplies a component. */
internal object CarUi {
    const val ACTION = "com.ucar.intent.action.UCAR"
    const val CATEGORY = "com.ucar.intent.category.UCAR"

    data class Entry(val launcher: String, val screen: String = launcher)

    private val entries = mapOf(
        "com.baidu.BaiduMap" to Entry(
            "com.baidu.hicar.HiCarWelcomeScreen", "com.baidu.hicar.HiCarMapsActivity",
        ),
        "com.tencent.qqmusic" to Entry("com.tencent.qqmusic.business.carwith.ui.CarWithPlayerActivity"),
        "com.ximalaya.ting.android" to Entry("com.ximalaya.ting.android.host.car.vivo.VivoActivity"),
    )

    fun entry(pkg: String) = entries[pkg]

    fun launchArgs(pkg: String, display: Int): List<String>? {
        val entry = entry(pkg) ?: return null
        if (display <= 0) return null
        return listOf(
            "am", "start", "--display", display.toString(), "-f", "0x10000000",
            "-a", ACTION, "-c", CATEGORY, "-n", "$pkg/${entry.launcher}",
        )
    }
}
