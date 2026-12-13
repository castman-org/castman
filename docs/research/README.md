# `android-screen-cast`（NIO Cast）技术调研总览与工程决策索引（第 8–16 项）

> **开发入口**　[第 17 篇 · NIO Cast 原生媒体架构与交接](../design/17-native-media/README.md) 是本轮实现和验收依据。下面的研究结论与优先级保留原时点背景，涉及媒体迁移的冲突以第 17 篇为准。

> **文档定位**：面向 `android-screen-cast` 项目开发者的 9 项技术调研总入口、核心结论速查矩阵与跨议题 P0/P1/P2 落地路线图。  
> **调研覆盖范围**：性能优化与延迟/流畅度权衡（R1 / 第 8 项）、主流安卓机型适配与用户手册更新（R2 / 第 9–10 项）、激活方式对比与手机热点卡顿排查（R3 / 第 11–12 项）、国内公网穿透（R4 / 第 13 项）、Apple CarPlay 可行性（R5 / 第 14 项）、竞品 `castvehicle`（官网+APK）实证剖析与免“无限制”锁屏保活机制（R6 / 第 15 项 + 2026-12-10 两次追问）、`libwebrtc` 原生音视频轨全量迁移架构设计（第 16 项）。  
> **代码核验基线**：仓库当前工作树（`shared/`、`worker/`、`web/`、`android/`，`minSdk = 26` / `compileSdk = 35` / `targetSdk = 35`）。

---

## 1. 调研总览与文档导航

本次调研共交付 **8 份深度技术报告**（均位于 `docs/research/`）及 **1 组面向终端车主的用户手册与自动化守护测试更新**（第 10 项）：

| 编号 / 需求 | 交付文档 / 文件 | 标题 / 定位 | 核心覆盖内容 | 核验行数 |
| :---: | :--- | :--- | :--- | ---: |
| **第 8 项（R1）** | [`08-performance-latency-smoothness.md`](./08-performance-latency-smoothness.md) | 投屏性能优化与“延迟换流畅度”权衡调研（第 8 项 / R1） | 10 阶段端到端音视频管线剖析、增加延迟换流畅度量化评估、4 大架构路线对比与实机 A/B 验收方案 | 423 |
| **第 9 项（R2）** | [`09-android-oem-compatibility.md`](./09-android-oem-compatibility.md) | 主流安卓机型与系统适配深度调研报告（第 9 项 / R2） | 9 大技术轴代码基线、10 项边界缺陷（A–J）、8 大安卓生态（9 系统条目）与 Android 8–16 分层评估、Item 10 一致性映射 | 255 |
| **第 10 项（R2）** | [`web/index.html`](../../web/index.html)<br>[`web/src/styles/main.css`](../../web/src/styles/main.css)<br>[`README.md`](../../README.md)<br>[`web/test/manualBrands.test.ts`](../../web/test/manualBrands.test.ts) | 项目用户手册主流机型支持更新与一致性单测 | `#manual-modal` Tab 4「机型支持与品牌设置」（9 品牌概览表 + 9 品牌卡片 + 纯血鸿蒙警示 + Android 8–16 分层）、双主题 WCAG AA 徽章、`README.md` 同步（含 `L18` 音频链路修正）、7 项防回归单测 | 700<br>1,753<br>153<br>395 |
| **第 11 项（R3）** | [`11-activation-methods-comparison.md`](./11-activation-methods-comparison.md) | 激活方式深度对比调研：内置无线调试 vs Shizuku vs `adb tcpip 5555` | 现网 6 项代码缺陷、9 维度结构化对比矩阵、AOSP PPK / SELinux IPC / Shizuku ROI 深剖与 6 项改造方案 | 227 |
| **第 12 项（R3）** | [`12-hotspot-stuttering-troubleshooting.md`](./12-hotspot-stuttering-troubleshooting.md) | 车机连接手机热点偶发卡顿：根因拆解与分步排查手册 | 手机热点毛刺 × 6 级链路放大器 × 车机侧三因素归因、`#diag-modal` 误导项揭露、Phase 0–5 实操排查手册与 8 类症状归因矩阵 | 327 |
| **第 13 项（R4）** | [`13-china-network-traversal.md`](./13-china-network-traversal.md) | 国内公网穿透与中继方案调研报告（Item 13 / R4） | Cloudflare 现网链路瓶颈定量分析、自建国内 BGP `coturn`（`hybrid-turn`）vs 商业 RTC / Overlay / FRP 对比、零代码部署配置与成本测算 | 423 |
| **第 14 项（R5）** | [`14-apple-carplay-feasibility.md`](./14-apple-carplay-feasibility.md) | Apple CarPlay 支持可行性调研报告（Item 14 / R5） | CarPlay 接收端（MFi / USB / Wi-Fi / HAP）与 iPhone 发送端（沙盒 / ReplayKit / ScreenCaptureKit）双重可行性否定论证、iOS 替代硬件避坑指引 | 230 |
| **第 15 项（R6 + 两次追问）** | [`15-castvehicle-analysis.md`](./15-castvehicle-analysis.md) | 竞品 `castvehicle`（网页+APK）实证架构剖析、车机热点 LAN 投屏、免“无限制”锁屏保活与性能对比调研 | 官网 `https://www.castvehicle.com/` 前端与 `com.tpzk.mobile` v3.2 APK（含未加密 `scrcpy-server.jar` 176 类）只读静态实证、车机热点纯 LAN 机制、UID-2000 免“无限制”保活机制与多维性能对比 | 369 |
| **第 16 项（历史提案）** | [原生轨迁移提案](./16-libwebrtc-native-media-migration-architecture.md) | 已由[第 17 篇](../design/17-native-media/README.md)替代 | 保留两阶段协商背景，透传和短时休眠不作为实施要求 | — |

