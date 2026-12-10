# 主流安卓机型与系统适配深度调研报告（第 9 项 / R2）

> **文档定位**：面向 `android-screen-cast`（NIO Cast）项目开发者的主流安卓品牌/系统适配技术评估与工程改进路线图。  
> **对应用户手册更新**：与第 10 项交付物（`web/index.html` `#manual-modal`「机型支持与品牌设置」标签页及 `README.md`「主流安卓机型与系统支持说明」）保持严格一致。  
> **代码核验基线**：仓库 `HEAD`（`android/app/build.gradle.kts` `minSdk=26` / `compileSdk=35` / `targetSdk=35`，`CastDaemon` UID-2000 架构）。

---

## 1. 核心结论（TL;DR）

`android-screen-cast` 采用**免 Root、无障碍零依赖的 UID-2000 Shell 守护进程（`CastDaemon`）**架构：通过 Android 11+ 原生「无线调试」（`WIRELESS_ADB`）或「WebUSB / 电脑 `adb tcpip 5555`」（`ADB_TCPIP`）启动 `app_process`，直接反射调用 AOSP 隐藏系统 API 完成多虚拟屏采集、触控注入、剪贴板输入、物理熄屏与 `REMOTE_SUBMIX` 系统内录。

基于本项目的 9 项核心技术轴与八大主流安卓生态的系统定制差异，适配结论明确划分为四个支持等级（**`完整支持`** / **`需额外设置`** / **`有限支持`** / **`不支持`**）：

| 支持等级 | 适用品牌 / 系统生态 | 适用 Android 版本区间 | 核心结论与用户预期 |
| :--- | :--- | :--- | :--- |
| **`完整支持`** | **Google Pixel / 摩托罗拉 / Nothing / 类原生 AOSP** | **Android 11–15**（黄金兼容区间） | 无线免线配对、触控反控、多虚拟屏与内录音频开箱即用；仅建议在 Android 14+ 开启「停用子进程限制」并将电池设为「不受限制」。 |
| **`需额外设置`** | **小米 / 红米 / POCO**（MIUI 12–14 / HyperOS 1–2）<br>**荣耀**（MagicOS 7–9）<br>**OPPO / 一加 / 真我**（ColorOS 12–15 / OxygenOS / Realme UI）<br>**vivo / iQOO**（OriginOS 3–5 / FuntouchOS）<br>**三星**（One UI 5–7）<br>**魅族 / 努比亚（红魔）**（Flyme / MyOS / RedMagic OS） | **Android 11–15** | 核心能力完整可用、均支持免电脑无线调试激活，但必须按品牌完成一次性安全/权限开关与后台保活设置（如小米 `USB 调试（安全设置）`、ColorOS `禁止权限监控`、OriginOS `USB 模拟点击`、三星 One UI 6/7 关闭 `自动拦截程序`、荣耀 `仅充电模式下允许 ADB 调试`）。 |
| **`有限支持`** | **华为（HarmonyOS 2–4 / EMUI 兼容安卓版）** | **Android 8–10**；**Android 16** | **华为 HarmonyOS 2–4** 保留 AOSP 兼容层（Android 10 / 12），但多数机型缺失或隐藏原生「无线调试配对」入口，需改用 WebUSB / 电脑 `adb tcpip 5555` + `仅充电模式下允许 ADB 调试`，重启需重做；**Android 8–10** 无原生无线调试，且 **Android 8–9** 缺少内置 Opus 编码器导致内录音频不可用；**Android 16** 存在上游虚拟屏/音频安全变更，待项目升级 `compileSdk` 跟进适配。 |
| **`不支持`** | **华为（HarmonyOS NEXT 5.0+ 纯血鸿蒙）** | HarmonyOS 5.0+（非 AOSP） | **明确不支持**：纯血鸿蒙已彻底移除 AOSP 框架、ART 与 `adb`/`app_process`（改用 `hdc` 与原生 `.hap`）；即使通过「卓易通」/「出境易」沙箱容器也无法获取宿主机 UID-2000 ADB、宿主机虚拟屏采集、触控注入或系统内录音频。**必须与 HarmonyOS 2–4 及独立后的荣耀 MagicOS 严格区分**。 |

**对开发者的 3 条关键工程结论**：
1. **现网最易触发的“假死”隐患在 `PrivilegeManager.probeActivation()`**：当前仅校验 `BOOT_COUNT` 而未探测 `127.0.0.1:27183` 存活，国产 ROM 后台内存/省电守护（如 PowerKeeper/Athena/PEM/PowerGenie）、LMKD 或 `adbd` 重启清理 `CastDaemon` 后，App 仍误报“已激活”，导致上车 4G/5G 环境下连接失败（**P0 必修**，须先改造 `CastDaemon.handleClient()` 鉴权/PING 探针，严禁裸 TCP 探活）。
2. **Android 14–16 物理熄屏在原生系统会静默失效**：`HiddenApi.kt:435` 直接 `Class.forName("com.android.server.display.DisplayControl")` 而未加载 `/system/framework/services.jar`，且 `CastDaemon.kt:230` 丢弃了布尔返回值，网页端仍错误提示“已请求手机熄屏投屏”（**P0 必修**）。
3. **AOSP 12+ 已废弃 `am stack list` / `am display move-stack`**：`HiddenApi.kt:558–566` 依赖旧指令迁移已打开任务到虚拟屏，在部分 Android 13–16 与定制 ROM 上单实例 App 会残留在手机主屏（**P1 建议替换**）。

---

## 2. 基于本项目代码的现状基线

### 2.1 九大技术轴与代码 API 表面清单

以下 9 项技术轴全部直接核验自仓库源码，构成本次八大生态逐项评估的客观标尺：

