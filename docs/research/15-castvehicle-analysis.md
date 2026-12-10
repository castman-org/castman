# 竞品 `castvehicle`（网页+APK）实证架构剖析、车机热点 LAN 投屏、免“无限制”锁屏保活与性能对比调研

> **调研编号**：R6（第 15 项）+ 2026-12-10 两次补充输入（免“省电策略无限制”锁屏保活追问 + 官网 `https://www.castvehicle.com/` 与公开 APK 实证剖析）
> **目标受众**：`android-screen-cast`（NIO Cast）项目开发者
> **对照基线**：
> - **本项目**：`/Users/wnli/Projects/android-screen-cast`（`com.niocast.cloud`，`minSdk = 26`，`targetSdk = 35`）
> - **竞品实证样本**：`https://www.castvehicle.com/`（“投屏中控”，生产前端 `assets/main-DFfnLUAl.js` + `assets/webusbActivate-CiJ_J9YP.js`）及官网 `/api/app/latest` 公开分发的 `app-release.apk`（`com.tpzk.mobile`，`versionName = "3.2"`，`versionCode = 25`，`minSdk = 26`，`targetSdk = 29`，`SHA-256: 1587277479ff0a301b55f0ed665a8fb1424d1a33ab447f4ccb13d431c4e824da`）
> **证据分级声明**：本报告严格区分三类陈述，并恪守良性架构分析与百度加固合规边界（不脱壳、不挖掘漏洞、不绕过付费墙）：
> - **`[实证事实]`**：直接来自 `https://www.castvehicle.com/` 公开前端代码、`aapt2` 解析的 `AndroidManifest.xml`/资源字符串、未加密顶层 `classes.dex`/`.so` 清单，以及 `dexdump -d` 完整反汇编的未加密 `assets/scrcpy-server.jar`（176 类）。
> - **`[Code-Verified Fact]`**：直接逐行核验自 `/Users/wnli/Projects/android-screen-cast` 仓库源码的文件路径、行号与符号。
> - **`[受限于百度加固未直接观测]`**：位于 `com.sagittarius.v6.StubApplication` / `assets/baiduprotect*.jar` 壳内的 App 进程业务类（`com.wq.phonewebrtc.*`）未做脱壳处理，涉及部分一律透明标明边界，绝不臆测。

---

## 1. 核心结论（TL;DR）

### 1.1 产品身份与架构渊源 `[实证事实]` `[Code-Verified Fact]`
- **`castvehicle` 真实身份**：官网 `https://www.castvehicle.com/`（页面标题“投屏中控”，内部工程名 `WebVehicle`，MediaSession 专辑字段 `"恒创联众"`，微信公众号 `tpzk_live`），Android 包名 **`com.tpzk.mobile`**（v3.2，`versionCode = 25`，`minSdk = 26`，**`targetSdk = 29`**），采用免费 1 路并发 + VIP 解锁 3 路并发（爱发电付费）的商业模式。
- **高度同源的前端与协议基因**：两项目共享几乎完全一致的底层协议与前端基因——完全相同的 `0xAA 0x55` 内层包头与 11 字节 `0xFB` 外层分片、`videoChannel`（`ordered=false, maxRetransmits=0`）、WebCodecs `avc1.640029` 硬件解码与 `decodeQueueSize > 5` 非 IDR 追帧丢弃、面向蔚来/Linux 车机的 40 Hz 极低音（`12/32767 ≈ -69 dBFS`）WAV `#mediaAnchor` 方向盘 MediaSession 锚点、一致的控制命令字体系（含 `AV_BACKPRESSURE_STATS`），甚至本项目 `CastForegroundService.kt:73` 仍保留 `CHANNEL_ID = "cast_vehicle_cloud"`。
- **四大决定性架构分化**：尽管协议同源，`castvehicle` v3.2 与当前 `android-screen-cast` 在以下 4 处走了截然不同的工程路线，直接决定了车机热点 LAN 稳定性、锁屏保活体验与音视频流畅度差异：
  1. **UID-2000 系统级保活**：通过未加密守护进程 `assets/scrcpy-server.jar` 直接调用隐藏 Binder `IDeviceIdleController.addPowerSaveWhitelistApp()`（同时加白 App 与 `com.android.shell`）及 `IPowerManager.acquireWakeLock(..., FULL_WAKE_LOCK [0x1a])`，叠加 `targetSdk = 29`。
  2. **Binder `Surface` 零拷贝视频 IPC**：通过 `ScrcpyProvider` 跨进程传递 `Surface`，UID-2000 `OpenGLControler` 直接 GPU 渲染到 App 编码器输入 Surface，规避本项目 `127.0.0.1:27183` 回环 TCP 与手机侧 3 次全帧校验拷贝。
  3. **原生 WebRTC `AudioTrack`（NetEQ）音频链路**：UID-2000 采集 48 kHz 立体声 `REMOTE_SUBMIX` PCM（含 OPPO 家族兼容与 `isAllZero()` 静音门控）经 Binder 送入 App 侧原生 WebRTC `AudioTrack`（SRTP/Opus），浏览器端 `<audio id="phoneAudio">` 直接获得 Chromium **NetEQ 自适应抖动缓冲与 PLC 丢包隐藏**（而非本项目 `audioChannel` DataChannel + 手写 40 ms 固定缓冲 `OpusAudioPlayer`）。
  4. **纯 `typ host` 零 TURN 局域网策略**：前端零 TURN 服务器配置 + 严格丢弃所有非 `typ host` 候选 + 无 2.5 s 截断的 `getUserMedia({ audio: true })` mDNS 解掩码，彻底消灭云端 TURN 抢跑；代价是跨网/4G 完全不可用（触发 `cmd.networkMismatch`）。

### 1.2 “手机连接车机热点”实现本地 LAN 投屏的实证机制 `[实证事实]`
- **根本辟谣：手机端没有任何本地 HTTP / WebSocket 服务端！** 顶层未加密 `classes.dex` 与原生 `.so` 中不含 NanoHTTPD、Ktor、Netty、Java-WebSocket 等任何本地 Web 服务端库；前端 `main-DFfnLUAl.js` 亦不存在跳转到 `http://<phone-ip>:<port>` 或直连 `ws://`/`wss://` 本地 IP 的逻辑。
- **真实工作机制（云端 Socket.IO 信令 + 零 TURN 严格 `typ host` WebRTC）**：
  1. 信令走公网 Socket.IO WSS（`https://castvehicle.com/socket.io`）；
  2. 前端 `RTCPeerConnection` 配置 **`iceServers: [{ urls: "stun:stun.l.google.com:19302" }]`（零 TURN）**、`iceCandidatePoolSize: 10`；
  3. 收到手机 Offer 后，在 `createAnswer()` 前调用 `ra()` 执行 `await navigator.mediaDevices.getUserMedia({ audio: true })` 并立即 `stop()` 音轨（**无 2.5 s 人为超时截断**），将 Chromium 默认掩码的 `*.local` mDNS 候选还原为车机热点接口的真实私网 IPv4；
  4. `hs()` **严格过滤并丢弃一切不含 `"typ host"` 的候选**（`srflx`/`relay` 全部丢弃），强制只走 `host ↔ host` 本地直连；同时 APK 清单声明了 `CHANGE_NETWORK_STATE` 与 `CHANGE_WIFI_MULTICAST_STATE`（本项目 `AndroidManifest.xml:4-16` 均缺失）。
- **为什么车机热点能直连，而本项目在同一拓扑下却频频回退 TURN？**
  - 在“手机连接车机热点”拓扑中，**车机本身就是热点 AP 宿主机/网关**，而非另一个受 AP 客户端隔离约束的 STA 客户端，因此 `host ↔ host` LAN UDP 天然可达。
  - **关键纠偏**：本项目 `android-screen-cast` **其实早已实现了相同的 `getUserMedia({ audio: true })` mDNS 解掩码**（`web/src/core/webrtc.ts:667-732`、`web/src/main.ts:1670-1673`）！真正导致本项目退回 TURN 的根因在于：(a) `unmaskLocalIpCandidates` 硬设 **`2_500 ms` 截断超时**且超时后将 `localIpUnmaskAttempted` 永久置为 `true`（车机弹窗稍慢即失效）；(b) 双端同时以 `iceTransportPolicy: "all"` **无延迟并行注入 Cloudflare TURN**（缺少 Host-First 等待保护窗），一旦 LAN 探测稍慢几百毫秒，Cloudflare TURN 立即抢先赢得 ICE 提名；(c) Android 端缺少 `CHANGE_NETWORK_STATE` 与 `CHANGE_WIFI_MULTICAST_STATE` 及双网热点接口协同。