---

## 2. 9 项调研核心结论总览（Items 8–16）

| 调研项 | 核心结论 | 关键依据（代码 / 实证） | 推荐行动 |
| :--- | :--- | :--- | :--- |
| **第 8 项（R1）**<br>[性能与延迟/流畅度权衡](./08-performance-latency-smoothness.md) | **有条件高度可行（Conditional Yes）**：先修零延迟代价 Bug，再引入 **+30–80 ms 有界、场景自适应预解码缓冲**（触控自动收紧至 `+0–16 ms` 守住 `<80–100 ms` 红线；免触控观影可扩展至 `+120–180 ms` 需音画时钟统一）。严禁解码后缓存 `VideoFrame`（防 GPU 表面池死锁）；带宽饥饿/热降频/硬解饱和场景加缓冲无效。 | 现网无重传（`ordered=false, maxRetransmits=0`）+ 跨槽共享 `FrameReassembler` + 1,200 ms IDR 节流将 0.2%–1% 丢包放大为 1.2–2.0 s 冻结（1% 丢包下 40 KB IDR 失败率 29.66%→开 1 次重传降至 0.35%，降 85×）；LAN 音频（~105–120 ms）本就滞后视频 ~35–65 ms，加 +30–60 ms 视频缓冲反而改善唇音同步；`maxFps` 构造期锁死 30 fps、`45 fps` 与 60 Hz 产生 `1:2:1:2` 拍频、`audioPlayer.ts:184–193` 溢出回弹叠音；端到端 11–13 次拷贝 + 4 次冗余校验。 | **P0** 分槽视频通道（`ordered=true, maxRetransmits=1`）+ 修 4 大花屏/叠音/帧率/CBR Bug + `AV_BACKPRESSURE_STATS`；**P1** 预解码 `EncodedVideoChunk` 队列 + 1-Slot `rAF` + 统一 `CLOCK_MONOTONIC` + AIMD ABR；**P2** 原生 `MediaStreamTrack` 单槽原型验证。 |
| **第 9 项（R2）**<br>[主流安卓机型适配](./09-android-oem-compatibility.md) | 覆盖中国大陆 90%+ 车主生态的 8 大品牌（9 个系统条目）明确分为 4 级：**`完整支持`**（Pixel/摩托罗拉/Nothing/AOSP Android 11–15）、**`需额外设置`**（小米/荣耀/OPPO 系/vivo 系/三星/魅族努比亚）、**`有限支持`**（华为 HarmonyOS 2–4、Android 8–10、Android 16）、**`不支持`**（华为 **HarmonyOS NEXT 5.0+ 纯血鸿蒙**，含「卓易通」/「出境易」容器）。 | 逐行核验 9 大技术轴与 10 项边界缺陷（Edge Cases A–J）：`probeActivation()` `BOOT_COUNT` 假阳性；Android 14–16 `HiddenApi.kt:435` 未加载 `services.jar` 致物理熄屏静默失效且 `CastDaemon.kt:230` 丢弃返回值；`am stack list`/`move-stack`（`HiddenApi.kt:558–566`）在 AOSP 12+ 废弃；Android 8–9 缺内置 Opus 编码器；`FLAG_SECURE` 恒黑屏；Android 15 `CastForegroundService` 含 `dataSync` 面临 6 小时 `RemoteServiceException` 崩溃风险。 | **P0** 联动 `CastDaemon` 改造修 `probeActivation()`、加载 `services.jar` 修物理熄屏并回传结果、移除 `CastForegroundService` `dataSync` 并补 `onTimeout()`；**P1** 换用 `IActivityTaskManager.moveRootTaskToDisplay` + Web 端透出分品牌告警；**P2** Android 8–9 音频降级提示与 Android 16 `compileSdk=36` 跟进。 |
| **第 10 项（R2）**<br>[用户手册与 README 更新](../../web/index.html) | **已完成交付并通过单测守护**：将第 9 项的 9 系统条目、4 级徽章、Android 8–16 版本分层、纯血鸿蒙不支持声明与各品牌一次性设置指南完整同步至网页用户手册与 `README.md`，100% 忠实现网双模激活，无虚构激活方式。 | `web/index.html`（`#manual-modal` Tab 4 `brands` `L446–642`、Tab 1 跨页跳转 `L320`、Tab 5 FAQ Q3/Q5 `L674–685`、`#download-compat-notice` 独立静态提示 `L280–283`、`#webusb-modal` 三星提示 `L227`）；`web/src/styles/main.css`（`L1601–1753` 双主题 WCAG AA 徽章）；`README.md`（`L18` 音频链路修正 + `L109–123` 9 行总表）；`web/test/manualBrands.test.ts`（7 项自动化结构/一致性/样式/保真单测）。 | 保持 `manualBrands.test.ts` 长期作为 CI 门禁；后续若在工程落地中新增可选激活后端或调整支持等级，须同步更新手册与测试基线。 |
| **第 11 项（R3）**<br>[激活方式对比](./11-activation-methods-comparison.md) | 三者权限**完全等价（UID-2000 `shell`）**。面向 90%+ 主流 Android 11–16 非 Root 车主，**现网「内置无线调试（主）+ WebUSB/CLI `adb 5555`（兜底）」双模组合综合效果最好**（零第三方 App 依赖、激活后可关无线调试零局域网敞口、`setsid` 脱离 `adbd` 支持 4G/5G）。**P0/P1 不接 Shizuku**（非 Root 同样需 Wi-Fi 重激活、Binder 1 MB 上限不能传视频、上游更新趋缓且社区分支碎片化）。 | 实证 6 项现网缺陷：`probeActivation()` 仅查 `BOOT_COUNT`（且未改 `CastDaemon.handleClient()` 前裸连 `27183` 会触发 `L129` 劫持音频与 `L153` 误亮屏）；`127.0.0.1:27183` **零鉴权本地提权漏洞** + 单客户端死锁（且 `untrusted_app → shell` 抽象 `LocalServerSocket` 会被 SELinux 阻断）；`ensureDaemonAndConnect()` 漏 `KEY_LAST_CONNECT_PORT`；`LocalAdbClient` 无 `soTimeout`；`readDaemonLoop()` 断链静默黑屏；回环 3× 校验与 ≥5× 拷贝。 | **P0** 保留 `127.0.0.1` 回环 TCP 并加 256-bit CSPRNG + 首包 HMAC-SHA256 握手 + `replace-old-client`（严禁 CLI 传密钥），联动实现安全 `probeActivation()`；**P1** 补缓存端口、`soTimeout=8_000`、断链自愈并原地去除回环冗余校验拷贝；**P2** 按需无侵入检测 Shizuku（服务 Root+Sui）。 |
| **第 12 项（R3）**<br>[手机热点卡顿排查](./12-hotspot-stuttering-troubleshooting.md) | **不是单纯的“手机热点吞吐不够”**（`host` 单屏仅 ~4.1 Mbps），而是**「热点物理/系统毛刺（2.4 GHz/蓝牙 PTA 仲裁、5G 切塔、温控、锁屏）× 本项目 6 级零缓冲/跨槽放大器（主放大器）× 车机侧因素（mDNS 误走 TURN、STA 省电/软解）」三因素耦合**。 | 揭露现网诊断 3 大盲区：`#diag-audio` 读 RTP `packetsLost` 在 DataChannel 音频下恒报 `0`、`#diag-bitrate` 展示的 `45 fps` 因编码器锁死 30 fps 失真、`VirtualDisplaySession.kt:347` `System.err.println` 被重定向至 `/dev/null`。交付 **Phase 0–5 可执行排查手册**（30 s 诊断快检 → 4 组 A/B 单变量隔离 → `ping`/`iperf3` → 5 组真实 `adb logcat` 与 `dumpsys` → 笔记本 Chrome 对照 → 8 类症状唯一归因矩阵）。 | **P0/P1** 落地每槽独立通道/重组、丢 P 帧缺口闭环、CBR、解锁 `maxFps`、1 s 高频 ABR、`AV_BACKPRESSURE_STATS`、修 `#diag-audio` 统计并将 `System.err.println` 改 `Log.e`；**P2** 注册 `addThermalStatusListener()` 温控降码率预警。 |
| **第 13 项（R4）**<br>[国内公网穿透方案](./13-china-network-traversal.md) | 公网体验瓶颈在**跨海媒体中继（Cloudflare TURN 80–250 ms+）**而非信令控制面。综合性能、成本与合规最优解：**保留 CF Workers/DO 控制面 + 在国内 BGP 轻量云自建 `coturn` 启用 `hybrid-turn`**（**零代码改动**，RTT 降至 **15–45 ms**，个人月成本 ¥3–45，3478/5349 免 ICP 备案，CF TURN 留作 443 与故障兜底）。商业 RTC 需重写且贵 2–7.5×；Tailscale/EasyTier 需车机装 TUN 客户端不可用；FRP 无法代理动态 UDP TURN。 | `worker/src/turn.ts:38–44, 75–99, 208–299` 已原生预埋逗号多 URL `CUSTOM_TURN_URL`、coturn HMAC-SHA1 `CUSTOM_TURN_SECRET` 与 `hybrid-turn` 排序；国内云按出向计费（2 Mbps ≈ `0.90 GB/h`）；发现 `videoDecoder.ts:94, 104–107` 存在 `relay` 1.8 Mbps 写死封顶与 `80<rttMs<=140` `maxFps=45` 倒挂。 | **P0 零代码落地**：部署国内 BGP 轻量云 `coturn`（配 `external-ip` + `denied-peer-ip`）并 `wrangler secret put` 注入 `CUSTOM_TURN_URL`/`CUSTOM_TURN_SECRET`/`ACCESS_PASSCODE`；**P1** 低 RTT（`<60 ms`）国内 `relay` 放宽 ABR 至 `2.6–3.0 Mbps`；**P2** 多地域 `coturn` + 备案后 EdgeOne/ESA。 |
| **第 14 项（R5）**<br>[Apple CarPlay 可行性](./14-apple-carplay-feasibility.md) | **明确不可行**：纯车机内置浏览器既不能充当 Apple CarPlay 接收端，iPhone 也无法作为本项目对等发送端（强行妥协仅能实现单屏亮屏“只看不可控”+ DRM 黑屏 + $99/年审核）。 | 全仓零 iOS/CarPlay/MFi 代码；CarPlay 接收端硬性依赖 MFi Auth IC（Apple 仅授权车厂/Tier-1/合规硬件商）、USB Role Switch/NCM 或 5 GHz SoftAP + mDNS + HAP/FairPlay，WICG WebUSB 仅 Host 且禁受保护类；iOS 沙盒严禁跨 App 触控注入、后台多虚拟屏与熄屏录屏（即使 iOS 27+ `ScreenCaptureKit` 解除旧版 ReplayKit ~50 MB 扩展内存墙，仍无法反控或突破 DRM）。 | **坚决不立项 CarPlay 接收端，放弃 iOS 对等开发**；采纳**路径 (a)+(c)**：聚焦 Android 差异化护城河，在 README/手册明示仅支持 Android 8.0+，并为 iPhone 车主按车型提供硬件盒子避坑指引（原厂 CarPlay/CarLife 口选常规 MFi 盒子 ¥100–350；蔚来/特斯拉封闭浏览器车机仅可用 T2C 类网页推流盒子 ¥300–600）。 |
| **第 15 项（R6 + 两次追问）**<br>[竞品 `castvehicle` 实证剖析](./15-castvehicle-analysis.md) | 与本项目协议高度同源（同 `0xAA55`+`0xFB`、`avc1.640029`、`decodeQueueSize>5`、40 Hz WAV 锚点），闭源商业（免费 1 路/VIP 3 路，`targetSdk=29`）。<br>• **车机热点 LAN 机制**：**无手机端本地 HTTP/WS 服务**，而是云端 Socket.IO 信令 + **零 TURN** + 无 2.5 s 截断 `getUserMedia({audio:true})` mDNS 解掩码 + 严格 `typ host`-only 过滤 + `CHANGE_NETWORK_STATE`/`CHANGE_WIFI_MULTICAST_STATE`。<br>• **免“无限制”锁屏保活**：未加密 `scrcpy-server.jar` 调用 UID-2000 **`IDeviceIdleController.addPowerSaveWhitelistApp`**（加白 App + `shell`）+ UID-2000 **`IPowerManager.acquireWakeLock(FULL_WAKE_LOCK 0x1a)`** + `SurfaceControl` 熄屏 + `targetSdk=29`（激进 OEM 仍留 10 品牌排障引导）。<br>• **性能对比**：竞品凭零 TURN 抢跑 + Binder `Surface` 零拷贝 + 原生 WebRTC `AudioTrack`(NetEQ) 在纯 LAN 体感更稳；本项目赢在开源 3 屏免费、4G/5G 公网穿透与 `targetSdk=35` 合规。 | 只读实证抓取 `https://www.castvehicle.com/`（`main-DFfnLUAl.js`、`webusbActivate-CiJ_J9YP.js`）与 `com.tpzk.mobile` v3.2（`versionCode=25`, `SHA-256: 15872774...4da`, `targetSdk=29`）及未加密 `assets/scrcpy-server.jar`（176 类：`DeviceIdleController.java:23–43`、`PowerManager.java:59–90`、`CarlifeScrcpy.java:165–169, 236, 525`、`OpenGLControler`、`Workarounds.isOppoFamily`）；`com.wq.phonewebrtc.*` 严守合规边界标注 `[受限于百度加固未直接观测]`。本项目其实**已有** `unmaskLocalIpCandidates`，但被 `2_500 ms` 截断锁死 + 无 Host-First 窗致 TURN 抢跑。 | **切勿降 `targetSdk=29` 或删 TURN**。<br>**P0** `CastDaemon` 引入 UID-2000 Doze 加白 + `PARTIAL_WAKE_LOCK`；`CastForegroundService` 移除 `dataSync`；WebRTC 加 **1.5–2.0 s Host-First 窗** + 修 `unmaskLocalIpCandidates` 锁死 + 补双网权限。<br>**P1** 移植 OPPO 音频适配与 `isAllZero()` 静音门控、评估回迁原生 WebRTC `AudioTrack`(NetEQ)。<br>**P2** 评估 Binder `Surface` 零拷贝 IPC。 |
| **第 16 项（历史提案）**<br>[原生媒体迁移](./16-libwebrtc-native-media-migration-architecture.md) | 两阶段协商进入新设计。压缩帧透传、自动关轨、性能收益等原假设未经验证。 | WebRTC 编码前适配可能丢帧。交互恢复、功耗与兼容性须实测。 | 依[第 17 篇开发入口](../design/17-native-media/README.md)与[验收表](../design/17-native-media/acceptance.md)执行。 |