| 轴 | 技术维度 | 核心代码位置与符号 | 实际机制与跨机型敏感点 |
| :--- | :--- | :--- | :--- |
| **轴 1** | **双模激活（`WIRELESS_ADB` & `ADB_TCPIP`）** | `PrivilegeManager.kt:12–16`（`ActivationMethod`）、`L55–62`（`buildDaemonLaunchCommandForApk`）、`L85–128`（`probeActivation`）、`L134–167`（`activateViaWirelessAdb`）、`L172–199`（`ensureDaemonAndConnect`）、`L226–232`（`BOOT_COUNT`）<br>`WirelessPairingService.kt:39–200, 215, 273–295, 304–311`<br>`WirelessAdbMdns.kt:29–30, 43–58, 126–180`<br>`LocalAdbClient.kt:78–171, 173–180` | 仅实现两种合法激活路径：① Android 11+ 本机无线调试（Conscrypt TLSv1.3 + SPAKE2-Ed25519 + mDNS `_adb-tls-pairing._tcp` / `_adb-tls-connect._tcp` + 通知栏 `RemoteInput` 回复）；② `adb tcpip 5555`（WebUSB `@yume-chan/adb` 或电脑 CLI）。均通过 `setsid sh -c 'pkill -f ...; CLASSPATH="$apkPath" exec app_process / ...'` 启动 UID-2000 `CastDaemon` 监听 `127.0.0.1:27183`。**未实现 Shizuku / Root / MediaProjection / 无障碍服务激活**。 |
| **轴 2** | **触控与按键注入** | `HiddenApi.kt:456–516`（`injectMotionEvent`、`injectKeyCode`）、`L747–783`（`setDisplayId`、`InputManagerGlobal.getInstance().injectInputEvent`）<br>`CastDaemon.kt:296–343`（`handleTouchEvent`）<br>`PrivilegeManager.kt:234–249`（`checkXiaomiAdbInput`）<br>`MainActivity.kt:302–308` | 依赖 UID-2000 调用 `InputManagerGlobal.injectInputEvent(event, 0)` 并通过隐藏方法 `setDisplayId` 定向到指定虚拟屏。国产 ROM 普遍拦截 `INJECT_EVENTS`；目前代码**仅**对 `xiaomi`/`redmi`/`poco` 检测了 `persist.security.adbinput` 系统属性，且仅在手机端 `MainActivity` 展示红色提示，`web/src/main.ts` 未展示该告警。 |
| **轴 3** | **多虚拟屏、DPI/旋转锁、`FLAG_SECURE` 与任务迁移** | `HiddenApi.kt:27–35, 51–189, 196–397, 518–576`<br>`VirtualDisplaySession.kt:55–214, 255–279`<br>`CastDaemon.kt:38, 265–294` | 最多并行 3 路 `VirtualDisplay` + `MediaCodec` H.264 编码器（`VIDEO_0`/`VIDEO_1`/`VIDEO_2`）。API 30+ 走 `VirtualDisplayConfig.Builder` + `DisplayManagerGlobal`，Android 8–13 回退 `SurfaceControl.createDisplay`；逻辑分辨率/DPI/方向通过 `WindowManagerGlobal` + `wm` CLI 强制设定；启动应用时先尝试 `am stack list` + `am display move-stack`，再执行 `am start --display $displayId`。 |
| **轴 4** | **物理熄屏投屏** | `HiddenApi.kt:39–40, 411–454`（`setPhysicalScreenPower`、`getPhysicalDisplayToken`）<br>`CastDaemon.kt:153, 228–231` | 反射调用 `SurfaceControl.setDisplayPowerMode(token, 0/2)` 关闭/点亮手机物理屏幕而不触发锁屏或中断编码器；客户端断开时自动恢复亮屏。Android 14+ 尝试 `DisplayControl` 获取物理屏 token。 |
| **轴 5** | **系统内录音频（`REMOTE_SUBMIX` + Opus）** | `AudioCaptureSession.kt:15–177`（`AudioRecord.Builder`、`setInternalCapturePreset(REMOTE_SUBMIX)`、`MediaCodec.createEncoderByType("audio/opus")` 48kHz/双声道/96kbps/20ms）<br>`HiddenApi.kt:785–812`（`getShellContext` 伪装 `com.android.shell` + API 31+ `AttributionSource`）<br>`CastDaemon.kt:126–129, 167–176`<br>`WebRtcCastManager.kt:221–237, 284–289, 360–369`<br>`web/src/core/audioPlayer.ts:1–51, 182–194` | 通过 `REMOTE_SUBMIX` 独占劫持系统媒体混音，在守护进程内用 `MediaCodec` 编码为 Opus，经 loopback TCP → 不可靠无序 WebRTC `audioChannel` DataChannel 发送至网页端，由浏览器 **WebCodecs `AudioDecoder` + WebAudio `AudioContext`（40ms 目标缓冲）**播放。原生 WebRTC `AudioTrack`（`WebRtcCastManager.kt:221–237`）仅针对麦克风且已在 `AndroidManifest.xml:13` 声明但未在运行时申请 `RECORD_AUDIO` 权限而默认跳过。 |
| **轴 6** | **文本注入（`IClipboard`）** | `HiddenApi.kt:588–745`（`injectText`、`setClipboardViaBinder`、`buildSetPrimaryClipArgs` 2..6+ 参、`buildSetPrimaryClipAsPackageArgs` 3..6+ 参、`injectAsciiViaKeyMap`）<br>`CastDaemon.kt:216–227` | 在 `CastDaemon` 进程内以 `com.android.shell` 身份反射调用 `IClipboard.setPrimaryClip`，绕过 Android 10–15 后台剪贴板限制，随后向目标 `displayId` 注入 `KEYCODE_PASTE`；已适配主流 OEM 的多参数 AIDL 签名变体（含单测 `HiddenApiTextInjectionTest.kt`）。 |
| **轴 7** | **后台保活与 Phantom Process Killer** | `CastForegroundService.kt:138–153`（`START_STICKY`、`mediaPlayback\|dataSync`）、`L252–295`（12h `PARTIAL_WAKE_LOCK`、`WIFI_MODE_FULL_LOW_LATENCY`、空转 `MediaSession` `STATE_PLAYING`）<br>`AndroidManifest.xml:8, 10–11, 35–43`<br>`MainActivity.kt:475–491`（`ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`） | 在 Android 15（`targetSdk=35`）下，AOSP `ActiveServices.getTimeLimitedFgsType()` 对**组合包含 `dataSync`** 的前台服务同样施加 **24 小时累计 6 小时运行时长上限**——因此 `CastForegroundService`（`mediaPlayback\|dataSync`）与 `WirelessPairingService`（纯 `dataSync`，`AndroidManifest.xml:43`）均受此限制，且因两者均未覆写 `Service.onTimeout(int, int)`，超时将直接触发致命 **`RemoteServiceException`**（详见 `docs/research/15-castvehicle-analysis.md` §3.3、§5.1）。此外，`CastDaemon` 运行于 `SHELL_UID (2000)`，**不受标准 AOSP `PhantomProcessList`（全局 32 个普通应用子进程上限，针对 `uid >= FIRST_APPLICATION_UID`）直接约束**，但仍面临国产 OEM 内存/省电守护、LMKD 及 `adbd` 重启清理威胁（详见 `docs/research/11-activation-methods-comparison.md` §3.3 A）；App 自身前后台保活亦受 OEM 冻结/神隐/墓碑策略影响。 |
| **轴 8** | **应用列表与自更新安装权限** | `AndroidManifest.xml:15–16, 56–64`（`QUERY_ALL_PACKAGES`、`REQUEST_INSTALL_PACKAGES`、`FileProvider`）<br>`AppCatalogManager.kt:14–35`<br>`android/app/src/main/java/com/niocast/update/AppUpdateManager.kt:120–126, 436–502, 676–700` | 车机左侧 Dock「所有手机应用」依赖 `QUERY_ALL_PACKAGES` 查询 `CATEGORY_LAUNCHER` 活动；应用内自动更新依赖 `REQUEST_INSTALL_PACKAGES` + `FileProvider` 拉起系统安装器（前置 SHA-256 与签名摘要校验）。国产 ROM 的「读取应用列表」隐私开关与「纯净模式」会直接拦截这两项功能。 |
| **轴 9** | **ABI、SDK 基线与非 AOSP 边界** | `android/app/build.gradle.kts:58–69, 120–125, 147`（`minSdk=26`、`compileSdk=35`、`targetSdk=35`、`abiFilters=["arm64-v8a","armeabi-v7a"]`、`conscrypt-android:2.10.0` 16KB 页对齐）<br>`HiddenApi.kt:787–812` | 强依赖 AOSP `ActivityThread` / `com.android.shell` / `adbd`；支持 16KB 页大小（适配 Android 15+ 新旗舰），不含 `x86/x86_64` 原生库；**纯血鸿蒙 HarmonyOS NEXT 5.0+ 因无 AOSP/ART/ADB 而完全处于平台边界之外**。 |

### 2.2 代码库实证的 10 个核心边界缺陷（Edge Cases A–J）

在调研中直接对照源码确认了 10 个会影响跨机型体验的真实边界行为：