### 1.3 免手动“省电策略无限制”锁屏保活的实证机制 `[实证事实]`
- **先排除非实证猜测**：经 `aapt2` 核验 `com.tpzk.mobile` 完整 `AndroidManifest.xml`，**不存在** `VpnService`、`AccessibilityService`、`MediaProjection`、`NotificationListenerService`、`location` FGS 或 1px 透明保活 Activity。
- **四大实证保活支柱**：
  1. **UID-2000 静默写入系统 Doze 白名单（核心杀手锏）**：未加密 `assets/scrcpy-server.jar` 中的 `DeviceIdleController.java:23–43` 与 `CarlifeScrcpy.java:165–169` 通过隐藏 Binder `ServiceManager.getService("deviceidle", "android.os.IDeviceIdleController")` 反射调用 **`IDeviceIdleController.addPowerSaveWhitelistApp()`**，自动将 **`com.tpzk.mobile`** 与 **`com.android.shell`** 双双加入系统省电白名单（等效免手动弹窗执行 `dumpsys deviceidle whitelist +<pkg>`）。
  2. **UID-2000 级 `FULL_WAKE_LOCK` + HAL 层独立熄屏**：`PowerManager.java:59–90` 与 `CarlifeScrcpy.java:236, 525` 以 **`com.android.shell`** 身份调用 `IPowerManager.acquireWakeLock(..., 26 [FULL_WAKE_LOCK / 0x1a], "carlife", "com.android.shell", ...)` 持锁防系统进入 Doze/冻结，同时通过 `SurfaceControl.setDisplayPowerMode(POWER_MODE_OFF = 0)` 在显示 HAL 层关闭物理屏幕面板。
  3. **`targetSdkVersion = 29` 历史豁免**：规避了 Android 12+ 后台启动 FGS 限制与 Android 15（`targetSdk = 35`）对 `dataSync` 前台服务的 6 小时强制超时限制（其 `CastForegroundService` 仅声明 `foregroundServiceType=0x1` `dataSync`）。
  4. **跨进程 Binder 绑定 + 活跃原生 WebRTC 音频流**：UID-2000 守护进程经 `content://com.scrcpy.bridge/interface`（`ScrcpyProvider`）建立 `IBinder.linkToDeath` 关联，叠加 App 进程内活跃的原生 WebRTC `AudioTrack`（`org.webrtc.audio` / `org.webrtc.voiceengine`）。
- **国产激进 ROM 仍有天花板（实证证据）**：APK 资源字符串 `res_strings.txt #546/#552`（`"点我打开「应用启动管理」"` / `"关闭自动管理后打开「允许后台活动」"`）与前端 `$c` 10 品牌表、FAQ #1（含小米 `"省电策略 → 无限制"` 及 `cmd.openPhoneSetting` 远程跳转）证实：面对小米 `MILLET`、OPPO `HANS`、vivo `RMS` 等独立于 AOSP `deviceidle` 的厂商私有墓碑冻结器，`castvehicle` 依然保留了“允许后台活动 / 无限制”作为断线排障兜底。

### 1.4 性能对比与最值得借鉴的 P0/P1/P2 改造项
- **无需照搬的代价**：**切勿**为了保活将本项目 `targetSdk` 从 `35` 降回 `29`，也**切勿**删除 Cloudflare/自建国内 TURN 退化为纯 LAN（本项目公网 4G/5G 穿透与 3 路全免费是核心护城河）。
- **P0 最高 ROI 立即可落（零合规副作用）**：
  1. 在 `CastDaemon` 中引入 UID-2000 **`IDeviceIdleController.addPowerSaveWhitelistApp("com.niocast.cloud")` + `"com.android.shell"`**（`runCatching` 兜底）及 **UID-2000 `IPowerManager.acquireWakeLock`**（投屏期持有、断开释放），在保持 `targetSdk = 35` 前提下直接补齐锁屏保活核心能力；同时从 `AndroidManifest.xml:38` 与 `CastForegroundService.kt:144-145` **移除 `dataSync`**（避免本项目因未重写 `Service.onTimeout()` 在 Android 15 累计 6 小时后触发致命 `RemoteServiceException` 崩溃）。
  2. WebRTC 新增 **1.5–2.0 s Host-First 延迟 TURN 窗**（前期仅放行 `host`/`prflx` 探测，超时再注入 TURN），改进 `unmaskLocalIpCandidates()` 避免 2.5 s 截断后永久锁死 `localIpUnmaskAttempted = true`，并在 Android 补齐 `CHANGE_NETWORK_STATE` / `CHANGE_WIFI_MULTICAST_STATE`（注意：若调用 `requestNetwork(TRANSPORT_WIFI)` 须省略 `NET_CAPABILITY_INTERNET` 且**严禁调用全局 `bindProcessToNetwork(wifi)`** 以免阻断公网信令）与 ICE-TCP `passive` 诊断可视。
- **P1（消除流畅度与 OEM 音频差距）**：解除 `VirtualDisplaySession.kt:29` 的 `maxFps` 30 fps 锁死、按槽拆分 `frameSeq`/`FrameReassembler` 消除 1.2–2.0 s 乱序冻结、显式设置 `KEY_BITRATE_MODE`、实现 `AV_BACKPRESSURE_STATS`；移植 `scrcpy` 的 **OPPO/OnePlus/realme `AudioRecord` 适配与 `isAllZero()` 静音门控**至 `AudioCaptureSession.kt`，并评估将系统音频迁回 **原生 WebRTC `AudioTrack`（NetEQ）**。
- **P2（中长期零拷贝演进）**：评估用 **Binder `Surface` 零拷贝**替代 `CastDaemon` → `CastForegroundService` 的回环 TCP + 手机侧 3 次校验拷贝。

---

## 2. 实证分析范围、采集证据与安全/加壳边界（Epistemic Integrity）

### 2.1 调研阶段演变与实证产物清单 `[实证事实]`

1. **第一阶段（公开搜索引擎盲检）**：在获得官网地址前，调研团队跨 Google/Vertex、15 个 TLD、5 类无服务器托管域、GitHub/Gitee、主流应用商店与中文新能源社区执行了 **81 组**检索（66 组广度 + 15 组技术协议，含 2 次 HTTP 429 瞬时限流已由等效查询补全），返回 **0 条**针对中文车机投屏工具 `castvehicle` 的有效收录（仅返回德国机场空侧车辆仿真软件 `CAST Vehicle` `arc.de`、酷宅 `eWeLink CAST`、`WebLink Cast` 等同名误报，已严格排除）。即便后续已知官网 `https://www.castvehicle.com/` 后追加 `site:www.castvehicle.com` 验证，搜索引擎仍无收录，说明该站点处于未收录/定向传播状态。
2. **第二阶段（官网与公开 APK 只读静态实证）**：依据用户提供的 `https://www.castvehicle.com/`，于 `2026-12-10T04:21Z–04:25Z` 通过只读 HTTP GET/HEAD 抓取了官网全部公开前端静态资源及 `/api/app/latest` 指向的公开 APK，在独立临时目录 `/tmp/teamwork_castvehicle_web` 与 `/tmp/teamwork_castvehicle_apk` 中使用本机 `curl`、`shasum`、`unzip`、`python3` 与 Android SDK `build-tools/36.0.0/{aapt2,dexdump}` 完成良性架构分析。**两处临时目录均已核验彻底删除（`CLEANUP_OK`），本项目工作树零污染。**

| 实证产物 | 获取地址 / 标识 | 实测元数据 |
|---|---|---|
| **官网首页与部署栈** | `https://www.castvehicle.com/`（HTTP 301 → `https://castvehicle.com/`） | `5,906 B`，`nginx/1.18.0 (Ubuntu)` + Express 后端 + Socket.IO v4.5.3，无 Service Worker / PWA manifest |
| **前端核心 Bundle** | `https://www.castvehicle.com/assets/main-DFfnLUAl.js` | `198,776 B`（Vite 打包，含完整 Socket.IO/WebRTC/WebCodecs/音频/UI/10 品牌引导逻辑） |
| **WebUSB 激活模块** | `https://www.castvehicle.com/assets/webusbActivate-CiJ_J9YP.js` | `68,892 B`（内置 `@yume-chan/adb` + `"Tango"` IndexedDB 密钥库，`setPort(5555)`） |
| **下载页与 AI 激活页** | `https://www.castvehicle.com/download.html`、`https://castvehicle.com/activate-ai` | `5,926 B` / `6,624 B`（公开声明“音视频流只通过局域网点对点传输，不经过服务器”） |
| **版本元数据 API** | `GET https://www.castvehicle.com/api/app/latest` | `latestVersionCode: 25`, `latestVersionName: "3.2"`, `apkUrl: "https://car-life.cdn.bcebos.com/dev/doc/app-release.apk"` |
| **公开 APK 包体** | `https://car-life.cdn.bcebos.com/dev/doc/app-release.apk` | `68,041,373 B`（~64.89 MiB），`package="com.tpzk.mobile"`，`SHA-256: 1587277479ff0a301b55f0ed665a8fb1424d1a33ab447f4ccb13d431c4e824da` |
| **未加密守护进程 JAR** | APK 内 `assets/scrcpy-server.jar` | `1,323,964 B`，标准未加密 DEX，含 **176 个非框架类**（基于 scrcpy 3.2 深度定制），已完整 `dexdump -d` 反汇编 |

### 2.2 已证实产物 vs 加固受限边界表（恪守百度加固合规边界）