---

## 3. 跨议题优先级落地路线图（P0 / P1 / P2）

以下路线图对第 8–15 项（M1–M5）的重叠建议完成去重与依赖编排，开发者可直接按阶段拆解实施 Sprint：

### P0 — 立即可落 / 高危止血与最高 ROI 体验跃升（预计 1–2 周，零破坏性重写）

| 编号 | 落地项 | 来源报告 | 核心目标文件 / 配置 | 关键实现细节与避坑红线 |
| :---: | :--- | :---: | :--- | :--- |
| **P0-1** | **零代码接入国内 BGP `coturn`（启用 `hybrid-turn`）** | `13` | `worker/`（`wrangler secret put`: `CUSTOM_TURN_URL`, `CUSTOM_TURN_SECRET`, `ACCESS_PASSCODE`）+ 国内轻量云 `/etc/turnserver.conf` | **零代码改动**；开放 `3478/udp,tcp` + `5349/tcp`（免 ICP 备案），配置 `external-ip=<公网>/<内网>` 与 `denied-peer-ip` 防 SSRF；保留 CF TURN 作 `443` 兜底与故障切换，公网中继 RTT 从 `80–250 ms+` 降至 `15–45 ms`。 |
| **P0-2** | **车机热点 LAN 优先建连（Host-First 窗 + mDNS 解掩码修复 + 双网权限）** | `15`, `12`, `13` | `web/src/core/webrtc.ts:578–606, 667–754`<br>`web/src/main.ts:1670–1673`<br>`WebRtcCastManager.kt:177–204`<br>`AndroidManifest.xml:4–16` | ① 会话前 **1.5–2.0 s** 仅放行 `host`/私网 `prflx` 探测，超时再注入 TURN（与 P0-1 组成“车机热点零抢跑 + 跨网国内 TURN”双赢方案）；② 修复 `unmaskLocalIpCandidates(2_500)` 超时即永久锁死 `localIpUnmaskAttempted = true`，支持异步授权后自动 ICE Restart；③ 补齐 `CHANGE_NETWORK_STATE` 与 `CHANGE_WIFI_MULTICAST_STATE`（若调用 `requestNetwork(TRANSPORT_WIFI)` **必须省略 `NET_CAPABILITY_INTERNET`** 且**严禁进程级 `bindProcessToNetwork(wifi)`**，避免阻断公网信令）；④ `#diag-modal` 透出 ICE-TCP `protocol`/`tcpType`。 |
| **P0-3** | **UID-2000 系统级锁屏保活 + 移除 `CastForegroundService` `dataSync`（防 Android 15 6h 崩溃）** | `15`, `09` | `CastDaemon.kt`<br>`HiddenApi.kt`<br>`AndroidManifest.xml:38, 43`<br>`CastForegroundService.kt:144–145`<br>`WirelessPairingService.kt` | ① `CastDaemon` 启动/接入时经 `runCatching` 反射 `IDeviceIdleController.addPowerSaveWhitelistApp("com.niocast.cloud")` + `"com.android.shell"`（高版本反射受限时可回退 UID-2000 `cmd deviceidle whitelist +<pkg>`，持久化写入 `deviceidle.xml`）；② 投屏活跃期经 `IPowerManager.acquireWakeLock` 持 `com.android.shell` 唤醒锁，**默认使用 `PARTIAL_WAKE_LOCK [0x1]`**（因物理电源键进入 `WAKEFULNESS_ASLEEP` 后 AOSP 会忽略 `FULL_WAKE_LOCK [0x1a]`，仅在显示 HAL `POWER_MODE_OFF` 软熄屏场景按需实测验证 `FULL_WAKE_LOCK`，断开必 `finally` 释放）；③ 从 `CastForegroundService` 移除 `dataSync` 仅保留 `mediaPlayback`，并为 `CastForegroundService` 与 `WirelessPairingService` 均覆写 `Service.onTimeout(int, int)` 主动 `stopSelf()` 防御。 |
| **P0-4** | **`CastDaemon` 回环安全加固 + 安全 `probeActivation()` 真探活（必须联动）** | `11`, `09` | `CastDaemon.kt:58–158`<br>`PrivilegeManager.kt:55–62, 85–107`<br>`CastForegroundService.kt:319, 350, 403` | ① 保留零 SELinux 风险的 `127.0.0.1` 回环 TCP（勿用 `untrusted_app → shell` 抽象 `LocalServerSocket`），引入 **256-bit CSPRNG 密钥**（经环境变量/`stdin`/Binder 传递，**严禁 CLI 参数**）+ 首包 HMAC-SHA256 握手 + 鉴权后 `replace-old-client`；② **严禁未改造 `handleClient()` 就做裸 TCP `isPortListening` 探活**（否则误触发 `L129` `audioCapture.start()` 与 `L153` 误亮屏并在 `backlog=5` 留僵尸连接）：须先延迟初始化并加轻量 `PING` 探针，已有活跃 `daemonSocket` 时短路返回，无线探活失败时先回落查 `127.0.0.1:5555`（`PrivilegeManager.kt:100`）再报需重激活。 |
| **P0-5** | **视频管线核心止血：分槽通道 + PR-SCTP 1 次重传 + 4 大花屏/叠音/帧率/CBR 修复** | `08`, `12`, `13`, `15` | `WebRtcCastManager.kt:55–69, 278–355`<br>`shared/src/framing.ts:231–336`<br>`CastDaemon.kt:48, 109–122, 232–244`<br>`VirtualDisplaySession.kt:29, 132–279`<br>`web/src/core/videoDecoder.ts:70–310`<br>`web/src/core/audioPlayer.ts:183–193`<br>`web/src/core/displaySlot.ts:108–112` | ① 拆分为每槽独立视频通道（`video_0/1/2`）与独立 `frameSeq`/`FrameReassembler`，配置 **`ordered = true, maxRetransmits = 1`**（复用 dcSCTP 原生流内重排；保持 `MAX_FRAG_BYTES = 8_192/4_096`，**严禁无 FEC 盲缩至 ~1,150 B** 触发 `uint8 fragTotal = 255` 溢出）；② 修复 4 大 Bug：手机端弃 P 帧同步递增 `frameSeq`/上游缺口闭环、`decodeQueueSize > 5` 弃帧置 `hasKeyFrame = false` + `requestKeyFrame(displayName)` 按槽隔离 + RTT 自适应 IDR 节流 `clamp(Math.round(rttMs * 3), 300, 900)` ms、`audioPlayer.ts:184–193` 回弹停止旧 `AudioBufferSourceNode`、`DisplaySlot` 补绑 `onError`；③ 开启 `BITRATE_MODE_CBR`（能力探测兜底）、修复 `VirtualDisplaySession` 30 fps 锁死与 `resize()` 4 编并发、统一 `24/30/60 fps` 消除 `45 fps` 拍频并修 `videoDecoder.ts:104–107` 倒挂。 |
| **P0-6** | **激活 `AV_BACKPRESSURE_STATS` 遥测、修复诊断盲区与 Android 14+ 物理熄屏** | `08`, `09`, `12`, `15` | `shared/src/protocol.ts:213–220`<br>`web/src/core/webrtc.ts:167–175, 887–1030`<br>`VirtualDisplaySession.kt:347`<br>`HiddenApi.kt:411–454`<br>`CastDaemon.kt:228–231`<br>`web/src/main.ts:755–786, 1544` | ① 落地 `AV_BACKPRESSURE_STATS`（500 ms–1 s 回传队列/弃帧/实编码 FPS/温控）、修 `webrtc.ts:988–999` `sendControl()` 失败覆写 ABR 缓存、修 `#diag-audio` 改用 `ptsUs` 统计 DataChannel 真实丢包、`VirtualDisplaySession.kt:347` `System.err.println` 改 `Log.e("CastDaemon", ...)`；② `HiddenApi.kt:435` 通过 `PathClassLoader` 加载 `/system/framework/services.jar` 反射 `DisplayControl`，并将熄屏布尔结果回传网页端展示真实 Toast。 |