- **Edge Case A（`BOOT_COUNT` 假阳性激活状态）**：`PrivilegeManager.kt:91–98` 的 `probeActivation()` 只要 `isWirelessPaired() && isDaemonActivatedThisBoot()` 成立便返回 `activeStatus = 3`，**未探测 `127.0.0.1:27183` 是否真在监听**。若 `CastDaemon` 在本次开机周期内被 OEM 内存/省电守护、LMKD 或 `adbd` 重启清理，手机在车内 4G/5G 无 Wi-Fi 环境下会继续显示“已激活”，直到真正投屏调用 `ensureDaemonAndConnect()`（`L172–199`）时因 `connectDaemonSocket()` 失败且 mDNS 无法发现无线调试端口而报错。此外，`ensureDaemonAndConnect()`（`L179–187`）遗漏了 `activateViaWirelessAdb()`（`L142–143`）具备的 `KEY_LAST_CONNECT_PORT` 缓存端口兜底。
- **Edge Case B（首次 `5555` 双重授权弹窗）**：`LocalAdbClient.kt:173–180` 在 App 私有目录生成独立 RSA-2048 密钥对（`local_adb_rsa.{pkcs8,x509}`）。通过 WebUSB/电脑执行 `adb tcpip 5555` 后，App 首次连接 `127.0.0.1:5555` 发送 `AUTH_RSAPUBLICKEY`（`L120–121`）时，手机端会再次弹出“允许 USB 调试吗？”确认框。
- **Edge Case C（`RemoteInput` 配对通知被国产 ROM 折叠）**：`WirelessPairingService.kt:46, 77, 273–295, 304–311` 使用高优先级通知内联回复输入 6 位配对码，HyperOS/ColorOS/OriginOS/MagicOS 的自定义通知样式或悬浮通知限制常导致输入框不可见；需依赖 `MainActivity.kt:363–460` 内置的分屏/小窗手动输入兜底。
- **Edge Case D（`FLAG_SECURE` 恒黑屏）**：`HiddenApi.kt:269–290` 的 `buildVirtualDisplayFlags()` 未设置 `VIRTUAL_DISPLAY_FLAG_SECURE`（`1 shl 2`），`createLegacyMainScreenMirror()`（`L367`）亦传入 `secure=false`。加之 Android 12+ AOSP 已禁止 UID-2000 `shell` 获取 `CAPTURE_SECURE_VIDEO_OUTPUT`，银行类 App、安全密码键盘、Netflix/受 DRM 保护的视频流在投屏时**必然黑屏**。
- **Edge Case E（`am stack list` / `am display move-stack` 已废弃）**：`HiddenApi.kt:558–566` 在启动虚拟屏 App 前执行 `am stack list` 与 `am display move-stack`。AOSP 自 Android 12 起重构 `ActivityStack` 为 `RootWindowContainer` 并陆续移除 `am stack` 命令，导致部分 Android 13–16 与定制 ROM 上已在主屏运行的单实例应用（如微信、高德、抖音）无法自动迁移到虚拟屏，需先在手机端滑掉后台再从车机打开。
- **Edge Case F（Android 8–9 API 26–28 编码与虚拟屏降级）**：`HiddenApi.kt:269–348` 与 `VirtualDisplaySession.kt:255–279` 中，`VirtualDisplayConfig.Builder` 与 `KEY_LOW_LATENCY=1` 需要 API 30+，`KEY_MAX_FPS_TO_ENCODER`/`KEY_MAX_B_FRAMES=0` 需要 API 29+，`OWN_DISPLAY_GROUP`/`ALWAYS_UNLOCKED` 需要 Android 12+；Android 8–9 仅能走最低级兼容路径。
- **Edge Case G（SoC 3 路硬件 H.264 编码器并发上限）**：`CastDaemon.kt:38, 265–294` 支持 3 槽位同时编码，中高端骁龙/天玑/Exynos/Tensor/麒麟芯片可顺畅运行 3 路，但入门级或老旧 SoC 的 VPU 实例数/算力受限时，开启第 2–3 个虚拟屏可能出现掉帧或编码器创建失败。
- **Edge Case H（Android 14+ `DisplayControl` 未加载 `services.jar` 且熄屏失败静默吞错）**：`HiddenApi.kt:435` 直接通过默认类加载器调用 `Class.forName("com.android.server.display.DisplayControl")`，但该类位于 `/system/framework/services.jar` 中，在原生 AOSP Android 14–16 上必然抛出 `ClassNotFoundException` 并回退失败；同时 `CastDaemon.kt:230` 丢弃了 `setPhysicalScreenPower()` 的 `Boolean` 返回值，网页端（`web/src/main.ts:1544`）仍弹出“已请求手机熄屏投屏”的误导性提示。
- **Edge Case I（Android 8–9 缺少内置 Opus 编码器）**：`android/app/build.gradle.kts:62` 将 `minSdk` 设为 26（Android 8.0），但 `AudioCaptureSession.kt:49–61` 无条件调用 `MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)`，而 Android 官方标准 Opus 编码器（`c2.android.opus.encoder`）自 **Android 10（API 29）** 才引入；在 Android 8–9 上该调用会抛异常并被捕获返回 `false`，表现为“有画面无网页音频”。
- **Edge Case J（`REMOTE_SUBMIX` 独占混音与特殊音频限制）**：开启「车机网页出声」时，`REMOTE_SUBMIX` 会静音手机扬声器；VoIP 语音通话、声明 `ALLOW_CAPTURE_BY_NONE` 的应用或部分 OEM 杜比/空间音频硬件直通管线可能无法被内录，此时需切换「输出：手机/蓝牙」（停止 `AudioCaptureSession` 恢复本地路由）。
- **文档基线同步注记（`README.md:18`）**：原 `README.md:18` 误称音频采用「原生 WebRTC Opus `AudioTrack`」，与实际代码（`REMOTE_SUBMIX` + `MediaCodec` Opus → 不可靠无序 `audioChannel` DataChannel → 浏览器 WebCodecs `AudioDecoder` + WebAudio `AudioContext`）不符，已在第 10 项更新中一并修正。

---

## 3. 深度分析与方案对比

### 3.1 主流安卓品牌与系统选型逻辑

结合本项目核心场景——**中国新能源车机（蔚来 Banyan 等车载 Chromium 浏览器）公网多屏投屏**，兼顾海外/开发者及跨平台安卓用户——确定覆盖以下 **8 大主流安卓生态**（共 9 个独立系统条目，因华为必须在双框架 AOSP 时代与纯血鸿蒙时代彻底拆分）：

1. **国内销量主力五大阵营**：小米/红米/POCO（MIUI/HyperOS）、华为（HarmonyOS 2–4 vs HarmonyOS NEXT 5.0+）、荣耀（MagicOS）、OPPO/一加/真我（ColorOS/OxygenOS/Realme UI）、vivo/iQOO（OriginOS/FuntouchOS）——合计覆盖中国大陆 90% 以上存量与增量安卓/鸿蒙车主设备。
2. **全球与高端主力**：三星（One UI 5–7，全球市占第一、高端折屏/旗舰用户多，且 One UI 6/7「自动拦截程序」是高频踩坑点）。
3. **类原生基准生态**：Google Pixel / 摩托罗拉 / Nothing / 类原生 AOSP（最贴近上游 Android 11–16 行为，用于验证 Android 14/15/16 平台级变更与 Phantom Process Killer 基准）。
4. **国内特色垂直分支**：魅族（Flyme / Flyme AIOS，吉利/领克/极星生态车主重叠度高）与努比亚/红魔（MyOS / RedMagic OS，游戏手机后台冻结策略激进）。

### 3.2 八大主流安卓生态逐项深度适配评估

#### 3.2.1 九大技术轴综合对比总表

> 图例：`✅ 完整可用` ｜ `⚙️ 需设置开关` ｜ `⚠️ 有限/有条件` ｜ `❌ 不支持`

