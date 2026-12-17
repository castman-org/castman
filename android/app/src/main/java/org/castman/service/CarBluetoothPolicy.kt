package org.castman.service

import java.util.Locale

enum class CarBluetoothMatchReason {
    SELECTED_DEVICE,
    CAR_AUDIO_CLASS,
    CAR_MODE_AUDIO,
    CAR_NAME_HEURISTIC,
}

data class BluetoothDeviceSnapshot(
    val address: String,
    val name: String,
    val deviceClass: Int,
    val majorDeviceClass: Int,
    val connected: Boolean = false,
)

data class CarBluetoothMatch(
    val device: BluetoothDeviceSnapshot,
    val reason: CarBluetoothMatchReason,
)

data class CarBluetoothState(
    val permissionGranted: Boolean = false,
    val bluetoothEnabled: Boolean = false,
    val connected: Boolean = false,
    val deviceName: String = "",
    val matchReason: CarBluetoothMatchReason? = null,
)

enum class BackgroundOnlineAction {
    STAY_ONLINE_CAR_BLUETOOTH,
    START_STANDBY_COUNTDOWN,
    DO_NOTHING,
}

object CarBluetoothPolicy {
    const val COD_AUDIO_VIDEO_CAR_AUDIO = 0x0420
    const val COD_AUDIO_VIDEO_HANDSFREE = 0x0408
    const val COD_AUDIO_VIDEO_UNCATEGORIZED = 0x0400
    const val COD_AUDIO_VIDEO_LOUDSPEAKER = 0x0414
    const val COD_AUDIO_VIDEO_HEADPHONES = 0x0418
    const val COD_AUDIO_VIDEO_WEARABLE_HEADSET = 0x0404

    const val COD_MAJOR_AUDIO_VIDEO = 0x0400
    const val COD_MAJOR_MISC = 0x0000
    const val COD_MAJOR_UNCATEGORIZED = 0x1F00

    private val cnCarKeywords = listOf(
        "车载",
        "车机",
        "汽车",
        "蔚来",
        "比亚迪",
        "理想",
        "小鹏",
        "极氪",
        "领克",
        "问界",
        "智界",
        "享界",
        "阿维塔",
        "智己",
        "深蓝",
        "腾势",
        "零跑",
        "岚图",
        "极越",
        "宝马",
        "奔驰",
        "奥迪",
        "特斯拉",
        "大众",
        "丰田",
        "本田",
        "日产",
        "保时捷",
        "沃尔沃",
        "凯迪拉克",
        "别克",
        "福特",
        "吉利",
        "长安",
        "长城",
        "哈弗",
        "魏牌",
        "坦克",
        "奇瑞",
        "红旗",
        "荣威",
        "名爵",
        "广汽",
        "埃安",
        "哪吒",
        "猛士",
        "仰望",
        "方程豹",
        "小米汽车",
    )

    private val personalAudioOrWearableKeywords = listOf(
        "airpods",
        "earpods",
        "buds",
        "freebuds",
        "earbud",
        "headphone",
        "headset",
        "watch",
        "band",
        "ring",
        "glass",
        "jabra",
        "beats",
        "bose",
        "marshall",
        "jbl",
        "homepod",
        "echo",
        "soundbar",
        "耳机",
        "手表",
        "手环",
        "音箱",
    )

    private val asciiCarNameRegex = Regex(
        """\b(?:car|my car|car bt|car audio|car kit|carkit|car multimedia|carplay|carlife|hicar|carlink|android auto|handsfree|hands free|hfp|nio|tesla|model 3|model y|model s|model x|cybertruck|byd|dilink|xpeng|zeekr|lynk|aito|avatr|deepal|denza|leapmotor|voyah|su7|yu7|bmw|mbux|mb bluetooth|mercedes|audi|mmi|vw|volkswagen|toyota|honda|nissan|mazda|subaru|porsche|volvo|polestar|lexus|infiniti|acura|cadillac|buick|chevrolet|ford|sync|hyundai|kia|geely|chery|hongqi|aion)\b""",
    )

    fun normalizeAddress(address: String?): String =
        address?.trim()?.uppercase(Locale.US).orEmpty()

    fun isAudioOrUnknownDevice(device: BluetoothDeviceSnapshot): Boolean {
        return device.deviceClass == 0 ||
            device.majorDeviceClass == COD_MAJOR_AUDIO_VIDEO ||
            device.majorDeviceClass == COD_MAJOR_MISC ||
            device.majorDeviceClass == COD_MAJOR_UNCATEGORIZED
    }