| 分析层面 | 核验状态 | 直接可观测内容 | 边界与说明 |
|---|---|---|---|
| **前端全部 HTML / JS / CSS** | **100% 未加密直接核验** | `main-DFfnLUAl.js`、`webusbActivate-CiJ_J9YP.js`、`index.html`、`download.html`、`activate-ai` | 所有 WebRTC 配置、mDNS 解掩码、ICE 过滤、分片协议、WebCodecs 解码、音频 `<audio>` 与 `#mediaAnchor` 均已逐符号核实 |
| **APK 清单与资源字符串** | **100% 未加密直接核验** | `aapt2 dump badging / permissions / xmltree / strings` | 完整 SDK 版本（`min=26/target=29/compile=31`）、全部权限、全部 Service/Provider/Activity 组件与引导文案 |
| **APK 原生 `.so` 与顶层 `classes.dex`** | **100% 未加密直接核验** | `libjingle_peerconnection_so.so`（9.95 MB）、`libspake2.so`（30 KB）、`libbarhopper_v3.so`、`libbaiduprotect.so`；顶层 `classes.dex`（2.24 MB）含 `org.webrtc`（376 类）、`org.webrtc.audio`（25 类）、`org.webrtc.voiceengine`（17 类）及无本地 HTTP/WS 服务端库证据 | 直接证实原生 WebRTC 音频引擎存在、SPAKE2 无线调试库存在、本地 HTTP/WS 服务端库缺失 |
| **UID-2000 守护进程 `assets/scrcpy-server.jar`** | **100% 未加密直接核验** | `dexdump -d` 完整反汇编全部 176 类：`DeviceIdleController`、`PowerManager`、`CarlifeScrcpy`、`CarlifeServer`、`ScreenCapture`、`NewDisplayCapture`、`OpenGLControler`、`AgentAudioCapture`、`AudioDirectCapture`、`ActivityMonitor`、`Workarounds` | 直接证实 Doze 自动加白、UID-2000 `FULL_WAKE_LOCK`、Binder `Surface` 零拷贝、OPPO 音频兼容与静音门控 |
| **App 进程业务类 `com.wq.phonewebrtc.*`** | **`[受限于百度加固未直接观测]`** | 壳入口为 `com.sagittarius.v6.StubApplication` + `assets/baiduprotect{1,2}.jar` / `libbaiduprotect.so` | **恪守良性分析底线，严格未执行脱壳或破解**。因此 App 侧 `CastForegroundService` 内部代码、Android 侧 `RTCConfiguration`（如是否显式绑定 Wi-Fi/ICE-TCP）、App 侧 H.264 `MediaCodec` 具体码率/CBR/I 帧参数、以及 `networkMismatch` 判定源码均标注为未直接观测 |

### 2.3 GitHub `reverse-engineer-anything`（REA）技能核实说明 `[实证事实]`
用户提及的 GitHub REA 技能已核实位于 **`https://github.com/morluto/rea`**（MIT 许可，配套 `rea-agents` npm MCP 服务与 `.agents/skills/reverse-engineer-anything/SKILL.md`，社区指南 `https://reaguide.com`），采用“Decompile → Understand → Recreate”三阶段纪律并封装了 Node.js JS 静态分析、无头 JADX（APK）与 Ghidra/IDA/Hopper（原生库），其 `DISCLAIMER.md` 同样严格禁止破解 DRM/授权校验。由于本机未预装 `jadx`/`apktool` 但已安装 Android SDK `build-tools/36.0.0`，本次严格遵循 REA 的“硬证据与未观测项分离”原则，直接使用 `curl` + `aapt2` + `dexdump` + `unzip`/`python3` 完成了全部未加密产物的良性静态核验，并在 §5.2 提供了可一键复现的完整命令。

---

## 3. 基于本项目（`android-screen-cast`）代码的现状基线（`[Code-Verified Fact]`）

以下所有文件路径、行号与逻辑均直接逐行核验自 `/Users/wnli/Projects/android-screen-cast`。

### 3.1 网络建连与“手机连接车机热点”回退 TURN 的代码根因

| # | 精确代码位置与符号 | 核验到的现状实现 | 在“手机连车机热点”下导致回退 TURN 的直接原因 |
|---|---|---|---|
| **1** | `web/src/main.ts:1670-1673`；`web/src/core/webrtc.ts:565-567, 667-732`（`unmaskLocalIpCandidates`）；`WebRtcCastManager.kt:150`（`startOffer`） | **Android 始终是唯一的 WebRTC Offerer，Web 始终是 Answerer**。Web 端在点击“开始投屏”（向手机发送 `cmd: startOffer` 之前）或首次进入 `handleOffer` 且 `!localIpUnmaskAttempted` 时，调用 `unmaskLocalIpCandidates({ force: false, timeoutMs: 2_500 })` 尝试经 `getUserMedia({ audio: true })` 解除 `*.local` mDNS 掩码 | 本项目**其实已有 mDNS 解掩码机制**，但 `2_500 ms` 截断过短且触发后立即将 `localIpUnmaskAttempted = true`（`:679`）。若车机浏览器麦克风授权弹窗响应慢于 2.5 s 或被延后确认，当次会话即带着 `*.local` 候选继续协商且后续 `handleOffer` 不再重试 |
| **2** | `web/src/core/webrtc.ts:578-584, 739-754, 948-968`；`WebRtcCastManager.kt:177-204`；`WebRtcSessionPolicy.kt:84-102`；`worker/src/turn.ts:143-165` | 双端均配置 `iceTransportPolicy = "all"`、`iceCandidatePoolSize = 4/8`，**无任何 Host-First 延迟窗**，立即并行拉取并交换 Cloudflare Realtime TURN（UDP 3478/443 + TLS TCP 443）与全部 `host`/`srflx`/`relay` 候选（注：虽已将 `host + private prflx` 归类为 `host`，但 Web 发 Answer 前需额外等待 `unmask` ≤2.5 s + `iceCache.getOrFetch` ≤5 s） | 只要车机热点侧 LAN 连通性检查比公网 TURN 稍慢几百毫秒（或受 mDNS 未解掩码影响），高速分配出的 Cloudflare TURN `relay` 就会**抢先赢得 ICE 提名**，整场会话落入跨境中继 |
| **3** | `android/app/src/main/AndroidManifest.xml:4-16`；`CastForegroundService.kt:252-295`；`EdgeSignalingClient.kt:51-65` | 清单仅声明 `INTERNET`、`ACCESS_NETWORK_STATE`、`ACCESS_WIFI_STATE`，**缺少 `CHANGE_NETWORK_STATE` 与 `CHANGE_WIFI_MULTICAST_STATE`**；App 侧仅持有 `WIFI_MODE_FULL_LOW_LATENCY`，未使用 `ConnectivityManager.requestNetwork(TRANSPORT_WIFI)` 协同双网 | 手机连接车机热点（尤其热点无外网或触发“WLAN 助理/双网加速”切回蜂窝）时，缺乏针对无网热点的 `TRANSPORT_WIFI` 保活请求，且缺少多播状态权限辅助 mDNS 解析 |
| **4** | `CastDaemon.kt:35, 58-62`；`web/src/main.ts:795-810`；`worker/src/index.ts:14` | `CastDaemon` 仅绑定回环 `127.0.0.1:27183`，无面向 `wlan0` 的本地 HTTP/WS 服务；配对二维码载荷仅含 `{ v: 1, server: location.origin, roomId, code? }`，信令走公网 Cloudflare Workers + APAC DO | 初始配对强依赖公网（与 `castvehicle` 一致）；但建连成功后，`web/src/core/connectionPolicy.ts:25-82` 与 `WebRtcSessionPolicy.kt:123-155` 已实现数据面与信令解耦（提供 `12_000 ms` / `30_000 ms` 离线自愈窗口），这是本项目的一大正向优势 |

### 3.2 端到端媒体链路与 4 大性能瓶颈