| 品牌 / 系统生态 | 支持等级 | 轴1 无线激活 | 轴2 触控反控 | 轴3 多虚拟屏 | 轴4 物理熄屏 | 轴5 内录音频 | 轴6 文本注入 | 轴7 后台保活 | 轴8 应用列表/更新 | 轴9 AOSP/ABI |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. 小米 / 红米 / POCO**（MIUI 12–14 / HyperOS 1–2） | **`需额外设置`** | ✅（通知样式需注意） | ⚙️ 必开安全设置（SIM+账号） | ✅（单实例迁移偶发受限） | ⚠️ A14+ 受限 | ✅ | ✅（依赖轴2） | ⚙️ 神隐/无限制+自启+锁卡 | ⚙️ 读取应用列表+纯净模式 | ✅ |
| **2A. 华为**（HarmonyOS 2–4 / EMUI 兼容安卓） | **`有限支持`** | ⚠️ 多数缺入口→WebUSB 5555 | ⚙️ 仅充电允许ADB | ⚠️ A10/A12 分化 | ✅/⚠️ 视内核 | ⚠️ A10部分受限 | ✅ | ⚙️ PowerGenie 手动管理+锁卡 | ⚙️ 纯净模式/增强防护 | ✅ 双框架 AOSP |
| **2B. 华为**（HarmonyOS NEXT 5.0+ 纯血鸿蒙） | **`不支持`** | ❌ 无 ADB | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ 无法装 APK | ❌ 非 AOSP |
| **3. 荣耀**（MagicOS 7–9，Android 13–15） | **`需额外设置`** | ✅ 原生无线调试 | ✅（有线需开仅充电ADB） | ✅ | ⚠️ M8/M9 A14+受限 | ✅ | ✅ | ⚙️ 应用启动手动管理+锁卡 | ⚙️ 纯净模式放行 | ✅ |
| **4. OPPO / 一加 / 真我**（ColorOS 12–15 / OxygenOS） | **`需额外设置`** | ✅（10分钟USB超时不碍守护进程） | ⚙️ 必开「禁止权限监控」 | ✅ | ⚠️ A14+ 受限 | ✅ | ✅（依赖轴2） | ⚙️ 墓碑冻结→完全后台+锁卡 | ⚙️ 读取应用列表+安全校验 | ✅ |
| **5. vivo / iQOO**（OriginOS 3–5 / FuntouchOS） | **`需额外设置`** | ⚙️ 需开悬浮/锁屏通知+联网 | ⚙️ 必开「USB模拟点击/安全设置」 | ✅ | ⚠️ A14+ 受限 | ✅ | ✅（依赖轴2） | ⚙️ 后台高耗电+自启+锁卡 | ⚙️ 未知来源校验 | ✅ |
| **6. 三星**（One UI 5–7，Android 13–15） | **`需额外设置`** | ✅（One UI 6/7 先关自动拦截） | ✅ 消费版开箱即用 | ✅（勿同开DeX） | ⚠️ One UI 6/7 受限 | ✅ | ✅ | ⚙️ 移出休眠/深度休眠列表 | ⚙️ 关「自动拦截程序」 | ✅ |
| **7. Pixel / 摩托罗拉 / Nothing / 类原生 AOSP**（Android 11–15） | **`完整支持`** | ✅ 最纯净 | ✅ 开箱即用 | ✅（A16见注） | ⚠️ A14+ 受限 | ✅（A16见注） | ✅ | ⚙️ A14+ 开「停用子进程限制」 | ✅（A13+ 受限设置） | ✅（含16KB页） |
| **8. 魅族 / 努比亚（红魔）**（Flyme / MyOS / RedMagic OS） | **`需额外设置`** | ✅ | ⚙️ 安全输入/关支付保护 | ✅ | ⚠️ A14+ 受限 | ✅ | ✅（依赖轴2） | ⚙️ 关应用冻结/NeoPower+锁卡 | ⚙️ 未知来源放行 | ✅ |

---

#### 3.2.2 八大生态逐项深剖

##### 生态 1：小米 / 红米 / POCO（MIUI 12–14 / HyperOS 1–2）
- **支持等级**：**`需额外设置`**
- **激活路径**：Android 11+ 全系支持 App 内置「无线调试配对」（`WIRELESS_ADB`）；老机型或无 Wi-Fi 走 WebUSB `adb tcpip 5555`。
- **9 轴表现与核心卡点**：
  - **触控注入（轴 2，最大卡点）**：小米默认阻断 `InputManagerGlobal.injectInputEvent`，抛出 `SecurityException: INJECT_EVENTS`。必须开启开发者选项中的 **`USB 调试（安全设置）`**（对应 `persist.security.adbinput=1`，已由 `PrivilegeManager.kt:234–249` 检测）。在 MIUI 13–14 及 HyperOS 1–2 上，开启该开关硬性要求**已插入有效 SIM 卡 + 已登录小米账号 + 手机已联网**并完成多轮倒计时确认。部分机型开启后需重启一次手机才完全生效。
  - **通知内联回复（轴 1）**：MIUI/HyperOS 默认通知样式常折叠或隐藏 `RemoteInput` 输入框，建议切换 `设置 → 通知与状态栏 → 通知样式 → 原生样式`，或直接用系统分屏/小窗配合 App 内手动输入区。
  - **应用列表与安装（轴 8）**：HyperOS 独立管控 **`读取应用列表`** 隐私权限，未放行会导致车机 Dock「所有手机应用」空白；侧载/自更新可能触发「纯净模式 / 安全守护」。
  - **保活（轴 7）**：神隐/省电策略激进，必须设省电策略为「无限制」+ 开启「自启动」+ 多任务卡片加锁。
- **必做设置与避坑提醒**：
  - **切勿盲目关闭「MIUI 优化 / 系统优化」**：HyperOS 1–2 已隐藏或移除该入口，且在旧版 MIUI 上关闭会重置所有已授运行时权限并引发系统组件异常。

##### 生态 2：华为（严格拆分 HarmonyOS 2–4 / EMUI vs HarmonyOS NEXT 5.0+ 纯血鸿蒙）
- **2A. 华为 HarmonyOS 2–4 / EMUI（AOSP 双框架兼容版）**
  - **支持等级**：**`有限支持`**
  - **底层版本实情**：HarmonyOS 2.0（EMUI 12）基于 **Android 10（API 29）**；HarmonyOS 3.0–4.2（EMUI 13–14.2）存在按机型分化——Mate 60（4.0）/ Pura 70（4.2）等较新机型 `SDK_INT=31`（**Android 12**），而 P40/Mate 40 等老麒麟平台升级至 HarmonyOS 3/4 后多仍停留在 **Android 10（API 29）**。
  - **激活路径（核心限制）**：HarmonyOS 2.0 完全无原生无线调试；即便在基于 Android 12 的 HarmonyOS 3/4/4.2 机型上，华为也**普遍隐藏或移除了「无线调试 → 使用配对码配对设备」入口**。因此多数华为 HarmonyOS 2–4 用户无法纯本机无线激活，需改用电脑 Chrome/Edge **WebUSB 一键激活**或 `adb tcpip 5555`（重启后需重做）。
  - **9 轴表现与必做设置**：
    - 必须在 `设置 → 系统和更新 → 开发人员选项` 开启 **`USB 调试`** 与 **`仅充电模式下允许 ADB 调试`**（插线识别失败时在通知栏切换 USB 用途为「传输文件」），否则拔线或默认充电模式下 ADB 会被切断。
    - 华为 `PowerGenie` 杀后台极严，必须到 `设置 → 应用和服务 → 应用启动管理 → NIO Cast` 关闭自动管理并改为**手动管理**（全选允许自启动、关联启动、后台活动）+ 最近任务加锁。
    - 侧载/应用内自更新需在 `设置 → 系统和更新 → 纯净模式` 关闭「增强防护」或单次输入锁屏密码放行。
    - 停留在 Android 10 的机型内录音频（`REMOTE_SUBMIX`）与多虚拟屏标志受系统版本限制。