    fun isExplicitPersonalAudioOrWearable(device: BluetoothDeviceSnapshot): Boolean {
        if (device.deviceClass == COD_AUDIO_VIDEO_HEADPHONES ||
            device.deviceClass == COD_AUDIO_VIDEO_WEARABLE_HEADSET
        ) {
            return true
        }
        val lowerName = device.name.trim().lowercase(Locale.US)
        if (lowerName.isEmpty()) return false
        return personalAudioOrWearableKeywords.any { lowerName.contains(it) }
    }

    fun isLikelyCarHeadUnitName(name: String): Boolean {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return false
        if (cnCarKeywords.any { trimmed.contains(it) }) return true
        val normalizedAscii = trimmed
            .lowercase(Locale.US)
            .replace(Regex("""[_\-]+"""), " ")
        return asciiCarNameRegex.containsMatchIn(normalizedAscii)
    }

    fun matchDevice(
        device: BluetoothDeviceSnapshot,
        selectedAddresses: Set<String>,
        uiModeCar: Boolean,
    ): CarBluetoothMatch? {
        val normalizedSelected = selectedAddresses
            .map { normalizeAddress(it) }
            .filter { it.isNotEmpty() }
            .toSet()

        if (normalizedSelected.isNotEmpty()) {
            val addr = normalizeAddress(device.address)
            return if (addr.isNotEmpty() && addr in normalizedSelected) {
                CarBluetoothMatch(device = device, reason = CarBluetoothMatchReason.SELECTED_DEVICE)
            } else {
                null
            }
        }

        if (device.deviceClass == COD_AUDIO_VIDEO_CAR_AUDIO) {
            return CarBluetoothMatch(device = device, reason = CarBluetoothMatchReason.CAR_AUDIO_CLASS)
        }

        if (uiModeCar && isAudioOrUnknownDevice(device)) {
            return CarBluetoothMatch(device = device, reason = CarBluetoothMatchReason.CAR_MODE_AUDIO)
        }

        if (isAudioOrUnknownDevice(device) &&
            !isExplicitPersonalAudioOrWearable(device) &&
            isLikelyCarHeadUnitName(device.name)
        ) {
            return CarBluetoothMatch(device = device, reason = CarBluetoothMatchReason.CAR_NAME_HEURISTIC)
        }

        return null
    }

    fun findBestCarMatch(
        connectedDevices: Collection<BluetoothDeviceSnapshot>,
        selectedAddresses: Set<String>,
        uiModeCar: Boolean,
    ): CarBluetoothMatch? {
        return connectedDevices
            .mapNotNull { matchDevice(it, selectedAddresses, uiModeCar) }
            .minWithOrNull(
                compareBy<CarBluetoothMatch> { it.reason.ordinal }
                    .thenBy { normalizeAddress(it.device.address) },
            )
    }

    fun decideBackgroundAction(
        stopping: Boolean,
        casting: Boolean,
        dataPlaneActive: Boolean,
        paired: Boolean,
        carBtKeepAliveEnabled: Boolean,
        carBtConnected: Boolean,
        carBtStandbySuppressed: Boolean,
    ): BackgroundOnlineAction {
        if (stopping || casting || dataPlaneActive) {
            return BackgroundOnlineAction.DO_NOTHING
        }
        if (paired && carBtKeepAliveEnabled && carBtConnected && !carBtStandbySuppressed) {
            return BackgroundOnlineAction.STAY_ONLINE_CAR_BLUETOOTH
        }
        return BackgroundOnlineAction.START_STANDBY_COUNTDOWN
    }

    fun shouldAutoGoOnline(
        stopping: Boolean,
        paired: Boolean,
        carBtKeepAliveEnabled: Boolean,
        carBtConnected: Boolean,
        carBtStandbySuppressed: Boolean,
        casting: Boolean,
        dataPlaneActive: Boolean,
        backgroundStandby: Boolean,
        running: Boolean,
        terminalNonStandbyError: Boolean,
    ): Boolean {
        return !stopping &&
            paired &&
            carBtKeepAliveEnabled &&
            carBtConnected &&
            !carBtStandbySuppressed &&
            !casting &&
            !dataPlaneActive &&
            !terminalNonStandbyError &&
            (backgroundStandby || !running)
    }
}