1. **运行期 `maxFps` 永久锁死 30 fps + 未设 `KEY_BITRATE_MODE`**：`CastDaemon.kt:48` 默认 `currentMaxFps = 30`，`VirtualDisplaySession.kt:29, 259, 265` 将 `maxFps` 设为不可变 `private val` 并写入 `KEY_FRAME_RATE` 与 `KEY_MAX_FPS_TO_ENCODER`。运行期收到 Web ABR 下发 `BITRATE_CONTROL`（如 LAN 45 fps / 高清 60 fps）时，`CastDaemon.kt:232-244` 仅更新全局 `currentMaxFps` 供后续新建槽位使用，调用 `updateBitrate(bitrate, needIdr)` **从未动态调整已运行槽位帧率**；同时 `VirtualDisplaySession.kt:255-272` 未显式设置 `KEY_BITRATE_MODE`，依赖各 OEM 默认 VBR 易在画面突变时产生 IDR 峰值拥塞。
2. **回环 TCP 桥接与手机侧 3 次（端到端共 4 次）校验拷贝**：视频帧经 `CastDaemon`（`CastDaemon.kt:36, 101-124`，有界队列 `MAX_OUTBOUND_QUEUE = 28` + `encodeInnerPacket` 校验 #1）→ `127.0.0.1:27183` 回环 TCP → `CastForegroundService.kt:536-569`（`StreamParser` 验校 #2 + `copyOfRange`）→ `WebRtcCastManager.kt:55-56, 330-355`（再次 `encodeInnerPacket` 校验 #3 + 按 `MAX_FRAG_BYTES = 8_192` 切分 `0xFB` 分片，背压阈值 128 KB / 512 KB）→ Web 端 `web/src/core/webrtc.ts:793` / `shared/src/framing.ts:102`（验校 #4）。单帧需经历**手机侧 3 次（端到端共 4 次）全载荷逐字节校验和与多次 `ByteArray` 拷贝**。
3. **跨槽共享 `frameSeq`/`FrameReassembler` 放大微丢包/乱序为 1.2–2.0 s 冻结**：`WebRtcCastManager.kt:69` 所有 3 个槽位共享单一 `frameSeq`，Web 端 `web/src/core/webrtc.ts:96, 788-814` 共用单一 `FrameReassembler`（`shared/src/framing.ts:231-336`）。在 `videoChannel`（`ordered=false, maxRetransmits=0`）下，多屏并发或单分片 P 帧超车多分片帧会误报 `gap = true`，而 `SlotVideoDecoder.feed()`（`web/src/core/videoDecoder.ts:203-212, 304-310`）一旦遇到 `hasGap && !isIdr` 即清零 `hasKeyFrame` 并丢弃后续全部 P 帧，等待新 IDR（节流 `1_200 ms` 或等 2 s 周期 IDR），制造 1.2–2.0 s 冻结。（注：本项目 `web/src/core/videoDecoder.ts:197-200` **已具备** `decodeQueueSize > 5 && !isIdr` 追帧丢弃，以及 `web/src/core/mediaKey.ts:62-89` **已具备** 40 Hz WAV 方向盘 MediaSession 锚点。）
4. **零 rAF/抖动缓冲、无背压闭环与音频链路差异**：
   - `SlotVideoDecoder.handleFrame()`（`videoDecoder.ts:275-294`）同步直绘 `desynchronized: true` 2D `<canvas>`，无 `requestAnimationFrame` VSync 平滑缓冲；`shared/src/protocol.ts:37, 213-220` 定义的 `AV_BACKPRESSURE_STATS` 全仓尚未实现。
   - **音频链路与过时注释核验**：系统内录音频实测走 `AudioCaptureSession.kt:24-27, 48-56, 109-170`（UID-2000 `REMOTE_SUBMIX` 48 kHz 立体声 → `MediaCodec` `audio/opus` 96 kbps/20 ms）→ 无序 `audioChannel` DataChannel → `web/src/core/audioPlayer.ts:16-60, 183-193`（WebCodecs `AudioDecoder` + `AudioContext` 40 ms 固定缓冲，无 NetEQ PLC，且缺少 OPPO 家族 `AudioRecord` 适配与静音门控）。注：`README.md:18` 已更新同步该链路，但 **`WebRtcCastManager.kt:46` 与 `web/src/core/webrtc.ts:73` 两处类注释仍残留过时的 `"native WebRTC AudioTrack (Opus)"` 描述**（实际代码仅在获得 `RECORD_AUDIO` 权限时才附加麦克风 `AudioTrack`）。

### 3.3 锁屏保活与“省电策略无限制”强依赖的 4 大代码短板

| # | 代码位置与核验事实 `[Code-Verified Fact]` | 默认省电策略下锁屏易断线的根因 |
|---|---|---|
| **1** | **未在 UID-2000 守护进程调用系统 Doze 自动加白与 UID-2000 级唤醒锁**（`CastDaemon.kt:1-363`、`PrivilegeManager.kt:55-62`） | 本项目已手握 UID-2000 `app_process` 权限，却未像 `castvehicle` 那样调用 `IDeviceIdleController.addPowerSaveWhitelistApp()` 或 `IPowerManager.acquireWakeLock()`，完全依赖用户在 `MainActivity.kt:475-491` 手动点击跳转设置“省电策略「无限制」” |
| **2** | **空壳 `MediaSession` 无真实音频输出**（`CastForegroundService.kt:281-294`） | 仅置 `MediaSession` 为 `STATE_PLAYING`，App 进程内无任何活跃 `AudioTrack`/`MediaPlayer` 或正在播放/推流的原生 WebRTC 音频会话，无法触发小米 `MILLET`、OPPO `HANS`、vivo `RMS` 对 `AudioFlinger` 活跃流的冻结豁免 |
| **3** | **网络数据面留在普通 App UID（`com.niocast.cloud`, UID ≥ 10000）**（`CastForegroundService.kt:83-84, 536-569`、`WebRtcCastManager.kt:150-384`） | 锁屏后 OEM 冻结器将普通 App UID 置入 `CGROUP_FREEZER` 或切断后台 Socket，即使 UID-2000 `CastDaemon` 仍存活，WebRTC 与信令即刻超时断开；同时 `REMOTE_SUBMIX` 内录归属 UID-2000，普通 App UID 在 `AudioFlinger` 中既无活跃播放也无活跃录音 |
| **4** | **`targetSdk = 35` + `mediaPlayback\|dataSync` 且未重写 `Service.onTimeout()`**（`build.gradle.kts:63`、`AndroidManifest.xml:38`、`CastForegroundService.kt:140-149`） | Android 15 对组合包含 `dataSync` 的前台服务施加 **24 小时累计 6 小时运行时长上限**；因 `CastForegroundService.kt` **未重写 `Service.onTimeout(int, int)`**，累计超时后不仅被降权，还会直接触发系统致命 **`RemoteServiceException` 崩溃** |

---

## 4. `castvehicle` 实证机制深度剖析与多维性能对比

### 4.1 “手机连接车机热点”本地 LAN 投屏实证机制剖析（Web + APK 联合证据）

#### 实证链路架构对照图

```text
【castvehicle v3.2 实证链路（纯 LAN 零 TURN）】
[车机浏览器 (热点 AP 宿主机 192.168.x.1)]                  [手机 com.tpzk.mobile (STA 192.168.x.100)]
  │                                                          │
  ├── 1. 云端 Socket.IO WSS (https://castvehicle.com/socket.io) ──┤  (仅信令与配对，无本地 HTTP/WS 服务)
  │                                                          │
  │   2. 收到手机 Offer → ra() 调 getUserMedia({audio:true})  │  (APK 声明 CHANGE_NETWORK_STATE +
  │      无 2.5s 截断，授权后立刻 stop() 音轨 → 还原真实 LAN IP  │   CHANGE_WIFI_MULTICAST_STATE)
  │                                                          │
  │   3. iceServers = [仅 Google STUN，ZERO TURN]             │
  │      hs() 严格丢弃所有非 "typ host" 候选                   │
  │                                                          │
  └── 4. 强制 host ↔ host 局域网 UDP 直连 (<5ms) ─────────────┘  (跨网/4G 直接报 cmd.networkMismatch)

【android-screen-cast 现状链路（LAN + 公网 TURN 并行竞态）】
[车机浏览器]                                                [手机 com.niocast.cloud]
  ├── 1. 点击开始投屏 → unmaskLocalIpCandidates(2500ms 截断) ─┤  (超时即永久置 localIpUnmaskAttempted=true)
  ├── 2. iceTransportPolicy="all"，立即并行下发 Cloudflare TURN ─┤  (无 Host-First 等待窗！)
  └── 3. 若 LAN 解掩码超时或探测慢半拍 → TURN 抢先赢得 ICE 提名 ─┘  (回退跨境中继，但支持 4G/5G 跨网兜底)
```

#### 核心实证代码证据 `[实证事实]`
1. **无手机端本地服务端**：APK 顶层 `classes.dex` 与原生 `.so` 零本地 HTTP/WS 服务端依赖；`main-DFfnLUAl.js`（pretty L144）明确通过 `io("https://castvehicle.com/socket.io", { transports: ["websocket"], secure: true })` 建立云端信令，并忽略遗留 `phoneIp` 事件。`https://castvehicle.com/activate-ai` §7 亦公开声明：“录制的屏幕音视频流也只通过手机与电脑/车机的局域网点对点传输，不经过服务器”。
2. **零 TURN `RTCPeerConnection` 配置（`main-DFfnLUAl.js`, pretty L5）**：
   ```js
   const aa = {
     iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
     bundlePolicy: "max-bundle",
     rtcpMuxPolicy: "require",
     iceTransportPolicy: "all",
     iceCandidatePoolSize: 10
   };
   ```
3. **无 2.5 s 人工截断的 `getUserMedia({ audio: true })` mDNS 解掩码（`ra()`，`main-DFfnLUAl.js`, pretty L5）**：在收到手机 Offer 进入 `ca(t)` 时直接 `await ra()`，申请麦克风权限后立即 `getTracks().forEach(e => e.stop())`，控制台日志直白记录：`"[WebRTC] mic permission granted, local IP will no longer be mDNS-masked"`；且在 `S5` 路径支持复用未关闭的 `RTCPeerConnection` 直接完成 ICE Restart。
4. **严格 `typ host`-Only 候选过滤（`hs()`，`main-DFfnLUAl.js`, pretty L6）**：
   ```js
   function hs(t) {
     t.candidate.includes("typ host")
       ? Ot.emit("signal", { type: "candidate", role: "web", roomId: Ft, ... })
       : console.log("[ICE] Skipped non-host candidate:", t.candidate);
   }
   ```
5. **Android 侧网络权限配合与跨网限制**：
   - APK `AndroidManifest.xml` 声明了 **`CHANGE_NETWORK_STATE`** 与 **`CHANGE_WIFI_MULTICAST_STATE`**（本项目 `AndroidManifest.xml:4-16` 缺失），便于在双网环境下主动操作 Wi-Fi 网络接口与多播解析。（*注：App 侧 `com.wq.phonewebrtc.*` 是否显式调用 `requestNetwork(TRANSPORT_WIFI)` 或设置 `tcpCandidatePolicy` 属 `[受限于百度加固未直接观测]`。*）
   - 同网强校验：一旦手机与车机不在同一局域网，手机下发 `cmd.networkMismatch`，前端报错 `"手机与车机不在同一网络。请将手机连接车机热点，或让车机连接手机热点后重试。"`（APK `res_strings.txt #631–632` 同样明确列出“车机开热点手机连 / 手机开热点车机连”两种纯局域网接法）。