- **2B. 华为 HarmonyOS NEXT（HarmonyOS 5.0+ 纯血鸿蒙）**
  - **支持等级**：**`不支持`**
  - **技术依据**：HarmonyOS NEXT 5.0+ 彻底剥离 AOSP 代码、ART 运行时与 `adbd` 调试协议，全面转向鸿蒙微内核、ArkTS/ArkUI 原生 `.hap` 应用与 `hdc`（HarmonyOS Device Connector）。标准 Android `.apk` 无法原生安装，且 `app_process`、`DisplayManagerGlobal`、`InputManagerGlobal`、`SurfaceControl`、`REMOTE_SUBMIX` 在宿主机层面完全不存在。
  - **为什么「卓易通」/「出境易」兼容容器也无法使用**：此类过渡容器本质是在独立鸿蒙沙箱内挂载精简 Android 系统镜像（如 `anco_hmos.img`）并通过受限 IPC 桥接绘制普通 App 界面。沙箱严格隔离了宿主机权限，**不暴露宿主机 UID-2000 ADB `app_process`、无法采集宿主机屏幕或原生 `.hap` 应用、无法向宿主机注入触控、也无法捕获宿主机全局内录音频**。因此在用户手册与 README 中必须明确向车主说明纯血鸿蒙不支持，避免误装踩坑。

##### 生态 3：荣耀（MagicOS 7–9）
- **支持等级**：**`需额外设置`**
- **与华为的核心差异**：荣耀独立后完整保留上游 AOSP 路线（**MagicOS 7 = Android 13，MagicOS 8 = Android 14，MagicOS 9 = Android 15**），**保留标准 Android 11+「无线调试 → 使用配对码配对设备」入口**，可直接免电脑无线激活！
- **9 轴表现与必做设置**：
  - 继承了华为系开发者选项中的 **`仅充电模式下允许 ADB 调试`** 开关：走有线/WebUSB 激活或排错时必须开启。
  - `设置 → 应用 → 应用启动管理 → NIO Cast → 手动管理`（全选允许自启动/关联启动/后台活动）+ 最近任务加锁。
  - APK 安装/自更新如遇拦截，需在 `设置 → 系统和更新 → 纯净模式`（注意区分 MagicOS 9 的「状态栏纯净模式」）中放行外部来源应用。
  - MagicOS 8（Android 14）/ MagicOS 9（Android 15）上的物理熄屏受 Android 14+ `DisplayControl` 限制。

##### 生态 4：OPPO / 一加 / 真我（ColorOS 12–15 / Realme UI / OxygenOS）
- **支持等级**：**`需额外设置`**
- **激活路径**：Android 11+ 完整支持无线调试免线激活。
- **9 轴表现与必做设置**：
  - **触控注入（轴 2，最大卡点）**：必须滑到 `设置 → 其他设置 → 开发者选项` 最底部开启 **`禁止权限监控`（`Disable permission monitoring`）**（部分 ColorOS 13–15 版本同时有 `USB 调试（安全设置）`，一并开启），否则所有虚拟屏触控和粘贴操作均被拦截。
  - **10 分钟 USB 调试空闲超时**：国内版 ColorOS 存在约 10 分钟空闲自动关闭 USB 调试/回退仅充电的安全机制；但对本项目而言，一旦 `CastDaemon` 通过 `setsid` 启动后仅走本机 `127.0.0.1:27183`，**脱离 USB 与无线调试仍可正常投屏**（不会因 10 分钟 USB 超时中断正在进行的投屏）。
  - **墓碑冻结与保活（轴 7）**：ColorOS 13–15 深度启用 `cached_apps_freezer` 墓碑机制，必须配置 `应用信息 → 耗电管理（电池）→ 允许完全后台行为 / 允许后台活动` + `允许自启动` + `允许关联启动` + 最近任务卡片加锁。
  - **应用列表与海内外差异**：国内 ColorOS 需放行 **`读取应用列表`** 权限；海外一加 **OxygenOS** 侧载与 10 分钟 USB 超时限制较轻、无 OPPO 账号验证，但同样必须开启 `Disable permission monitoring` 和电池 `Unrestricted`。

##### 生态 5：vivo / iQOO（OriginOS 3–5 / FuntouchOS）
- **支持等级**：**`需额外设置`**
- **激活路径**：支持无线调试免线激活，但需特别注意通知与后台联网权限。
- **9 轴表现与必做设置**：
  - **触控注入（轴 2）**：必须在 `设置 → 系统管理 → 开发者选项` 开启 **`USB 调试（安全设置）`** / **`USB 模拟点击`**（部分 OriginOS 版本需登录 vivo 账号并联网验证；若页面存在「禁止权限监控」一并开启）。有线 WebUSB 激活时需将 USB 用途切换为「传输文件」。
  - **无线配对通知与 mDNS（轴 1）**：OriginOS 常折叠横幅通知或限制后台 Wi-Fi 联网，易导致配对通知无输入框或 mDNS 搜索超时。建议开启 **悬浮/横幅通知 + 锁屏通知**、在「联网控制」中放行后台 Wi-Fi，或直接使用分屏手动填写端口与配对码。
  - **后台保活（轴 7）**：vivo iManager 查杀严格，必须在 `应用信息 → 电池` 开启 **`允许后台高耗电`** + **`自启动`** + 最近任务下拉加锁。

##### 生态 6：三星（One UI 5–7，Android 13–15）
- **支持等级**：**`需额外设置`**
- **激活路径**：原生支持 Android 11+ 无线调试，但在 One UI 6/7 上存在高优先级前置开关。
- **9 轴表现与必做设置**：
  - **One UI 6/7 必关 `自动拦截程序`（Auto Blocker）**：自 One UI 6 引入并在 One UI 6.1.1/7 新机默认开启的 **`设置 → 安全和隐私 → 自动拦截程序`** 会同时阻断未授权来源 APK 侧载与 USB ADB 命令！安装或调试前必须先将其关闭。
  - **触控与 Knox（轴 2）**：消费级 Galaxy 机型遵循 AOSP 标准，触控反控**开箱即用**（无需额外安全点击开关）；但企业 MDM/Knox 托管设备可能由策略禁用 USB 调试或截屏。
  - **休眠 / 深度休眠列表（轴 7）**：除 `设置 → 应用程序 → NIO Cast → 电池 → 不受限制` 外，还必须进入 `设置 → 电池 → 后台使用限制`，将其移出 **`休眠应用程序` / `深度休眠应用程序`** 并加入 **`从不自动休眠的应用程序`**。
  - **多屏与熄屏注意（轴 3/4）**：投屏时勿同时开启 **Samsung DeX**，避免虚拟屏焦点/DPI 冲突；One UI 6（Android 14）/ One UI 7（Android 15）物理熄屏受 `DisplayControl`/Knox 限制。

##### 生态 7：Google Pixel / 摩托罗拉 / Nothing / 类原生 AOSP（Android 11–16）
- **支持等级**：**`完整支持`**（Android 11–15）；Android 16 见 3.3 节（`有限支持`）。
- **激活路径**：最纯净的 AOSP 无线调试体验，通知栏 `RemoteInput` 内联回复一次通过，零 OEM 触控拦截。
- **9 轴表现与必做设置**：
  - **Android 12+ Phantom Process Killer（轴 7）**：AOSP `PhantomProcessList` 默认**全局**限制最多 32 个由普通应用 UID（`>= FIRST_APPLICATION_UID`）派生的后台子进程；`CastDaemon` 运行于 `SHELL_UID (2000)`，本身不在标准 AOSP 幽灵进程清理范围内（真正风险来自 LMKD、OEM 守护或 `adbd` 重启，详见 `docs/research/11-activation-methods-comparison.md` §3.3 A）。不过 Android 14+ 在 `设置 → 系统 → 开发者选项` 提供原生开关 **`停用子进程限制`（`Disable child process restrictions`）**，仍可作为无害防御性开关配合电池 `不受限制` 一并开启（防范部分定制 ROM 扩展进程树查杀；注意关闭开发者选项会重置该开关）。
  - **Android 13+ 受限设置（轴 8）**：若侧载后系统提示受限权限，可在 `应用信息 → 右上角 ⋮ → 允许受限设置` 放行（本项目不使用无障碍服务，摩擦极低）。
  - **16KB 页大小就绪（轴 9）**：`android/app/build.gradle.kts:147` 已采用 16KB 对齐的 `conscrypt-android:2.10.0`，兼容 Pixel 9 等 16KB 页设备。
  - **已知局限**：Android 14–15 因 `HiddenApi.kt:435` 未加载 `services.jar`，物理熄屏在原生 AOSP 上会失败；Android 16 需跟进上游 `VirtualDisplay`/音频安全变更。