### P1 — 核心流畅度架构、音频抗抖动与多机型健壮性（预计 2–4 周）

| 编号 | 落地项 | 来源报告 | 核心目标文件 | 关键目标与收益 |
| :---: | :--- | :---: | :--- | :--- |
| **P1-1** | **Web 预解码 `EncodedVideoChunk` 抖动队列 + 1-Slot `rAF` VSync + 触控/观影双模式自适应** | `08`, `12` | `web/src/core/videoDecoder.ts`<br>`web/src/core/inputController.ts`<br>`web/src/core/displaySlot.ts` | 触控交互态自动收紧至 `+0–16 ms`、流畅观影态 `+30–80 ms`（**严禁解码后缓存 `VideoFrame`** 防 GPU 池死锁）；加 10–30 s 慢速时钟漂移追踪吸收 20–100 ppm 晶振偏差；评估 `desynchronized` 开关与 `OffscreenCanvas` Worker；合并 `inputController.ts` 双次 `getBoundingClientRect()`。 |
| **P1-2** | **统一音视频 `CLOCK_MONOTONIC` 时钟 + 音频抗抖动与 OEM 适配升级** | `08`, `12`, `15` | `AudioCaptureSession.kt`<br>`web/src/core/audioPlayer.ts`<br>`WebRtcCastManager.kt:46`<br>`web/src/core/webrtc.ts:73` | ① 移植 `scrcpy` 经实证有效的 **OPPO/一加/realme `AudioRecord` 适配**、Android 11 音频绕过与 8B 步长 `isAllZero()` 静音门控；② **二选一升级播放端抗抖动**：*(a)* 评估将系统音频迁回原生 WebRTC `AudioTrack`（直享 Chromium **NetEQ** 自适应抖动与 PLC），或 *(b)* 在 `audioChannel` 侧用 `AudioRecord.getTimestamp(TIMEBASE_MONOTONIC)`（降级必用 `System.nanoTime()/1000L`，**严禁 `elapsedRealtimeNanos()`**）统一时钟 + `AudioWorklet` 环形缓冲；同步清理两处过时 `AudioTrack` 类注释。 |
| **P1-3** | **500–1,000 ms AIMD ABR + 释放低延迟国内 `relay` 上限 + 消除回环 3×/4× 校验拷贝** | `08`, `11`, `12`, `13` | `web/src/core/webrtc.ts`<br>`web/src/core/videoDecoder.ts:89–107`<br>`PacketProtocol.kt`<br>`CastForegroundService.kt:536–561`<br>`CastDaemon.kt:101–124, 301` | ① ABR 缩至 500–1,000 ms 并综合峰值 RTT + gap 率 + Android 背压；当 `relay` 且 `rttMs < 60 && drops === 0` 时放宽码率上限至 `2.6–3.0 Mbps`；② 在已鉴权 `127.0.0.1` 回环 TCP 上直接改精简二进制头，消除 3×/4× 冗余软件校验和与多余 `ByteArray` 拷贝；缓存 `CastDaemon` 触控逻辑尺寸消除 62.5 Hz 同步 Binder IPC。 |
| **P1-4** | **激活/重连健壮性 + 国产 OEM 运行时体验增强** | `09`, `11`, `12` | `PrivilegeManager.kt:179–186, 234–249`<br>`LocalAdbClient.kt:80–93`<br>`CastForegroundService.kt:511–577`<br>`HiddenApi.kt:558–566`<br>`web/src/main.ts:712–753` | ① `ensureDaemonAndConnect()` 补齐 `KEY_LAST_CONNECT_PORT` 兜底；`LocalAdbClient` 补 `soTimeout = 8_000`；`readDaemonLoop()` 断链自动重拉或上报错误；② 替换 Android 12+ 废弃的 `am stack list`/`move-stack` 为 `IActivityTaskManager.moveRootTaskToDisplay`；③ Web 端 `updatePhoneStatusCard()` 渲染已上报的 `xiaomiSecurityAdbInputEnabled` 及分品牌定向横幅；④ 注册 `PowerManager.addThermalStatusListener()` 温控降码率预警与 2.4 GHz SoftAP/蓝牙共存提醒。 |