#### 关键工程权衡分析
- **为什么 `castvehicle` 在“手机连车机热点”下看似“稳走 LAN”**：因为车机本身就是热点 AP 网关（不存在 AP 客户端隔离阻断网关的问题），加上零 TURN + 严格 `typ host` 过滤，ICE **除了直连 LAN 别无选择**，永远不会被公网 TURN 抢跑；同时它不在 2.5 s 强行放弃麦克风授权，给车机浏览器留足了完成 mDNS 解掩码的时间。
- **为什么 `android-screen-cast` 可以做到“鱼与熊掌兼得”**：`castvehicle` 牺牲了全部跨网/4G/5G 与严格隔离热点场景；而 `android-screen-cast` 只需补齐 **Host-First 延迟 TURN 窗（1.5–2.0 s）+ 修复 2.5 s 截断导致 `localIpUnmaskAttempted` 永久锁死的问题 + 补齐 `CHANGE_NETWORK_STATE` / `CHANGE_WIFI_MULTICAST_STATE` + 利用已默认 `ENABLED` 的 ICE-TCP `passive` 诊断**，就能在车机热点下达到与 `castvehicle` 同等的 `<5 ms` LAN 直连命中率，同时完整保留公网 Cloudflare/国内自建 TURN 的无缝兜底优势！

---

### 4.2 免手动“省电策略无限制”锁屏保活实证机制剖析（回应 2026-12-10 追问）

通过对 `com.tpzk.mobile` v3.2 的 `AndroidManifest.xml`、`res_strings.txt` 与未加密 `assets/scrcpy-server.jar`（176 类 `dexdump -d` 反汇编）的直接核验，彻底揭开了 `castvehicle` 免手动设“无限制”即可锁屏保活的真实底层机制：

#### A. 直接证实的 4 层保活机制 `[实证事实]`

1. **核心机制一：UID-2000 静默写入系统 Doze 省电白名单（`DeviceIdleController` + `CarlifeScrcpy`）**
   - `com.genymobile.scrcpy.wrappers.DeviceIdleController`（`DeviceIdleController.java:23–43`）通过 `ServiceManager.getService("deviceidle", "android.os.IDeviceIdleController")` 取得系统隐藏 Binder 服务并反射调用 `addPowerSaveWhitelistApp(String)`。
   - `com.genymobile.scrcpy.carlife.CarlifeScrcpy.recvInvokeMethod()`（`CarlifeScrcpy.java:165–169`）在收到 App 发来的 IPC 指令 `"addPowerSaveWhitelistApp"` 后，**一次性将两个包名全部写入系统省电白名单**：
     - `addPowerSaveWhitelistApp(packageName)` → 加白 **`com.tpzk.mobile`**（App 主进程）；
     - `addPowerSaveWhitelistApp("com.android.shell")` → 加白 **UID-2000 守护进程自身**。
   - **效果**：由于守护进程已具备 UID-2000（`shell`）特权，这一调用在 AOSP 与大量安卓机型上直接等效于用户静默完成了 `adb shell dumpsys deviceidle whitelist +<pkg>`，**无需弹出系统电池优化确认框，也不需要用户手动进入设置点选“无限制”**。

2. **核心机制二：UID-2000 级 `FULL_WAKE_LOCK` + 显示 HAL 独立熄屏（`PowerManager` + `SurfaceControl`）**
   - `com.genymobile.scrcpy.wrappers.PowerManager`（`PowerManager.java:59–90`）反射调用隐藏 Binder `IPowerManager.acquireWakeLock(mWakeLockToken, 26, "carlife", "com.android.shell", new WorkSource(null), "", 0, null)`（兼容 API 33+ 8 参、API 31–32 7 参及旧版 6 参签名）。常量 **`26`（`0x1a`）即为 `PowerManager.FULL_WAKE_LOCK`**！
   - `CarlifeScrcpy.startCaptureLauncher()`（`CarlifeScrcpy.java:236`）在启动投屏时持有该锁，`CarlifeScrcpy.cleanUp()`（`CarlifeScrcpy.java:525`）在断开时释放。
   - 与此同时，物理熄屏通过 `CarlifeScrcpy.setScreenPoweMode()` → `Device.setDisplayPower(0, false)` → `SurfaceControl.setDisplayPowerMode(POWER_MODE_OFF = 0)` 在显示 HAL 层单独关闭屏幕背光/面板。
   - **效果**：由于 `FULL_WAKE_LOCK` 归属系统特权身份 `com.android.shell` 而非普通应用 `u0_a*`，OEM 省电管家不会轻易剥离该锁，整机在“物理黑屏”状态下仍不会滑入 Light/Deep Doze，网络栈与 SurfaceFlinger 合成器持续全速运转。

3. **辅助机制三：`targetSdkVersion = 29` 历史合规豁免**
   - `AndroidManifest.xml` 证实 `compileSdkVersion="31"`、`minSdkVersion="26"`、**`targetSdkVersion="29"`**（Android 10），`CastForegroundService` 仅声明 `foregroundServiceType=0x00000001`（`dataSync`）。
   - 停留在 `targetSdk = 29` 使它绕开了 Android 12+ 后台启动前台服务限制、Android 14+ 精细化 FGS 权限审查，以及 Android 15 对 `dataSync` 的 6 小时强制运行超时（而 `android-screen-cast` 处于 `targetSdk = 35`，若不移除 `dataSync` 将直接触发 6 小时 `RemoteServiceException`）。*注：因上架合规与高版本系统“专为旧版 Android 打造”安装警告，本项目不建议效仿降级 `targetSdk`。*

4. **辅助机制四：跨进程 Binder 绑定 + 活跃原生 WebRTC `AudioTrack`**
   - `CarlifeServer` / `Server.idleLoop()` 通过 `content://com.scrcpy.bridge/interface`（`com.genymobile.scrcpy.ScrcpyProvider`）获取 `IAppCallback` 并注册 `IBinder.linkToDeath(...)`，维持 UID-2000 进程到 `com.tpzk.mobile` 的活跃跨进程 Binder 引用。
   - 顶层 `classes.dex` 证实其完整集成 `org.webrtc.audio`（25 类）与 `org.webrtc.voiceengine`（17 类），推流时通过原生 WebRTC 音频管线输出音频（相比本项目的空壳 `MediaSession` 具有更真实的媒体会话特征）。

#### B. 已实证排除的机制 & 百度加固边界
- **已通过 `AndroidManifest.xml` 100% 排除**：**无** `VpnService`（无 `BIND_VPN_SERVICE`）、**无** `AccessibilityService`（无 `BIND_ACCESSIBILITY_SERVICE`）、**无** `MediaProjection`（无 `FOREGROUND_SERVICE_MEDIA_PROJECTION`）、**无** `NotificationListenerService`、**无** `location`/`connectedDevice` FGS、**无** 1px 透明保活 Activity。
- **加固边界透明声明 `[受限于百度加固未直接观测]`**：App 进程内的 `com.wq.phonewebrtc.service.CastForegroundService` 字节码位于百度加固壳内，未执行脱壳，故无法直接确认 App 进程内部是否额外持有 App 侧 `WifiLock` 或播放静音 `AudioTrack`。

#### C. 国产激进 ROM 的真实边界（实证证据）`[实证事实]`
尽管有 UID-2000 `addPowerSaveWhitelistApp` + `FULL_WAKE_LOCK` + `targetSdk=29` 三重加持，`castvehicle` **仍无法 100% 免疫所有国产厂商私有冻结器**（小米 `PowerKeeper`/`MILLET`、OPPO `HANS`、vivo `RMS` 均维护独立于 AOSP `deviceidle` 的黑/白名单）：
- APK 资源字符串 `res_strings.txt #546`：`"点我打开「应用启动管理」"`；`#552`：`"请进入「启动管理」，找到「投屏中控」，关闭自动管理后打开「允许后台活动」"`。
- 前端 `main-DFfnLUAl.js`（`$c` 10 品牌字典 & FAQ #1 `"1、手机与网页经常断开"`）内置了华为/荣耀/小米/OPPO/一加/realme/vivo/iQOO/三星/魅族 10 个品牌的后台路径，其中小米条目赫然写着 **`"设置 → 应用设置 → 投屏中控 → 省电策略 → 无限制"`**，并提供激活后可选入口 `"开启后台活动，投屏更稳定 ›"` 与远程跳转指令 `cmd.openPhoneSetting (target: "autostart")`。
- **结论**：UID-2000 Doze 加白 + UID-2000 WakeLock 足以让大多数场景与中短时长锁屏**开箱免设“无限制”**；将其引入 `android-screen-cast`（并保留现有手动引导作为极端 OEM 断线排障兜底），即可在守住 `targetSdk = 35` 合规底线的前提下大幅改善默认锁屏存活体验。

---

### 4.3 实现架构与性能多维度深度对比表（`castvehicle` v3.2 实证 vs `android-screen-cast` 实证）