##### 生态 8：魅族 / 努比亚（红魔）等国内分支（Flyme / MyOS / RedMagic OS）
- **支持等级**：**`需额外设置`**
- **魅族（Flyme 9–11 / Flyme AIOS）**：基于 AOSP Android 11–15，支持无线调试；需开启 `USB 调试` 及安全输入权限（`允许安全输入` / `USB 调试（安全设置）`），若触发调试拦截请临时关闭 **Flyme 支付保护**；在 `应用管理 → 后台管理` 设为 `允许后台运行` + 省电无限制 + 最近任务加锁。
- **努比亚 / 红魔（MyOS / RedMagic OS）**：基于 AOSP Android 11–15，支持无线调试；**NeoPower / 应用冻结 / 休眠优化** 与 **红魔游戏空间** 极易冻结后台或拦截输入，投屏前必须在电池管理中关闭 NIO Cast 的「应用冻结/休眠优化」、开启「允许后台运行」并锁定最近任务卡片。

---

### 3.3 Android 版本分层评估（Android 8–16）

| Android 版本 | API 级别 | 无线调试 (`_adb-tls-pairing._tcp`) | Opus `MediaCodec` (`audio/opus`) | `REMOTE_SUBMIX` 内录音频 | 多虚拟屏与 `FLAG_SECURE` | 物理熄屏 (`DisplayControl` / `SurfaceControl`) | `am stack list` / `move-stack` | 后台保活 / FGS / Phantom Process Killer | 版本支持评级 |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Android 8–9** | 26–28 | ❌ 无（仅 WebUSB/电脑 `5555`，重启失效） | ❌ **无标准内置编码器**（`AudioCaptureSession.kt:53` 大概率失败） | ⚠️ 受限/无 Opus 编码 | ⚠️ 仅旧版 6 参创建；无 `VirtualDisplayConfig`/`OWN_DISPLAY_GROUP`/`KEY_LOW_LATENCY` | ✅ `SurfaceControl` 通常可用 | ✅ 可用 | 无 PPK 限制 | **`有限支持`**（仅应急投画面，无免线激活、内录大概率不可用） |
| **Android 10** | 29 | ❌ 无（仅 WebUSB/电脑 `5555`，重启失效） | ✅ 首次官方内置（`c2.android.opus.encoder`） | ⚠️ 部分机型可用（上游 scrcpy 仅保证 11+） | ⚠️ 旧版 6 参创建；获 `KEY_MAX_FPS_TO_ENCODER`/`KEY_MAX_B_FRAMES=0` | ✅ `SurfaceControl` 通常可用 | ⚠️ 架构迁移期，多数可用 | 无 PPK 限制 | **`有限支持`**（需插线激活，部分机型内录/虚拟屏受限） |
| **Android 11** | 30 | ✅ **首次官方内置**（免电脑无线配对） | ✅ 完整支持 | ✅ 官方稳定支持（静音手机扬声器） | ✅ 获 `VirtualDisplayConfig.Builder` + `KEY_LOW_LATENCY=1` | ✅ `SurfaceControl` 可用 | ⚠️ 迁移期，部分受限 | 无 PPK 限制 | **`完整支持`**（免电脑无线激活最低推荐版本） |
| **Android 12–13** | 31–33 | ✅ 完整支持 | ✅ 完整支持 | ✅ 完整支持 | ✅ 完整 `TRUSTED \| ALWAYS_UNLOCKED \| OWN_DISPLAY_GROUP`；**`FLAG_SECURE` 银行/DRM 恒黑屏** | ✅ `SurfaceControl` 通常可用 | ❌ **AOSP 12+ 废弃/移除**（依赖 OEM 垫片，`am start --display` 仍可用） | 引入 **PPK**（全局 32 个普通应用子进程上限，`SHELL_UID 2000` 不在标准 AOSP 范围内）；A13 引入 `POST_NOTIFICATIONS` 与侧载「受限设置」 | **`完整支持`**（综合体验最佳黄金区间） |
| **Android 14** | 34 | ✅ 完整支持（`registerServiceInfoCallback`） | ✅ 完整支持 | ✅ 完整支持 | ✅ 移除 `SurfaceControl.createDisplay`（项目已走 `DisplayManager`）；`FLAG_SECURE` 黑屏 | ❌ **重大变更**：token 迁入 `services.jar` `DisplayControl`（`HiddenApi.kt:435` 未加载该 jar → 原生失败） | ❌ AOSP 已移除 | 开发者选项新增 **`停用子进程限制`**（无害防御性开关） | **`完整支持`**（原生/部分机型物理熄屏受限） |
| **Android 15** | 35 | ✅ 完整支持 | ✅ 完整支持 | ✅ 完整支持 | ✅ 完整支持（上游 `scrcpy v3.2` `#5908` 修复部分旋转边缘问题）；`FLAG_SECURE` 黑屏 | ❌ 同 Android 14（Google Issue `#303565669`，SELinux 收紧） | ❌ AOSP 已移除 | **`dataSync` FGS 24h 累计 6h 超时**（AOSP `ActiveServices.getTimeLimitedFgsType()` 对**组合包含 `dataSync`** 的 `CastForegroundService` 与纯 `dataSync` 的 `WirelessPairingService` 均生效；两者均未覆写 `onTimeout()`，超时触发致命 `RemoteServiceException`） | **`完整支持`**（同 Android 14，物理熄屏受限；须 P0 移除 `CastForegroundService` `dataSync`） |
| **Android 16** | 36 | ✅ 支持 | ✅ 支持 | ⚠️ 上游早期曾断裂（`scrcpy v3.2` `#5698` 修复） | ⚠️ **Pixel 安全更新曾破坏 `VirtualDisplay` / 启动崩溃**（`scrcpy v3.3.2` / `v3.3.3` 热修）；`FLAG_SECURE` 黑屏 | ❌ 高度受限 | ❌ 已移除 | 延续 PPK 与 FGS 6h 规则 | **`有限支持`**（项目当前 `compileSdk=35`，需跟进 Android 16 上游补丁并实机验证） |

---

### 3.4 与第 10 项用户手册的映射一致性对照表

为严格履行 `PROJECT.md § Interface Contracts` 的一致性契约，下表逐项验证本报告结论与 `web/index.html`（`#manual-modal`）及 `README.md` 的完全对应关系：