### P2 — 中长期架构演进、多地域扩展与产品边界维护（按需立项）

| 编号 | 落地项 | 来源报告 | 实施说明与立项门禁 |
| :---: | :--- | :---: | :--- |
| **P2-1** | **Binder `Surface` 零拷贝 GPU IPC 评估** | `15`, `11` | 参考 `castvehicle` `ScrcpyProvider` → `OpenGLControler` 模式，经 SELinux 合规 `ContentProvider` Binder 传递 `Surface` 彻底取消回环 TCP 视频序列化（需权衡 App 重启时与守护进程耦合恢复的复杂度）。 |
| **P2-2** | **原生 WebRTC RTP `MediaStreamTrack` 单槽位原型验证** | `08` | **门禁条件**：仅当目标主力车机浏览器（如 NioBrowser）实测支持 `RTCRtpReceiver.jitterBufferTarget`（Chromium ≥ 124）、3 路 `<video>` 硬解无异常且弱网流畅度收益 ≥ 30% 时才启动全量迁移。 |
| **P2-3** | **国内多地域 `coturn` + ICP 备案后 EdgeOne/ESA 加速** | `13` | 面向 10–100+ 人车友群扩展时，部署华东/华南/华北多节点 `coturn` + Worker 按区路由；主域名完成 ICP 备案后按需接入 EdgeOne/ESA 加速首屏/信令并视需开放 `443/tcp` TURNS。 |
| **P2-4** | **可选无侵入 Shizuku + iOS/CarPlay 边界文档 + Android 8–9/16 跟进** | `11`, `09`, `14` | ① 仅在运行时检测到 `Shizuku.pingBinder()` 时展示可选按钮（服务 Root+Sui 自动开机用户，未安装设备零感知）；② 在 `README.md` / 用户手册补充 iOS / Apple CarPlay 不支持声明及按车型区分的硬件盒子避坑指引（`14` 路径 a+c）；③ 补充 Android 8–9 无内置 Opus 编码器降级提示、后续升级 `compileSdk = 36` 跟进 Android 16 上游 `scrcpy` 补丁，并保留“停用子进程限制”作为可选防御项。 |