| 对比维度 | `castvehicle`（`com.tpzk.mobile` v3.2）`[实证事实]` | `android-screen-cast`（`com.niocast.cloud`）`[Code-Verified Fact]` | 差异评估与结论 |
|---|---|---|---|
| **产品定位 / SDK / 商业模式** | 闭源商业（免费 1 路，VIP ¥9.9/7天 或 ¥29/30天 解锁 3 路）；`minSdk=26`，**`targetSdk=29`**，百度加固 | 开源全免费（3 路并发全开放）；`minSdk=26`，**`targetSdk=35`**，无加固 | 本项目在多屏免费与 Android 15 合规上占优；`castvehicle` 借 `targetSdk=29` 规避高版本 FGS 限制 |
| **激活与提权方式** | 3 路径：**车机 WebUSB `adb 5555`**（`webusbActivate-CiJ_J9YP.js`，针对 `NioBrowser`）+ **电脑 AI 助手/CLI `adb 5555`**（`castvehicle.com/activate-ai`）+ **APK 内置 Android 11+ 无线调试**（`libspake2.so` + `res_strings.txt #536/#543` `"进入无线调试激活"`）；零 Shizuku/Root/MediaProjection | 2 路径：**内置 Android 11+ 无线调试**（Conscrypt TLSv1.3 + SPAKE2-Ed25519 + `NsdManager`）+ **WebUSB/CLI `adb 5555`**（`PrivilegeManager.kt:12-16, 42-46`）；**零 Shizuku**/Root/MediaProjection | 底层提权架构完全对等（均为 UID-2000 `app_process`，均无 Shizuku）；`castvehicle` 额外提供 AI-Agent 一键跑 ADB 引导 |
| **采集、多虚拟屏与治理** | 深度定制 scrcpy 3.2（`assets/scrcpy-server.jar`）；3 槽位（免费 1 / VIP 3）；`NewDisplayCapture` + `SurfaceControl.createDisplay` 兜底；含 `ActivityMonitor`（`IActivityController` + `TaskStackListener`）及 25+ 游戏 / 37 家银行金融黑名单 | 自研 `CastDaemon`；3 槽位全免费；`VirtualDisplaySession` 原地热切分辨率（`vd.resize`）与逻辑 DPI 匹配；物理熄屏（`HiddenApi.setPhysicalScreenPower`） | 本项目多屏免费与原地热切灵活；`castvehicle` 的 `SurfaceControl` 兜底与金融 App 隐私黑名单值得参考 |
| **Daemon ↔ App 视频 IPC（核心性能差异）** | **Binder `Surface` GPU 零拷贝**：App 经 `ScrcpyProvider` 传 `Surface` 给守护进程 → `OpenGLControler`（`AffineOpenGLFilter` 支持旋转/2x 宽屏/动态换面）直接 GPU 渲染到 App 编码器 `BufferQueue`，**无回环 TCP、无跨进程字节拷贝** | **回环 TCP 序列化**：`CastDaemon` 内部 `MediaCodec` 编码 → `MAX_OUTBOUND_QUEUE = 28` → `127.0.0.1:27183` TCP → `CastForegroundService` 解包拷贝 → `WebRtcCastManager` 再封包；**手机侧 3 次（端到端共 4 次）全载荷校验和与多次 `ByteArray` 拷贝** | **`castvehicle` 手机端 IPC 效率明显更优**（零拷贝省 CPU/内存拷贝与功耗）；本项目解耦优势在于 App 重启时守护进程编码流不易跟着崩 |
| **视频协议、编码与 Web 渲染** | 同源 `0xAA 0x55` + 11B `0xFB` 分片，无序 `videoChannel`（`ordered=false, maxRetransmits=0`）；WebCodecs `avc1.640029`（`optimizeForLatency: true`）+ **`decodeQueueSize > 5` 非 IDR 丢弃** + gap 等待 IDR；同步 2D `<canvas>`（无 `{ desynchronized: true }`，无 rAF 缓冲，无 Web 主动请求 IDR/ABR 控件）；*App 侧 `MediaCodec` 码率/CBR/I 帧参数属 `[受限于百度加固未直接观测]`* | **完全同源 `0xAA 0x55` + `0xFB` 协议**；WebCodecs `avc1.640029` + **`decodeQueueSize > 5` 丢弃**（`videoDecoder.ts:197-200`）+ `{ desynchronized: true }` + Web 主动请求 IDR + 3 s ABR 闭环；**但存在 2 大缺陷**：(1) `maxFps` 运行期锁死 `30 fps`（`VirtualDisplaySession.kt:29`）；(2) 3 槽共用 `frameSeq`/`FrameReassembler` 导致多屏/乱序放大 1.2–2.0 s 冻结 | 视频前端几乎同源；本项目多出 `desynchronized` 与主动 IDR/ABR，但被 `maxFps` 30 fps 锁死与跨槽重组器拖累了 LAN 流畅度 |
| **音频采集、传输与播放（核心性能差异）** | UID-2000 `REMOTE_SUBMIX` 48 kHz 立体声 PCM（**含 OPPO/一加/realme `Workarounds.createAudioRecord` 适配、Android 11 `HeapDumpActivity` 适配与 8B 步长 `isAllZero()` 静音门控**）→ Binder `onSystemAudioReady(byte[])` → **原生 WebRTC `AudioTrack`（SRTP/Opus）** → 浏览器 `<audio id="phoneAudio">`（**自带 NetEQ 自适应抖动缓冲与 PLC**）+ `#mediaAnchor` 40 Hz WAV 方向盘 MediaSession | UID-2000 `REMOTE_SUBMIX` 48 kHz 立体声 → 守护进程 `MediaCodec` Opus（96 kbps/20 ms）→ 回环 TCP → 无序 `audioChannel` DataChannel → 手写 JS `OpusAudioPlayer`（40 ms 固定缓冲，无 NetEQ PLC，主线程每 20 ms 建节点，缺 OPPO 适配与静音门控）；**同样具备** 40 Hz WAV `#mediaAnchor` 方向盘 MediaSession（`mediaKey.ts:62-89`） | **`castvehicle` 音频抗抖动与 OEM 兼容性显著更优**（NetEQ 完胜无序 DataChannel + 手写固定缓冲，OPPO 兼容与静音门控省带宽） |
| **车机热点 LAN 投屏与公网兜底** | 云端 Socket.IO 信令 + **零 TURN** + 无 2.5 s 截断的 `ra()` `getUserMedia` mDNS 解掩码 + **`hs()` 严格 `typ host`-only 过滤** + 清单含 `CHANGE_NETWORK_STATE` / `CHANGE_WIFI_MULTICAST_STATE`；**纯 LAN，跨网/4G 完全不可用（`cmd.networkMismatch`）** | 云端 Cloudflare Workers + 国内 STUN + Cloudflare/自建国内 `hybrid-turn`；**已有** `unmaskLocalIpCandidates` 但 `2_500 ms` 截断锁死 + `iceTransportPolicy="all"` 无 Host-First 窗导致 TURN 抢跑；建连后支持离线自愈（`connectionPolicy.ts`）；**支持 LAN + 4G/5G 全场景** | `castvehicle` 赢在纯 LAN 确定性（绝不被 TURN 抢跑）；本项目赢在全网络通用与信令断线自愈，只需补齐 Host-First 窗即可双赢 |
| **免“无限制”锁屏保活** | **UID-2000 `IDeviceIdleController.addPowerSaveWhitelistApp`**（加白 App + `shell`）+ **UID-2000 `IPowerManager.acquireWakeLock`（`FULL_WAKE_LOCK 0x1a`）** + `SurfaceControl` 独立熄屏 + `targetSdk=29` + Binder `linkToDeath` + 活跃 WebRTC 音频；激进 OEM 仍留 10 品牌排障引导 | App 侧 `PARTIAL_WAKE_LOCK` + `WifiLock` + 空壳 `MediaSession`；无 UID-2000 Doze 加白/WakeLock；`targetSdk=35` + `mediaPlayback\|dataSync` 且缺 `onTimeout()`（6 小时崩溃隐患）；高度依赖手动设“无限制” | **`castvehicle` 锁屏开箱保活机制明显领先**，且其核心两招（UID-2000 Doze 加白 + WakeLock）可直接无痛移植到 `CastDaemon` |
| **综合延迟 / 流畅度 / 功耗结论** | • **视频下限延迟**：与本项目同处 `<50–70 ms` 量级（同为 WebCodecs 零 rAF 同步绘制）<br>• **流畅度与音频稳定性**：因零 TURN 抢跑、Binder 零拷贝、NetEQ 音频与 `AV_BACKPRESSURE_STATS` 背压遥测，在车机热点下体感更稳（*编码器具体参数因百度加固未观测，精确帧率/码率曲线需真机实测*）<br>• **手机功耗**：Binder `Surface` 零拷贝 + 静音门控在持续投屏时理论 CPU/拷贝开销低于回环 TCP 3 次校验拷贝 | • **若回退 Cloudflare TURN**：跨境 RTT 100–250 ms+ 且 ABR 压至 1.2–1.8 Mbps，体验必然落后<br>• **同走 LAN 时**：交互延迟下限相当，但受 `maxFps` 30 fps 锁死、跨槽重组冻结、手写音频缓冲与 3 次校验拷贝拖累，当前流畅度与音频抗抖动偏弱 | 差距根因**完全清晰且均可工程修复**，无需放弃本项目开源、3 屏免费、公网穿透与 `targetSdk=35` 架构优势 |

---