| 调研对象（本报告） | 支持等级 | `web/index.html` `#manual-modal` 对应位置 | `README.md` 对应位置 | 激活方式保真核验 |
| :--- | :--- | :--- | :--- | :--- |
| **Google Pixel / 摩托罗拉 / Nothing / 类原生 AOSP** | `完整支持` | Tab 4 概览表第 1 行 + 品牌卡片（含「停用子进程限制」与电池不受限制） | `### 3. 主流安卓机型与系统支持说明` 表第 1 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **小米 / 红米 / POCO（MIUI / HyperOS）** | `需额外设置` | Tab 4 概览表 + 品牌卡片（安全设置需 SIM+账号+联网、原生通知样式/分屏、读取应用列表、勿关系统优化） | 支持表第 2 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **荣耀（MagicOS 7–9）** | `需额外设置` | Tab 4 概览表 + 独立品牌卡片（与华为彻底拆分、无线调试 + 仅充电 ADB + 手动启动管理 + 纯净模式） | 支持表第 3 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **OPPO / 一加 / 真我（ColorOS / OxygenOS）** | `需额外设置` | Tab 4 概览表 + 品牌卡片（禁止权限监控、完全后台+加锁抗墓碑、读取应用列表、10 分钟 USB 超时与 OxygenOS 差异） | 支持表第 4 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **vivo / iQOO（OriginOS / FuntouchOS）** | `需额外设置` | Tab 4 概览表 + 品牌卡片（USB 安全设置/模拟点击、后台高耗电+锁卡、悬浮/锁屏通知与后台 Wi-Fi） | 支持表第 5 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **三星（One UI 5–7）** | `需额外设置` | Tab 4 概览表 + 品牌卡片（One UI 6/7 必关自动拦截程序、不受限制 + 移出休眠/深度休眠、勿同开 DeX） | 支持表第 6 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **魅族 / 努比亚（红魔）（Flyme / MyOS）** | `需额外设置` | Tab 4 概览表 + 品牌卡片（安全输入/支付保护、关闭应用冻结/NeoPower + 允许后台 + 加锁） | 支持表第 7 行 | 仅引导 `无线调试` / `WebUSB 5555` |
| **华为（HarmonyOS 2–4 / EMUI）** | `有限支持` | Tab 4 概览表 + 独立品牌卡片（优先 WebUSB/电脑 `5555` + 仅充电 ADB + 应用启动手动管理 + 纯净模式） | 支持表第 8 行 | 仅引导 `WebUSB / adb tcpip 5555`（有入口可用无线调试） |
| **华为（HarmonyOS NEXT 5.0+ 纯血鸿蒙）** | `不支持` | Tab 4 顶部 `.manual-callout.danger` 警示 + 概览表 + 独立标红卡片 + `#download-modal` 静态 `#download-compat-notice` 提示框（独立于 `refreshApkDownloadUI()` 动态刷新的 `#apk-status-desc`，运行时不会被覆盖；明确卓易通/出境易亦不可行） | 支持表第 9 行 + 版本注记 | 明确声明不支持，不提供虚假方案 |
| **Android 8–16 版本分层 & 常见排查** | 分层同步 | Tab 1 跨页跳转 + Tab 4 版本分层提示框 + Tab 5 FAQ Q3 同步标签名 & 新增 Q5（`FLAG_SECURE` / Android 8–9 音频 / 后台被杀恢复） | 版本分层注记 + `L18` 真实音频链路修正 | 100% 忠实于现网代码实现 |

---

## 4. 可执行建议 / 落地路线图（按 P0 / P1 / P2 优先级）

### 4.1 工程改进路线图

| 优先级 | 改进项 | 目标代码位置 | 具体方案与预期收益 |
| :---: | :--- | :--- | :--- |
| **P0** | **1. 安全修复 `probeActivation()` `BOOT_COUNT` 假阳性与端口缓存兜底（联动 `CastDaemon` 改造）** | `PrivilegeManager.kt:85–107, 179–187`<br>`CastDaemon.kt:60, 64–158`<br>`CastForegroundService.kt:319, 350, 403` | ⚠️ **严禁**在未改造 `CastDaemon.handleClient()`（`CastDaemon.kt:64–158`）前直接做裸 TCP `isPortListening("127.0.0.1", 27183, ...)` 探活：现网 `handleClient()` 在读包前会立刻触发 `L129` `audioCapture.start()` 短暂劫持外放音频，并在 EOF `finally` 时触发 `L153` `HiddenApi.setPhysicalScreenPower(true)` 误亮已熄屏手机，且在投屏期间探活会在内核 `backlog = 5`（`L60`）队列遗留僵尸连接。正确方案必须与 `docs/research/11-activation-methods-comparison.md` §4 联动：① 先改造 `CastDaemon.handleClient()` 延迟音频/屏幕初始化并提供轻量鉴权/`PING` 探针；② 当 `CastForegroundService` 已持有活跃 `daemonSocket` 时直接短路返回就绪；③ 无线探活失败时先回落检查 `127.0.0.1:5555`（`PrivilegeManager.kt:100` `isTcpip5555Listening()`），均不可达再回报「后台守护进程已被系统清理，请重新激活」；④ 同步在 `ensureDaemonAndConnect()` 中补齐 `KEY_LAST_CONNECT_PORT` 缓存回退。 |
| **P0** | **2. 修复 Android 14–16 `DisplayControl` 加载并回传熄屏结果** | `HiddenApi.kt:411–454`<br>`CastDaemon.kt:228–231`<br>`web/src/main.ts:1544` | 反射 `com.android.server.display.DisplayControl` 前，通过 `PathClassLoader` / `ClassLoaderFactory` 加载 `/system/framework/services.jar`（参考上游 shell 工具做法）；并将 `setPhysicalScreenPower()` 的布尔结果通过控制通道回传网页端，在受限机型上展示真实 Toast（「当前系统不支持熄屏投屏」）而非静默无反应。 |
| **P0** | **3. 移除 `CastForegroundService` 的 `dataSync` 类型并为双服务补齐 `onTimeout()`（防 Android 15 6h 崩溃）** | `AndroidManifest.xml:38, 43`<br>`CastForegroundService.kt:144–145`<br>`WirelessPairingService.kt` | Android 15（`targetSdk=35`）对任何组合包含 `dataSync` 的前台服务均施加 24 小时累计 6 小时运行时长上限，未覆写 `Service.onTimeout(int, int)` 时超时直接触发致命 `RemoteServiceException`。应从 `CastForegroundService` 移除 `dataSync` 仅保留 `mediaPlayback`，并为 `CastForegroundService` 与 `WirelessPairingService` 均防御性覆写 `onTimeout()` 主动 `stopSelf()`（详见 `docs/research/15-castvehicle-analysis.md` §3.3、§5.1）。 |
| **P1** | **4. 替换已废弃的 `am stack list` / `am display move-stack`** | `HiddenApi.kt:558–566` | 在 Android 12–16 上改用 `dumpsys activity recents`/`containers` 解析已有 `taskId` 并通过 `IActivityTaskManager.moveRootTaskToDisplay` 反射迁移，保留 `am start --display <id>` 为主启动路径，解决主屏已打开的单实例 App 无法自动切入车机虚拟屏的问题。 |
| **P1** | **5. 扩展 OEM 运行时检测并在车机网页端透出告警** | `PrivilegeManager.kt:234–249`<br>`MainActivity.kt:302–308`<br>`web/src/main.ts:712–753` | 协议层 `ActivationStatusPayload.xiaomiSecurityAdbInputEnabled`（`shared/src/protocol.ts:60`）已上传至网页端，只需在 `updatePhoneStatusCard()` 中渲染显眼提示横幅；并按 `Build.MANUFACTURER`/`Build.BRAND` 增加华为（检测缺失无线调试→直引 WebUSB）、OPPO（提示禁止权限监控）、vivo（提示 USB 模拟点击）、三星 API 34+（提示关闭自动拦截程序）的定向引导。 |
| **P2** | **6. Android 8–9 内录音频优雅降级提示** | `AudioCaptureSession.kt:48–62` | 检测 `Build.VERSION.SDK_INT < 29` 或 `MediaCodec` 创建失败，主动通知 App 与车机端显示「系统内录需 Android 10+，请切换手机/蓝牙播放」，消除无声困惑（如需强支持老机型再评估内置软件 Opus 编码库）。 |
| **P2** | **7. 可选防御：激活时提供子进程限制开关（原 P1 降级）** | `PrivilegeManager.kt:55–62` | `CastDaemon` 运行于 `SHELL_UID (2000)`，不受标准 AOSP `PhantomProcessList` 直接查杀（详见 `docs/research/11-activation-methods-comparison.md` §3.3 A）；该开关（`settings put global settings_enable_monitor_phantom_procs false` 或 `device_config put activity_manager max_phantom_processes 2147483647`）仅作为防范部分激进 ROM 扩展进程树策略的无害可选防御项，优先级低于 `probeActivation()` 真探活与 `readDaemonLoop()` 断链自愈。 |
| **P2** | **8. Android 16 上游安全变更跟进** | `android/app/build.gradle.kts` | 后续升级 `compileSdk`/`targetSdk` 至 36 时，对照 `Genymobile/scrcpy` v3.2（`#5698` 音频）与 v3.3.2/v3.3.3（`VirtualDisplay` 安全变更）开展实机回归。 |