---

## 4. 跨报告协同与口径统一说明

8 项调研由多主题并行产出并在汇总阶段完成了逐项交叉校验，以下 4 组关键技术口径已统一：

1. **传输重排与 IDR 节流参数（[`08`](./08-performance-latency-smoothness.md) ↔ [`12`](./12-hotspot-stuttering-troubleshooting.md)）**：
   - `08` 面向 LAN + STUN + TURN 全场景，建议 P0 采用每槽独立视频通道（`video_0/1/2`）并设 `ordered = true, maxRetransmits = 1`（复用 `dcSCTP` 原生流内重排），配合 RTT 自适应 IDR 节流 `clamp(Math.round(rttMs * 3), 300, 900)` ms；`12` 聚焦手机热点 LAN 排查，给出的单通道 JS `15–30 ms` 重排窗口与 `350–400 ms` 节流属于纯 LAN 场景特例。统一工程落地以 `08` 的通解为准。
   - 两份报告在**严禁无 FEC 盲目将 `MAX_FRAG_BYTES` 缩至 `1,150–1,200 B`**（否则 300 KB IDR 将撞击 `uint8 fragTotal = 255` 静默丢帧并放大 ~7× 回调开销）上完全一致。
2. **帧率梯队与国内低延迟 `relay` 码率（[`08`](./08-performance-latency-smoothness.md) ↔ [`13`](./13-china-network-traversal.md)）**：
   - 两份报告均检出 `web/src/core/videoDecoder.ts:104–107` 在 `80 < rttMs <= 140` 区间误将非 `host` 路径抬升至 `45 fps` 的逻辑倒挂。统一路线图采纳 `08` 更彻底的 **`24/30/60 fps`** 帧率梯队（彻底消除 `45 fps` 在 60 Hz 车机屏上的 `1:2:1:2` 拍频卡顿），同时保留 `13` 对低 RTT（`<60 ms` 且 `drops === 0`）国内 `relay` 放宽至 `2.6–3.0 Mbps` 的码率优化。