## 5. 可执行建议、落地路线图与复现核验命令

### 5.1 `android-screen-cast` 分级落地路线图（按 ROI 与风险排序）

#### P0 — 最高 ROI、立即可做（同步补齐锁屏保活与车机热点 LAN 命中率，守住 `targetSdk = 35` 与公网 TURN 优势）

1. **在 `CastDaemon` 引入 UID-2000 系统 Doze 加白与 UID-2000 唤醒锁，并移除 `dataSync`**：
   - **UID-2000 自动加白**：在 `CastDaemon` 启动或首个客户端接入时，反射调用隐藏 Binder `ServiceManager.getService("deviceidle")` → `IDeviceIdleController.addPowerSaveWhitelistApp("com.niocast.cloud")` 与 `addPowerSaveWhitelistApp("com.android.shell")`（全程 `runCatching` 保护，兼容高版本限制）。
   - **UID-2000 级唤醒锁**：在 `CastDaemon` 投屏会话活跃期经 `IPowerManager.acquireWakeLock` 持有 `com.android.shell` 归属唤醒锁（优先评估 `PARTIAL_WAKE_LOCK`；若实测熄屏 Doze 仍触发冻结再验证 `FULL_WAKE_LOCK [0x1a]` + `setPhysicalScreenPower(false)` 组合），客户端断开或停止投屏时务必在 `finally` 中释放，杜绝电量泄漏。
   - **紧急稳定性修复（移除 `dataSync`）**：从 `AndroidManifest.xml:38` 与 `CastForegroundService.kt:144-145` **移除 `dataSync`**，仅保留 `mediaPlayback`（同时建议为 `CastForegroundService` 补齐 `onTimeout()` 防御日志），彻底消除 `targetSdk = 35` 下 Android 15 累计 6 小时后触发致命 **`RemoteServiceException`** 的崩溃隐患。
2. **车机热点 LAN 优先建连（不牺牲公网 TURN 兜底）**：
   - **Host-First 延迟 TURN 窗**：改造 `web/src/core/webrtc.ts:578-606` 与 `WebRtcCastManager.kt:177-204`，在会话启动前 **1.5–2.0 s** 仅发送/探测 `host`（及私网 `prflx`）候选，若在该窗口内未进入 `connected` 再放行/注入 TURN `relay` 候选（或利用 `iceServers` 两阶段添加/候选门控），彻底杜绝 Cloudflare TURN 在车机热点下抢跑。
   - **优化 `unmaskLocalIpCandidates()` 避免 2.5 s 截断锁死**：改造 `web/src/core/webrtc.ts:667-732` 与 `web/src/main.ts:1670-1673`——不再因 2.5 s 超时就将 `localIpUnmaskAttempted` 永久锁死在失败态；允许异步授权完成后自动触发轻量 ICE Restart 升级为 LAN `host`，并在用户再次点击重连时重新尝试。
   - **Android 端多网权限与安全协同（规避路由陷阱）**：
     - 参照 `castvehicle` 在 `AndroidManifest.xml:4-16` 补充 `<uses-permission android:name="android.permission.CHANGE_NETWORK_STATE" />` 与 `<uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE" />`。
     - 若需在车机热点无外网时通过 `ConnectivityManager.requestNetwork(TRANSPORT_WIFI)` 维持 `wlan0` 活跃，**必须省略 `NET_CAPABILITY_INTERNET`**（否则系统拒绝匹配无外网热点），且**严禁调用进程级 `bindProcessToNetwork(wifi)`**（否则会将 `EdgeSignalingClient` 与 TURN 也锁死在无外网热点上，直接打断公网信令与 TURN 回退）。
   - **解锁并可视化 ICE-TCP `passive`**：`libwebrtc` 中 `tcpCandidatePolicy` **已默认 `ENABLED`**，单改配置不会改变行为；配合上述 Host-First 窗为稍慢的 TCP 3 次握手留出时间，并在 `#diag-modal`（`web/src/core/webrtc.ts:740-746`）补齐 `protocol`（`udp`/`tcp`）与 `tcpType`（`active`/`passive`）明细，即可在拦截 UDP 的车机热点下零证书风险跑通本地 TCP 直连。

#### P1 — 消除音视频流畅度与 OEM 音频兼容差距

1. **视频编解码与传输管线修复（与 M1/R1 协同）**：
   - 修复 `VirtualDisplaySession.kt:29` + `CastDaemon.kt:232-244` 的运行期 **`maxFps` 30 fps 锁死**，使 ABR 下发的 45/60 fps 在已打开的槽位生效；为 `MediaFormat` 显式配置 `KEY_BITRATE_MODE`。
   - 将 `WebRtcCastManager.kt:69` 的全局 `frameSeq` 与 `web/src/core/webrtc.ts:96` 的单一 `FrameReassembler` **按槽位（display_0..2）彻底拆分**，根除多屏并发与单分片超车触发的 1.2–2.0 s 假冻结。
   - 实现 `AV_BACKPRESSURE_STATS`（`shared/src/protocol.ts:213-220`）打通发送端队列与接收端 ABR 闭环，并评估 1–2 帧受控 `requestAnimationFrame` VSync 平滑缓冲或短生命周期重传（`maxPacketLifeTime = 40~80 ms`）。
2. **音频兼容升级与原生 WebRTC `AudioTrack`（NetEQ）评估**：
   - 优先将 `scrcpy` 经实证有效的 **OPPO/OnePlus/realme `AudioRecord` 适配**（`isOppoFamily()`）、**Android 11 音频前台绕过**与 **8 字节步长 `isAllZero()` 静音门控**移植至 `AudioCaptureSession.kt`。
   - 评估将系统 `REMOTE_SUBMIX` 音频迁回 **原生 WebRTC `AudioTrack`（通过自定义 `JavaAudioDeviceModule` / 外部 PCM 注入）**，直接复用 Chromium 浏览器 **NetEQ 自适应抖动缓冲与 PLC 丢包隐藏**，同步清理 `WebRtcCastManager.kt:46` 与 `web/src/core/webrtc.ts:73` 的过时注释。
   - *OEM 音频保活附注*：若后续仍需针对极端激进国产 ROM（HyperOS `MILLET` / ColorOS `HANS`）补充方案 S1（App 侧低功耗极微弱 `AudioTrack` 触发 `AudioFlinger` 豁免），实机验收**必须**覆盖 4 项副作用：(1) 严禁请求 `AUDIOFOCUS_GAIN`；(2) 验证新 ROM 是否过滤全零 PCM；(3) 验证 `REMOTE_SUBMIX` 内录与手机扬声器无底噪；(4) **验证车载蓝牙 A2DP 共存**（`audioToWeb = false` 且连接车机蓝牙时，持续 `USAGE_MEDIA` `AudioTrack` 会保持 A2DP 通道常开，在部分车机上可能导致抢占车机原生收音机/媒体音源）。

#### P2 — 中长期零拷贝架构演进

- **Binder `Surface` 零拷贝替代回环 TCP**：参考 `castvehicle` 的 `ScrcpyProvider` → `OpenGLControler` → App `MediaCodec` 模式，评估减少 `CastDaemon` → `CastForegroundService` → `WebRtcCastManager` 间的回环 TCP 与手机侧 3 次校验拷贝（需权衡 App 重启时与守护进程的耦合恢复复杂度）；或按需在 UID-2000 `CastDaemon` 内评估轻量离线 LAN 兜底通道。

---

### 5.2 离线产物复现与真机动态验证命令（无 Root 安全版）

#### A. 独立复现本次 `castvehicle` 网页与 APK 静态分析（在独立临时目录执行）

```bash
# 1. 拉取官网元数据与公开 APK 并校验 SHA-256（独立临时目录，切勿写入项目仓库）
mkdir -p /tmp/verify_castvehicle && cd /tmp/verify_castvehicle
curl -fsSL https://www.castvehicle.com/api/app/latest
curl -fsSL -o app.apk "https://car-life.cdn.bcebos.com/dev/doc/app-release.apk"
shasum -a 256 app.apk
# 预期: 1587277479ff0a301b55f0ed665a8fb1424d1a33ab447f4ccb13d431c4e824da

# 2. 核验 Manifest SDK 版本、权限、CastForegroundService 与 ScrcpyProvider
# 注：aapt2 xmltree 中 android:foregroundServiceType 以十六进制位掩码输出：
#   0x1=dataSync, 0x2=mediaPlayback, 0x8=location, 0x10=connectedDevice, 0x20=mediaProjection
AAPT2=$(ls ~/Library/Android/sdk/build-tools/*/aapt2 | tail -n 1)
"$AAPT2" dump badging app.apk | head -n 30
"$AAPT2" dump permissions app.apk
"$AAPT2" dump xmltree app.apk --file AndroidManifest.xml | \
  grep -E "targetSdkVersion|StubApplication|CastForegroundService|foregroundServiceType|ScrcpyProvider|scrcpy.bridge"

# 3. 核验未加密 assets/scrcpy-server.jar 中的 UID-2000 Doze 加白、FULL_WAKE_LOCK 与音频适配
DEXDUMP=$(ls ~/Library/Android/sdk/build-tools/*/dexdump | tail -n 1)
unzip -p app.apk assets/scrcpy-server.jar > scrcpy-server.jar
"$DEXDUMP" -d scrcpy-server.jar | \
  grep -n -E "addPowerSaveWhitelistApp|acquireWakeLock|deviceidle|com\.android\.shell|onSystemAudioReady|isOppoFamily" | head -n 40

# 4. 核验官网前端零 TURN、getUserMedia 解掩码、严格 typ host 过滤与 10 品牌省电引导
curl -fsSL https://www.castvehicle.com/assets/main-DFfnLUAl.js | \
  grep -oE 'iceServers:\[[^]]+\]|getUserMedia\(\{audio:!0\}\)|typ host|avc1\.640029|decodeQueueSize|addTransceiver\("audio"|省电策略 → 无限制'

# 5. 核验完毕立即清理临时目录
cd / && rm -rf /tmp/verify_castvehicle
```