### 4.2 专题延伸：国产 OEM 后台保活与锁屏存活机制分析（对比 `castvehicle`）

在用户手册实测反馈中，许多国产安卓机型（HyperOS 神隐模式、ColorOS 墓碑 `cached_apps_freezer`、OriginOS 后台高耗电、HarmonyOS/MagicOS `PowerGenie`）要求将 NIO Cast 省电策略设为「无限制」才能在锁屏/息屏后持续稳定投屏。对照当前代码实现，根因在于两层架构叠加：

1. **空转 `MediaSession` 无法欺骗现代国产 OEM 锁屏冻结引擎**：`CastForegroundService.kt:282–291` 虽然创建了处于 `PlaybackState.STATE_PLAYING` 状态的 `MediaSession` 并申请了 `PARTIAL_WAKE_LOCK`（`L256–259`）与 `WIFI_MODE_FULL_LOW_LATENCY`（`L267–276`），但**App 进程内并没有真正持续输出的音频流（`AudioTrack`）或系统豁免的导航/VoIP/无障碍/投影会话锚点**。现代国产 ROM 的冻结器（如 ColorOS 墓碑、HyperOS 神隐）在锁屏后数分钟会核查进程的真实音频焦点、硬件播放状态或系统级白名单；仅声明 `mediaPlayback` 前台服务 + 静态 `MediaSession` 状态而无真实音频管线输出时，App 进程仍可能被限速、冻结网络或查杀。
2. **核心 WebRTC 传输栈驻留在普通 App UID 而非 UID-2000 守护进程**：当前架构中，`CastDaemon`（UID 2000）仅负责编码与采集，而信令（`SignalingClient`）与 WebRTC 媒体发送（`WebRtcCastManager`）均运行在普通 App 进程（`CastForegroundService`）中。一旦 OEM 冻结 App 进程（哪怕 `CastDaemon` 仍存活），WebRTC 发送心跳与数据包即刻停摆，表现为锁屏后画面卡死或断连。
3. **后续架构研究方向（交叉引用 M5）**：如果希望未来减少用户手动设置「省电策略无限制」的门槛，可评估在 App 端引入**极低功耗真实音频播放锚点**（例如静音/超低幅值 `AudioTrack` 绑定 `MediaSession`，类似网页端用极低音 WAV 维持方向盘焦点的思路），或进一步评估将核心保活/局域网传输下沉至系统级豁免通道的利弊。关于竞品 `castvehicle` 在不设置「无限制」省电策略的情况下如何在锁屏后保持存活的详细逆向与机制对比，请参阅专题报告 **`docs/research/15-castvehicle-analysis.md`**。

---

## 5. 参考依据与局限说明

### 5.1 仓库代码核验依据
- 激活与权限：`android/app/src/main/java/com/niocast/privilege/{PrivilegeManager.kt,LocalAdbClient.kt,WirelessAdbMdns.kt}`、`android/app/src/main/java/com/niocast/service/WirelessPairingService.kt`
- 虚拟屏、熄屏、注入与内录：`android/app/src/main/java/com/niocast/daemon/{HiddenApi.kt,VirtualDisplaySession.kt,CastDaemon.kt,AudioCaptureSession.kt}`
- 传输、保活与打包：`android/app/src/main/java/com/niocast/service/CastForegroundService.kt`、`android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt`、`android/app/src/main/java/com/niocast/apps/AppCatalogManager.kt`、`android/app/src/main/java/com/niocast/update/AppUpdateManager.kt`、`android/app/src/main/java/com/niocast/ui/MainActivity.kt`、`android/app/src/main/AndroidManifest.xml`、`android/app/build.gradle.kts`
- 网页端手册与播放：`web/index.html`、`web/src/styles/main.css`、`web/src/main.ts`、`web/src/core/audioPlayer.ts`、`shared/src/protocol.ts`、`README.md`

### 5.2 外部权威参考来源
- **Genymobile / scrcpy 官方文档与 Release Notes**：FAQ（小米 `USB debugging (Security settings)` / `INJECT_EVENTS`、ColorOS `Disable permission monitoring`、三星 `setDisplayPowerMode`）、Releases `v3.0` / `v3.2`（`#5908` Android 15 旋转、`#5698` Android 16 音频）/ `v3.3.2` / `v3.3.3`（Android 16 `VirtualDisplay` 安全补丁），`https://github.com/Genymobile/scrcpy`
- **Shizuku 官方配置与 OEM FAQ**：MIUI/HyperOS 通知样式与安全设置、ColorOS 禁止权限监控、vivo 模拟点击、华为/荣耀 PowerGenie 应用启动管理、魅族 Flyme 支付保护，`https://shizuku.rikka.app/guide/setup/`
- **Android Developer 官方文档**：
  - Wireless Debugging（API 30+ `_adb-tls-pairing._tcp`）：`https://developer.android.com/tools/adb#wireless`
  - Supported Media Formats（`audio/opus` `MediaCodec` 编码器自 Android 10 API 29 引入）：`https://developer.android.com/media/platform/supported-formats`
  - Foreground Service Timeout（Android 15 `dataSync` 6 小时累计上限）：`https://developer.android.com/develop/background-work/services/fgs/timeout`
- **Google Issue Tracker `#303565669`**：Android 14+ `DisplayControl` 迁入 `services.jar` 及 `setDisplayPowerMode` 受限追踪
- **HarmonyOS 架构与版本演进资料**：HarmonyOS 2.0–4.2 AOSP（Android 10 / 12）双框架兼容层 vs HarmonyOS NEXT 5.0+ 纯血鸿蒙（非 AOSP、`hdc`、`anco_hmos.img` 容器沙箱隔离）

### 5.3 局限与边界说明
1. **无物理多品牌机群实测**：本报告基于项目真实代码逐行核验 + 上游权威开源项目（`scrcpy`、`Shizuku`）与 Android 官方文档综合推导，未在所有 8 大品牌真机上做自动化实测。
2. **子版本菜单文案微调**：同一品牌在不同小版本或国行/海外 ROM 间，个别设置项名称可能存在细微措辞差异（例如「耗电管理」与「电池」、「允许完全后台行为」与「不限制后台耗电」），用户手册中已尽量保留核心关键词。
3. **华为 HarmonyOS 3/4 机型分化**：部分旧芯片机型升级 HarmonyOS 3/4 后仍停留在 Android 10 内核，新旗舰为 Android 12 内核，且各机型是否隐藏无线调试菜单并不统一，因此用户手册统一建议“无无线配对入口时直接改用 WebUSB / `adb tcpip 5555`”。
4. **Android 16 持续演进**：Android 16 QPR 安全更新仍在高频调整 `VirtualDisplay` 与隐藏 API 策略，在项目升级 `compileSdk=36` 并完成真机验证前，保持 Android 16 为「有限支持」是最稳妥的保守分级。