3. **车机热点 LAN 优先与国内公网中继的互补闭环（[`15`](./15-castvehicle-analysis.md) ↔ [`13`](./13-china-network-traversal.md)）**：
   - `15` 提出的 **1.5–2.0 s Host-First 延迟 TURN 窗**（与修复 mDNS 解掩码锁死）确保车机热点拓扑下像 `castvehicle` 一样稳走 `<5 ms` LAN 直连且不被 TURN 抢跑；一旦超出 1.5–2.0 s（如 4G/5G 跨网或严格 AP 隔离热点），则由 `13` 落地的 **国内 BGP `coturn` `hybrid-turn`** 接管（`15–45 ms` RTT，CF TURN 留作 443/兜底），实现“LAN 确定性 + 跨网低延迟”兼得。
4. **OEM 后台存活、Android 15 FGS 超时、PPK 作用范围与安全探活（[`09`](./09-android-oem-compatibility.md) ↔ [`11`](./11-activation-methods-comparison.md) ↔ [`15`](./15-castvehicle-analysis.md)）**：
   - **Android 15 FGS 6 小时超时**：已依据 AOSP `ActiveServices.getTimeLimitedFgsType()` 统一口径并修正 `09`——组合包含 `dataSync` 的 `CastForegroundService`（`mediaPlayback|dataSync`）**不豁免** 24 小时累计 6 小时限制，且因未覆写 `Service.onTimeout(int, int)` 超时将触发致命 `RemoteServiceException`，故统一列为 **P0 移除 `dataSync` + 双服务补 `onTimeout()`**。
   - **AOSP Phantom Process Killer 范围**：已统一口径并修正 `09`——AOSP `PhantomProcessList` 为**全局** 32 个普通应用 UID（`>= FIRST_APPLICATION_UID`）后台子进程上限，`SHELL_UID (2000)` 下的 `CastDaemon` 不在标准 AOSP 清理范围内，真正威胁来自 OEM 内存/省电守护、LMKD 与 `adbd` 重启；Android 14+「停用子进程限制」保留为无害防御性开关（用户手册与 `manualBrands.test.ts` 保持兼容）。
   - **安全 `probeActivation()` 探活**：已统一口径并修正 `09`——严禁在未改造 `CastDaemon.handleClient()` 前做裸 TCP `isPortListening` 探活（防误劫持音频、误亮屏与 `backlog=5` 僵尸连接），必须与 `11` §4 的鉴权/`PING` 改造、活跃 socket 短路及 `5555` 回落联动实施。
   - **免“无限制”锁屏保活**：结合 `09` §4.2 的现状诊断与 `15` §4.2 的实证结果，明确通过 UID-2000 Doze 自动加白 + UID-2000 `PARTIAL_WAKE_LOCK` 在守住 `targetSdk = 35` 合规底线的前提下改善默认锁屏存活，同时保留用户手册中的各品牌后台设置作为激进国产 OEM 兜底。

---

## 5. 验收与复现基线

### 5.1 仓库级自动化核验命令

本次交付物涵盖 `docs/research/` 技术调研文档与第 10 项用户手册及自动化测试更新，须通过仓库全量类型检查、单元测试（含 `web/test/manualBrands.test.ts` 7 项手册一致性守护测试）与生产构建：

```bash
npm run typecheck && npm test && npm run build
```

### 5.2 范围边界声明

- **零非预期业务逻辑变更**：本次 8 项调研与用户手册更新任务**未修改**任何 `android/`、`worker/`、`shared/` 或 `web/src/` 运行时业务逻辑代码（除第 10 项用户手册所需 `web/index.html`、`web/src/styles/main.css`、`README.md` 与 `web/test/manualBrands.test.ts` 外，其余全部为 `docs/research/*.md` 调研交付物）。
- **路线图决策属性**：第 3 节所列 P0 / P1 / P2 工程改造项均为面向项目开发者的可执行架构决策与排期输入，待项目负责人评审确认后进入后续独立开发迭代（并按各报告所附真机/实车验证脚本逐项验收）。