#### B. 真机无 Root 运行态验证命令（验证锁屏保活与车机热点 LAN 实况）

保持目标手机省电策略为默认“智能限制后台”，投屏并锁屏 2–5 分钟后执行（`<pkg>` 替换为 `com.tpzk.mobile` 或 `com.niocast.cloud`）：

```bash
# 1. 核验是否已被 UID-2000 自动写入 AOSP Doze 白名单（精确查 whitelist 子段避免误判）
adb shell dumpsys deviceidle whitelist | grep -iE "com\.tpzk\.mobile|com\.niocast\.cloud|com\.android\.shell"
adb shell am get-standby-bucket <pkg>

# 2. 核验锁屏状态下进程是否被 OEM 墓碑冻结（关注 frozen=true/false 与 curAdj）及 FGS 状态
adb shell dumpsys activity processes <pkg> | grep -iE "ProcessRecord|curAdj|frozen|fg"
adb shell dumpsys activity services <pkg>

# 3. 核验持有的全部 WakeLock（使用区段提取避免 -A 20 截断）
adb shell dumpsys power | sed -n '/Wake Locks:/,/Suspend Blockers:/p' | \
  grep -iE "carlife|niocast|<pkg>|com\.android\.shell"

# 4. 核验活跃音频流（AudioFlinger 活跃播放/录音与 AudioFocus）
adb shell dumpsys audio | grep -A 6 -B 2 -iE "<pkg>|AudioPlaybackConfiguration|Audio Focus|REMOTE_SUBMIX"

# 5. 核验手机端监听端口（兼容无 ss 的 ROM；注意非 Root UID-2000 下 -p 仅能解析 shell/UID-2000 进程，
#    无法显示普通 u0_a* 应用的 <pkg> 名称；若端口被 SELinux 隐藏，可在同局域网电脑用 nc -zv <手机IP> <端口> 探测）
adb shell "ss -tulnp 2>/dev/null || netstat -tuln 2>/dev/null"
adb shell ps -ef | grep -iE "<pkg>|app_process|scrcpy|CastDaemon"
```

---

## 6. 参考依据与局限说明

### 6.1 本项目精确源码依据 `[Code-Verified Fact]`
- **网络、信令、ICE 与权限**：
  - `android/app/src/main/AndroidManifest.xml:4-16, 35-38`（缺少 `CHANGE_NETWORK_STATE`/`CHANGE_WIFI_MULTICAST_STATE`；`mediaPlayback|dataSync`）
  - `android/app/build.gradle.kts:58-63`（`com.niocast.cloud`, `minSdk = 26`, `targetSdk = 35`）
  - `web/src/main.ts:795-810, 1667-1689, 1820`（配对二维码载荷、点击开始投屏 `unmaskLocalIpCandidates(2_500)`、Service Worker）
  - `web/src/core/webrtc.ts:73, 96, 562-606, 667-754, 788-814, 887-990`（过时 `AudioTrack` 注释、单一 `FrameReassembler`、`unmaskLocalIpCandidates`、`iceTransportPolicy="all"`、ABR 轮询）
  - `web/src/core/connectionPolicy.ts:25-82`、`android/app/src/main/java/com/niocast/webrtc/WebRtcSessionPolicy.kt:84-155`（数据面与信令解耦策略）
  - `worker/src/index.ts:14`、`worker/src/turn.ts:143-165`、`shared/src/protocol.ts:21-41, 68-73, 213-220`
- **音视频编解码、分片与渲染**：
  - `android/app/src/main/java/com/niocast/daemon/CastDaemon.kt:35-36, 45-48, 58-62, 101-124, 232-244`
  - `android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt:29, 216-229, 255-279`
  - `android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt:24-27, 48-56, 109-170`
  - `android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:46, 55-56, 69, 150, 177-292, 330-369`（Android 为唯一 Offerer、过时注释、全局 `frameSeq`、无序 DataChannel）
  - `android/app/src/main/java/com/niocast/protocol/PacketProtocol.kt:51-75, 112-153`、`shared/src/framing.ts:102, 231-336`
  - `web/src/core/videoDecoder.ts:70-112, 138-310`（含 `L197-200` `decodeQueueSize > 5` 追帧丢弃）、`web/src/core/audioPlayer.ts:16-60, 183-193`、`web/src/core/mediaKey.ts:62-89`（40 Hz `12/32767` WAV 锚点）、`README.md:18`
- **激活与锁屏保活**：
  - `android/app/src/main/java/com/niocast/privilege/PrivilegeManager.kt:12-16, 42-63`（仅 `WIRELESS_ADB` + `ADB_TCPIP`，无 Shizuku）
  - `android/app/src/main/java/com/niocast/service/CastForegroundService.kt:73, 83-84, 138-153, 252-312, 536-569`（`CHANNEL_ID = "cast_vehicle_cloud"`、未重写 `onTimeout()`、空壳 `MediaSession`、`PARTIAL_WAKE_LOCK`/`WifiLock`、`readDaemonLoop`）
  - `android/app/src/main/java/com/niocast/ui/MainActivity.kt:475-491`（手动“省电策略「无限制」”跳转）

### 6.2 `castvehicle` 实证产物与外部参考依据 `[实证事实]`
- **官网公开接口与静态资源**：
  - `https://www.castvehicle.com/`（`Last-Modified: Wed, 09 Dec 2026 02:47:38 GMT`）
  - `https://www.castvehicle.com/assets/main-DFfnLUAl.js`（`aa`、`ra()`、`ca()`、`ha()`、`hs()`、`ua()`、`class Ko`/`cs`/`Qi`、`ta()`、`da()`、`oo()`/`#mediaAnchor`、`$c`/`Xi`）
  - `https://www.castvehicle.com/assets/webusbActivate-CiJ_J9YP.js`（`setPort(5555)`、`activateTcpip`）
  - `https://www.castvehicle.com/download.html`、`https://castvehicle.com/activate-ai`、`https://www.castvehicle.com/api/app/latest`
- **公开 APK 与未加密守护进程符号**：
  - `https://car-life.cdn.bcebos.com/dev/doc/app-release.apk`（`com.tpzk.mobile` v3.2 / `versionCode=25`，`68,041,373 B`，`SHA-256: 1587277479ff0a301b55f0ed665a8fb1424d1a33ab447f4ccb13d431c4e824da`）
  - `AndroidManifest.xml`（`targetSdkVersion=29`、`CastForegroundService` `0x1`、`ScrcpyProvider` `com.scrcpy.bridge`、`CHANGE_NETWORK_STATE`、`CHANGE_WIFI_MULTICAST_STATE`）、`res_strings.txt`（`#536/#543/#546/#552/#631–632`）
  - `assets/scrcpy-server.jar` 反汇编符号：`DeviceIdleController.java:23–43`、`PowerManager.java:59–90`、`CarlifeScrcpy.java:165–169, 236, 525`、`ScreenCapture`、`NewDisplayCapture`、`OpenGLControler`、`AgentAudioCapture`、`AudioDirectCapture`、`Workarounds.isOppoFamily`、`ActivityMonitor`
- **REA 工具链参考**：`https://github.com/morluto/rea`、Skill 路径 `https://github.com/morluto/rea/tree/rea-agents-6.8.0/.agents/skills/reverse-engineer-anything`、社区指南 `https://reaguide.com`

### 6.3 局限说明与失效条件
1. **百度加固边界**：本分析严格遵守良性架构分析规范，未对 `com.sagittarius.v6.StubApplication` / `assets/baiduprotect*.jar` 进行脱壳，因此 `com.wq.phonewebrtc.*`（App 侧 `CastForegroundService` 细节、App 侧 `MediaCodec` 码率/CBR/I 帧配置、Android 侧 `RTCConfiguration` 具体参数与 `networkMismatch` 判定源码）属于 `[受限于百度加固未直接观测]`。
2. **单一版本快照**：实证结论针对 2026-12-10 线上部署的 `main-DFfnLUAl.js` 与 `com.tpzk.mobile` v3.2（`versionCode = 25`）。若后续 `castvehicle.com/api/app/latest` 发布新版本（升级 `targetSdkVersion`、加入 TURN 服务器、加密 `assets/scrcpy-server.jar` 或更改 Doze 加白方式），须按 §5.2 命令重新核验。
3. **无实车真机压测曲线**：本次为静态产物与源码对比分析，未在实车（如蔚来 Banyan/Cedar 车机 + 小米 HyperOS / OPPO ColorOS / vivo OriginOS 真机）上采集双端 `chrome://webrtc-internals` 帧率/延迟曲线与连续 6 小时锁屏压测数据；落地 P0/P1 时须结合 §5.2.B 命令完成真机验收。
