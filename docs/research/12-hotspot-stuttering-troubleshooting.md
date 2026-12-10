# 车机连接手机热点偶发卡顿：根因拆解与分步排查手册

> **文档编号**：R3 / 第 12 项  
> **目标读者**：`android-screen-cast`（NIO Cast）项目核心开发者与现场排障工程师  
> **核心问题**：当车机连接手机 Wi-Fi 热点进行投屏并出现**偶发卡顿 / 画面定格 / 掉帧感**时，**这是否是手机热点本身的性能问题？** 如何精准区分手机热点、本项目链路代码与车机浏览器三方责任？

---

## 1. 核心结论（TL;DR）

1. **直接回答：“车机连接手机热点偶发卡顿，是手机热点性能问题吗？”**
   - **明确结论：不是单纯的“手机热点带宽/吞吐性能不够”，而是「手机热点瞬时射频/共存/温控抖动（物理诱因）× 本项目零缓冲/无序分片链路对微小抖动的剧烈放大（主放大器）× 车机 Wi-Fi STA 与浏览器渲染瓶颈（终端侧因素）」三因素耦合的结果。**
   - **量化事实**：本项目 `host`（LAN 直连）单屏自适应码率目标仅 **4.0 Mbps** 视频（`web/src/core/videoDecoder.ts:89–96`）+ **96 kbps** Opus 音频（`AudioCaptureSession.kt:26`）≈ **4.1 Mbps**。即便是基础 2.4 GHz 802.11n 手机热点也能稳定输出 30–50 Mbps，5 GHz 802.11ac/ax 热点更可达 100–400+ Mbps。因此，**稳态吞吐量绝不是瓶颈**。
   - **真正的卡顿机制**：
     1. **诱因（手机热点非稳态毛刺）**：车内场景下的 **2.4 GHz 热点与车载蓝牙（A2DP/HFP）PTA 同频仲裁**、**5G 行车切塔与 SoftAP 共存信道避让**、**无线充/暴晒+5G+热点+硬编触发 `THERMAL_STATUS_MODERATE/SEVERE` 降频**、以及 **`WIFI_MODE_FULL_LOW_LATENCY` 对 SoftAP 完全无效**，会周期性制造 **30–150 ms 瞬时抖动或 0.5%–3% 突发丢包**。
     2. **主放大器（本项目代码 6 级级联放大缺陷）**：上述微小的无线毛刺（甚至 **0% 丢包、仅小帧乱序超车**）会被现有代码直接放大为 **0.5–2.0 秒的肉眼彻底冻结**——包括：未设 `KEY_BITRATE_MODE` 致 VBR IDR 尖峰 80–200 KB（拆分 10–25 片 8 KB SCTP 消息）、`FrameReassembler` 3 屏共享且乱序即判 `gap = true`、1,200 ms 关键帧冷却 + 2,000 ms GOP 冻结、ABR 仅每 3 秒采样单点 RTT 且对网络丢包完全失明、手机端 `128 KB` / `28 帧` 队列在 `frameSeq` 递增前静默丢 P 帧 + `DisplaySlot` 未绑定 `onError` 致 250 ms 静默重置、以及同步 `ctx.drawImage` 无 rAF/抖动缓冲。
     3. **终端侧因素（车机浏览器与 STA）**：浏览器 mDNS（`*.local`）掩码未解除导致**误走公网 TURN 中继（`relay`）**、车机 Wi-Fi STA 省电（DTIM/PS-Poll）与金属中控遮挡、老旧车机 Chromium 无硬解回退软解（`decodeQueueSize > 5`）或主线程抢占。

2. **现场最快止血手段（30 秒内验证）**：
   - 先打开网页左侧栏 **「网络」**（`#btn-diagnostics`）确认 `#diag-ice-path` 确为 **`LAN 直连 (host)`** 而非 `公网 TURN 中继 (relay)`；
   - 将手机热点强制切换至 **5 GHz**、避开无线充电与暴晒、熄屏仅使用网页 **「熄屏」**（`#btn-screen-toggle`）而非按物理电源键锁屏；
   - 顶部 `#quality-select` 从 `画质: 公网自适应` 暂切为 `画质: 均衡 2.5M / 45fps` 或 `画质: 省流 1.2M / 30fps`，可立即验证是否属于“VBR 尖峰 + 8 KB 分片放大无线抖动”。

3. **代码侧根治方向**：优先修复 **P0 链路放大器**（独立槽位 `FrameReassembler` + 短时乱序窗口、`KEY_BITRATE_MODE` 限峰值、ABR 接入真实丢包/gap 率、手机端丢帧同步递增 `frameSeq` 或等待下个 IDR），并激活已定义但未启用的 **`CTRL_CMD.AV_BACKPRESSURE_STATS`** 与 `#diag-modal` 真实指标补齐。

---

## 2. 基于本项目代码的现状基线

### 2.1 端到端媒体管线与关键阈值基线

| 链路环节 | 关键实现与现网常量 | 源码位置 | 对偶发卡顿的直接影响 |
|---|---|---|---|
| **编码器配置（手机 `CastDaemon`）** | `KEY_I_FRAME_INTERVAL = 2`（2 秒 GOP）、`KEY_REPEAT_PREVIOUS_FRAME_AFTER = 100_000`（100 ms 静态保活=10 fps）、`KEY_MAX_B_FRAMES = 0`、`KEY_PREPEND_HEADER_TO_SYNC_FRAMES = 1`、`KEY_LOW_LATENCY = 1`；**未设置 `KEY_BITRATE_MODE`** | `VirtualDisplaySession.kt:255–279` | 硬件编码器默认走 VBR，场景切换/IDR 瞬间输出 **80–200 KB** 突发帧，极易打爆无线空口与发送缓冲 |
| **活跃会话帧率锁死** | `CastDaemon.currentMaxFps` 初始 `30`；收到 `BITRATE_CONTROL` 仅更新 `currentMaxFps`（只对新开槽生效），`VirtualDisplaySession.updateBitrate()` 仅下发 `PARAMETER_KEY_VIDEO_BITRATE` (+ 可选 `PARAMETER_KEY_REQUEST_SYNC_FRAME`) | `CastDaemon.kt:48, 232–244`<br>`VirtualDisplaySession.kt:216–229` | 只要启动阶段 `OPEN_APP` 早于首个 `BITRATE_CONTROL` 到达，`display_0` 即被锁死在 **30 fps**；且后续任何 ABR 或画质预设的 FPS 变更**对已运行视频槽均不生效**（即便 `#diag-bitrate` 显示 `4.00 Mbps @ 45 fps`） |
| **守护进程出队缓冲** | `MAX_OUTBOUND_QUEUE = 28`（`LinkedBlockingDeque`），回环 `sendBufferSize = 256 KB`；队列满时静默淘汰最老非优先帧（`!isKey`，`AUDIO_OPUS` 与 IDR 为优先帧） | `CastDaemon.kt:36, 68, 82, 101–124` | 零日志、零计数；被丢弃的 P 帧从未进入 `WebRtcCastManager`，导致接收端序列号仍然连续 |
| **手机侧保活锁** | `FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK \| DATA_SYNC`、`PARTIAL_WAKE_LOCK`（12h, `"niocast:cast_wakelock"`）、`WifiManager.WIFI_MODE_FULL_LOW_LATENCY`（`"niocast:wifi_low_latency"`）、`MediaSession("NioCastSession")` | `CastForegroundService.kt:140–149, 252–295` | `WIFI_MODE_FULL_LOW_LATENCY` 仅对**前台亮屏的 Wi-Fi STA 客户端模式**有效，对手机 **SoftAP 热点完全无效** |
| **WebRTC 发送与分片** | `videoChannel` / `audioChannel` 均配置 `ordered = false, maxRetransmits = 0`；`MAX_VIDEO_BUFFERED_BYTES = 128 KB`（非关键帧 >128 KB、关键帧 >512 KB 静默丢弃），音频 >64 KB 静默丢弃；`MAX_FRAG_BYTES = 8_192`（8 KB）；3 屏共享单一 `frameSeq = AtomicInteger(0)` | `WebRtcCastManager.kt:55–56, 69, 278–289, 330–369` | ① 80–200 KB IDR 拆成 10–25 片 8 KB SCTP 消息（约 **70–175 个 UDP 包突发**）；② 丢帧发生在 `frameSeq.getAndIncrement()`（`L346`）**之前**，零日志且不触发接收端 `gap` |
| **接收端重组 (`FrameReassembler`)** | 单实例共享于 `VIDEO_0/1/2`；`fragTtlMs = 1000`, `maxPending = 64`；`deliver()` 严格校验 `frameId === (lastDeliveredId + 1) & 0xffff`，否则判 `gap = true` | `shared/src/framing.ts:231–336`<br>`web/src/core/webrtc.ts:96, 785–805` | 在无序通道上，**单分片小 P 帧超车多分片帧**或**多屏任一槽丢 1 片**，即便 0% 丢包也会连续触发 `gap = true` |
| **WebCodecs 解码与绘制** | `hasGap && !isIdr` 立即置 `hasKeyFrame = false` 丢弃后续所有 P 帧，依赖 `requestKeyFrameThrottled()`（**硬冷却 1,200 ms**）；`decodeQueueSize > 5 && !isIdr` 递增 `droppedByBacklog`；`handleFrame` 在解码回调内同步 `ctx.drawImage`（`desynchronized: true`），无 rAF/抖动缓冲；`DisplaySlot` **未传 `onError` 回调** | `web/src/core/videoDecoder.ts:138–157, 197–212, 275–310`<br>`web/src/core/displaySlot.ts:108–112` | 单片丢失或乱序 → **1.2s 冷却 / 最坏 2.0s GOP 冻结**；参考帧静默损坏触发 250 ms `recover()` 重置且完全静默不可见 |
| **ABR 自适应码率** | 每 **`3000 ms`** 调一次 `pc.getStats()`；`host` 初始锁 **`4_000_000 bps / 45fps`**；仅当单点 `rttMs > 80 / 140 / 240` 或 `droppedFramesRecent > 8 / 18` 才降档；`droppedFramesRecent` **仅统计 `decodeQueueSize > 5`**；差值 `> 250_000 bps` 才下发 `BITRATE_CONTROL` | `web/src/core/videoDecoder.ts:70–112`<br>`web/src/core/webrtc.ts:887–999`<br>`web/src/main.ts:399–400` | 对网络丢包、重组 `gap` 与手机端丢帧**完全失明**；3 秒单点 RTT 极易漏过 50–150 ms 瞬时尖峰，导致码率长期锁死在 4 Mbps |
| **Web 音频播放** | `OpusAudioPlayer` 每 20 ms 在主线程 `createBuffer` + `createBufferSource`；播放窗口 `< now + 0.005` 或 `> now + 0.22` 即拉回 `+0.04s`（**40 ms 紧缓冲**）；未用 `ptsUs` 做乱序重排 | `web/src/core/audioPlayer.ts:26, 74, 135–198` | Wi-Fi 抖动 >40 ms 即触发播放点跳变“咔哒”断续，主线程高频对象分配与绘制竞争 |
| **预留但未启用的背压统计协议** | `CTRL_CMD.AV_BACKPRESSURE_STATS = "av_backpressure_stats"`（含 `audioQueueFrames`/`audioQueueMax`/`audioDroppedFrames`/`videoBufferedBytes`/`currentBitrateBps`） | `shared/src/protocol.ts:37, 213–220`<br>`PacketProtocol.kt:30` | **两端均未收发**，导致手机侧队列与 `bufferedAmount` 背压完全黑盒 |

### 2.2 现网 `#diag-modal` 面板元素与已知误导项

排查时必须清楚界面每个字段的真实含义与代码局限（`web/index.html:39–46, 70–85, 186–208`；`web/src/main.ts:755–786, 1738–1774`）：

| 界面位置 / 中文标签 | DOM ID | 实际数据来源与排查须知 |
|---|---|---|
| 顶部状态文本 | `#conn-status` | 正常为 `LAN 直连投屏中`；ICE 瞬断时切换为 `LAN 连接波动，正在等待恢复…`（`connectionPolicy.ts:84–138`） |
| 顶部路径徽标 | `#transport-badge` | `LAN 直连` (`host`) / `公网 TURN 中继` (`relay`) / `公网 STUN P2P` (`srflx`/`prflx`) / `协商中` (`unknown`) |
| 顶部指标徽标 | `#metrics-badge` | `${rttMs}ms · ${Mbps}Mbps · ${maxFps}fps` |
| 画质下拉框 | `#quality-select` | `auto`（`画质: 公网自适应`）、`saver`（`画质: 省流 1.2M / 30fps`）、`balanced`（`画质: 均衡 2.5M / 45fps`）、`hd`（`画质: 高清 5M / 60fps`） |
| 音频路由按钮 | `#btn-audio-route` | `🔊 输出: 车机网页` / `📱 输出: 手机/蓝牙` |
| 侧边栏熄屏 / 诊断 | `#btn-screen-toggle` / `#btn-diagnostics` | `熄屏`（调用 `setDisplayPowerMode(0)` 不锁屏）/ `网络`（打开 `#diag-modal`「公网连接与传输诊断」） |
| `当前 ICE 传输路径` | `#diag-ice-path` | `${pathLabel} (${transportPath})`；热点场景**必须确认是 `LAN 直连 (host)`** |
| `本地 / 远端地址` | `#diag-ice-addrs` | 如 `host:udp 192.168.x.x ⇄ host:udp 192.168.x.1` |
| `本地 Host 候选` | `#diag-local-hosts` | 若仅见 `*.local` 说明 mDNS 未解除，需点 `#btn-unmask-lan`（「授权局域网直连」） |
| `实时 RTT 延迟` | `#diag-rtt` | 每 **3 秒**单点 `currentRoundTripTime` 快照，**会漏掉绝大多数 50–150 ms 瞬时尖峰** |
| `当前自适应码率` | `#diag-bitrate` | 显示的是 **ABR 目标下发值**（如 `4.00 Mbps @ 45 fps`），**不是实际接收码率与真实解码帧率**（活跃槽实际限 30 fps） |
| `音频接收统计` | `#diag-audio` | `包 N / 丢包 M / 抖动 K ms` —— ⚠️ **已知代码 Bug（`webrtc.ts:924–926, 1020–1025`）**：内录音频走 `audioChannel` DataChannel，但 `丢包 M` 读取的是原生 RTP `inbound-rtp.packetsLost`。尽管 `AndroidManifest.xml:13` 声明了 `RECORD_AUDIO` 且 `WebRtcCastManager.kt:222–237` 会在已授权时挂载可选麦克风 RTP `AudioTrack`，但 `MainActivity.kt` **从未在运行时申请 `RECORD_AUDIO`**，因此默认情况下 `audioInbound` 为 `null`（**恒显示 `丢包 0`**）；即便用户在系统设置中手动授予麦克风权限，统计的也只是麦克风 RTP 丢包而非 `audioChannel`（`REMOTE_SUBMIX`）内录音频丢包！而 `抖动 K` 实为 `OpusAudioPlayer.lastJitterMs`（播放缓冲深度 ~40 ms），并非网络抖动 |

### 2.3 本仓库真实日志标签清单（供 Phase 3 & Phase 4 抓取）
- **Android `adb logcat` 标签**（全部已核实存在于源码）：
  - `WebRtcCastManager`（`WebRtcCastManager.kt:54`）：ICE/PeerConnection 状态切换、`controlChannel state=...`、`Data plane unrecoverable`
  - `NioCastSvc`（`CastForegroundService.kt`）：信令断连/重连、`Ignoring signaling peerLeft(web)`、`readDaemonLoop ended with error / exited`、`wakeLock/wifiLock/mediaSession ... failed`
  - `CastDaemon`（`CastDaemon.kt:34`, `VirtualDisplaySession.kt:63, 207, 210`）：`Encoder started [display_X] WxH @ Nfps Kkbps`、`In-place resized`、`writer thread ended`、`client loop ended`（⚠️ 注意：`VirtualDisplaySession.kt:347` 的 `[VirtualDisplaySession:<name>] drain error:` 使用 `System.err.println` 输出，而 `LocalAdbClient.kt:132` 启动 `CastDaemon` 时通过 `</dev/null >/dev/null 2>&1` 将标准错误重定向至 `/dev/null`，因此 **`adb logcat` 永远看不到 `drain error`**，需按第 4.2 节改为 `Log.e("CastDaemon", ...)`）
  - `NioAudioCap`（`AudioCaptureSession.kt:23`）：`REMOTE_SUBMIX` 与 Opus 编解码异常
  - `NioHiddenApi`（`HiddenApi.kt:25`）：`setPhysicalScreenPower failed`、虚拟屏创建与尺寸设置
  - ⚠️ **当前日志盲区**：`WebRtcCastManager` 与 `CastDaemon` 丢帧时**无任何日志输出**。
- **车机浏览器 Console 前缀**：
  - `[WebRTC]`（`web/src/core/webrtc.ts:162, 554`）、`[AudioPlayer]`（`web/src/core/audioPlayer.ts:19, 42`）
  - ⚠️ **当前日志盲区**：`SlotVideoDecoder` 无 `console.*` 输出，且 `DisplaySlot`（`displaySlot.ts:108–112`）未绑定 `onError`。

---

## 3. 深度分析与方案对比

### 3.1 端到端故障放大与排查决策流程图

```mermaid
flowchart TD
    subgraph Trigger["因素一：手机热点物理/系统瞬时诱因 (30–150ms 抖动 / 0.5–3% 突发丢包)"]
        T1["2.4 GHz SoftAP + 车载蓝牙 A2DP/HFP<br/>PTA 同频仲裁抢占空口"]
        T2["行车 5G 切塔 + SoftAP 共存信道避让<br/>(Android 12+ setCoexUnsafeChannels)"]
        T3["无线充/暴晒 + 5G + 热点 + 硬编<br/>THERMAL_STATUS >= MODERATE 降频"]
        T4["WIFI_MODE_FULL_LOW_LATENCY 对 SoftAP 无效<br/>+ 误按物理键锁屏 / OEM 后台限频"]
    end

    subgraph Amp["因素二：android-screen-cast 链路放大器 (将微毛刺放大为 1–2s 冻结)"]
        A1["未设 KEY_BITRATE_MODE -> VBR IDR 突发 80–200KB<br/>MAX_FRAG_BYTES=8192 -> 拆 10–25 片 (~70–175 UDP包)"]
        A2["videoChannel (ordered=false, maxRetransmits=0)<br/>单分片丢包 或 小 P 帧超车乱序 / 3屏共享序列"]
        A3["FrameReassembler 严格判 gap=true<br/>-> SlotVideoDecoder 丢弃后续 P 帧<br/>-> 1200ms 关键帧冷却 / 2000ms GOP 冻结"]
        A4["ABR 仅 3s 单点 RTT(>80ms才降) 且对网络丢包失明<br/>-> 码率死锁 4.0 Mbps 持续制造拥塞"]
        A5["手机端 128KB/28帧队列在 frameSeq 递增前静默丢 P 帧<br/>-> 参考帧缺失 -> 静默 250ms 解码器重置 (onError未绑)"]
        A6["同步 ctx.drawImage 无 rAF/抖动缓冲<br/>+ OpusAudioPlayer 主线程 40ms 紧缓冲跳变"]
    end

    subgraph Client["因素三：车机侧 STA / 浏览器瓶颈"]
        C1["mDNS *.local 未解除 -> 误走公网 TURN 中继 (relay)"]
        C2["车机 Wi-Fi STA DTIM/PS-Poll 省电或金属中控遮挡"]
        C3["旧 Chromium 无硬解回退软解 (decodeQueueSize>5) / 主线程 GC"]
    end

    T1 & T2 & T3 & T4 --> A1
    A1 --> A2 --> A3
    A1 --> A5
    A2 --> A6
    A4 -.->|"不降码率持续恶化"| A1
    C1 & C2 & C3 --> Symptom["用户体感：偶发 1–2s 画面定格 / 掉帧顿挫 / 声音咔哒"]
    A3 & A5 & A6 --> Symptom
```

### 3.2 三因素深度根因拆解

#### 因素一：手机热点 / 射频共存 / 温控 / 电源管理
1. **2.4 GHz 热点与车载蓝牙（A2DP/HFP/BLE）PTA 同频争抢**：智能手机通常共用 2.4 GHz ISM 频段的单芯片 Wi-Fi/BT 射频前端与天线。当手机同时开启 **2.4 GHz 热点** 并连接车机 **蓝牙电话（HFP）或蓝牙音乐（A2DP）**、BLE 车钥匙/手表时，底层固件 **PTA（Packet Traffic Arbitration）** 会按时分复用强行切走空口，在 Wi-Fi 上制造 **30–100+ ms 的周期性阻塞与突发丢包**。切换热点至 **5 GHz** 即可物理隔离 2.4 GHz ISM 冲突。
2. **5G 蜂窝与 SoftAP 共存信道避让 + 单射频 STA/AP 时分切换**：依据 Android 12+ AOSP 共存机制（`setCoexUnsafeChannels`），行车途中 5G/4G 频段切换或弱信号拉高蜂窝发射功率时，系统会动态限制 SoftAP 功率或触发信道避让；此外若手机在开热点时未关闭 Wi-Fi 扫描或处于单射频 STA+AP MCC 时分模式（非 RSDB/DBS 并发），会引入周期性 20–100 ms 射频切频空窗。
3. **车内高热负载叠加触发温控降频**：车载投屏同时叠满 **5 路高热源**——行车弱网高功率 5G 基带 + SoftAP Wi-Fi 发射 + 1–3 路 H.264 硬件编码 + Opus 编码 + WebRTC DTLS/SCTP 加密——若手机还放在**中控无线充电板**或前挡暴晒位置，机身温度极易在 10–20 分钟内越过 40–45°C 阈值，触发 `PowerManager.THERMAL_STATUS_MODERATE (2)` / `SEVERE (3)`（官方定义为“UX 明显受损——画面卡顿、音频抖动”），系统随即压低 CPU/GPU/MediaCodec 时钟与 Wi-Fi 发射功率。
4. **`WIFI_MODE_FULL_LOW_LATENCY` 对 SoftAP 无效与锁屏误操作**：Android 官方规范明确 `WIFI_MODE_FULL_LOW_LATENCY`（`CastForegroundService.kt:267–277`）**仅对 Wi-Fi STA（客户端）模式生效，且要求持有锁的 App 处于前台并保持亮屏**——手机作为 SoftAP 热点且后台/熄屏运行时，该锁**零作用**。此外，若用户习惯性按手机**物理电源键锁屏**而非点击网页 **「熄屏」**（`#btn-screen-toggle`，调用 `SurfaceControl.setDisplayPowerMode(token, 0)`，`HiddenApi.kt:411–430`），会触发系统睡眠/Doze 及主屏 VSync 降频（画面退化到 `KEY_REPEAT_PREVIOUS_FRAME_AFTER = 100_000 µs` 即 **10 fps**）。

#### 因素二：`android-screen-cast` 链路放大器（逐行代码实证）
为什么手机热点仅出现 **1 次 30 ms 抖动或 0.5% 瞬时丢包**，在 NIO Cast 上却会演变为极其扎眼的 **1–2 秒冻结**？因为当前代码存在 6 级级联放大：
1. **未设 CBR + 8 KB 分片放大丢包概率**：`VirtualDisplaySession.kt:255–272` 未设置 `MediaFormat.KEY_BITRATE_MODE`，默认 VBR 导致 IDR 关键帧高达 80–200 KB；`WebRtcCastManager.kt:56` 按 `MAX_FRAG_BYTES = 8_192` 拆成 10–25 个 SCTP 消息（经 DTLS/MTU≈1200 B 进一步拆成 **70–175 个 UDP 包**），假设单包无线丢包率仅 1%，一个 120 包的 IDR 帧完整到达的概率仅为 `(1 - 0.01)^120 ≈ 29.9%`！
2. **乱序即判 `gap = true` + 3 屏共享重组器**：`videoChannel` 为 `ordered = false, maxRetransmits = 0`（`WebRtcCastManager.kt:278–282`），但 `FrameReassembler.deliver()`（`shared/src/framing.ts:308–322`）要求 `frameId === (lastDeliveredId + 1) & 0xffff`。只要一个仅 1 分片的小 P 帧（`N+1`，`fragTotal === 1` 直接投递，`framing.ts:262–264`）比前一个多分片帧（`N`）早到 1 ms，就会连续对 `N+1`、`N`、`N+2` **触发 3 次 `gap = true`（即便 0% 丢包）**！更糟的是 3 个虚拟屏共享同一个 `reassembler`（`webrtc.ts:96`）和同一个 `frameSeq`（`WebRtcCastManager.kt:69`），副屏丢 1 片会连带污染主屏触发 `gap = true`。
3. **1,200 ms 关键帧冷却与 2,000 ms GOP 冻结**：`SlotVideoDecoder.feed()`（`videoDecoder.ts:203–212`）一旦收到 `hasGap && !isIdr`，立刻丢弃所有后续 P 帧并调用 `requestKeyFrameThrottled()`（`L304–310` 强制 `1200 ms` 冷却）；若关键帧请求或新 IDR 刚好撞上冷却期或再次丢片，画面就必须干等编码器自然 GOP 周期（`KEY_I_FRAME_INTERVAL = 2` 秒，`VirtualDisplaySession.kt:260`），表现为整整 **1.2–2.0 秒的彻底定格**。
4. **ABR 锁死 4.0 Mbps 且对热点抖动完全失明**：`host` 路径默认 4.0 Mbps / 45 fps（`videoDecoder.ts:89–96`），`pollStatsAndAdapt()` 每 **3 秒**才取一次瞬时 `currentRoundTripTime`（`webrtc.ts:892, 972`），需要 `rttMs > 80` 才开始降档，且 `droppedFramesRecent` 只统计 WebCodecs `decodeQueueSize > 5`（`videoDecoder.ts:197–200`）。因此即便热点连续丢片触发数次 2 秒冻结，ABR 看到的仍是 `RTT=12ms, drops=0`，纹丝不动地继续以 4 Mbps 猛灌。
5. **手机端静默丢 P 帧破坏参考链 + 解码错误静默不可见**：当无线瞬堵导致 `dc.bufferedAmount() > 128 KB`（`WebRtcCastManager.kt:338–340`）或 `CastDaemon` 出队队列达到 `28 帧`（`CastDaemon.kt:109–121`），代码直接丢弃 P 帧且**发生在 `frameSeq.getAndIncrement()`（`WebRtcCastManager.kt:346`）之前**。接收端看到的 `frameId` 依然严丝合缝（`gap = false`），把缺失参考帧的孤立 P 帧直接喂进 WebCodecs，引发花屏或触发 `VideoDecoder.error` → 250 ms `recover()` 重置（`videoDecoder.ts:152–157, 296–302`）；而 `DisplaySlot`（`displaySlot.ts:108–112`）**漏绑 `onError`**，整个崩溃重置过程在控制台和 UI 上零痕迹。
6. **无抖动缓冲与主线程竞争**：`SlotVideoDecoder.handleFrame()`（`videoDecoder.ts:275–294`）同步 `ctx.drawImage` 无 rAF/抖动缓冲，无线包的微簇到达直接映射为肉眼“一顿一顿”；`OpusAudioPlayer`（`audioPlayer.ts:146, 182–193`）以 50 Hz 在主线程反复创建 `AudioBuffer`/`AudioBufferSourceNode` 且只有 40 ms 紧缓冲，抖动略超 40 ms 即发声跳变。

#### 因素三：车机浏览器与车机 Wi-Fi STA 侧瓶颈
1. **误走公网 TURN 中继（最常见伪“热点卡顿”）**：车机浏览器启用了 mDNS 隐私保护（本地候选仅暴露 `*.local`），若用户拒绝麦克风授权或车机浏览器在 `2,500 ms` 内未响应 `getUserMedia`（`webrtc.ts:565–567, 667–732`），Android 端无法解析 `*.local`，即便车机连着手机热点，WebRTC 也会绕道 5G + 公网 TURN 服务器中继，RTT 飙升至 80–250+ ms。
2. **车机 Wi-Fi STA 省电与物理遮挡**：部分车机 Wi-Fi 模块在屏幕静止或后台策略下启用 IEEE 802.11 PS-Poll/DTIM 省电，或手机放置在金属扶手箱/无线充凹槽内导致 RSSI 跌破 -72 dBm、触发物理层速率降档与 MAC 层重传。
3. **老旧车机 Chromium 解码与主线程抢占**：部分车机内置 Chromium 未开启 H.264 硬件解码（或硬解通道被车机 3D 导航/行车记录仪占满）回退软解，引发 `decodeQueueSize > 5` 连续丢帧；或车机 UI/GC 长任务（Long Task > 16.7 ms）阻塞主线程 Canvas 绘制与音频调度。

---

### 3.3 六阶段可执行排查手册（Phase 0 – Phase 5）

> **排查原则**：严格按 **Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5** 顺序执行，由零工具快速排雷逐步下钻到传输层独立压测、手机端 `adb` 与车机浏览器剖析，避免盲目猜测。

#### Phase 0：30 秒 `#diag-modal` 基线排雷（零工具）
1. 在车机浏览器点击左侧栏 **「网络」**（`#btn-diagnostics`），打开 **「公网连接与传输诊断」**（`#diag-modal`），记录全部 6 项基线值：
   - `当前 ICE 传输路径`（`#diag-ice-path`）
   - `本地 / 远端地址`（`#diag-ice-addrs`）
   - `本地 Host 候选`（`#diag-local-hosts`）
   - `实时 RTT 延迟`（`#diag-rtt`）
   - `当前自适应码率`（`#diag-bitrate`）
   - `音频接收统计`（`#diag-audio`）
2. **首要判定（排除假直连）**：若 `#diag-ice-path` 显示 **`公网 TURN 中继 (relay)`** 或 `#diag-local-hosts` 仅含 `*.local`，说明根本没走手机热点直连！立即点击面板底部 **「授权局域网直连」**（`#btn-unmask-lan`）允许权限并重建连接，确认变为 **`LAN 直连 (host)`** 后再继续。
3. **码率敏感度快检**：将顶部 `#quality-select` 从 `画质: 公网自适应` 切换为 **`画质: 省流 1.2M / 30fps`**（`saver`）观察 3 分钟，同时留意顶部 `#conn-status` 是否偶现 `LAN 连接波动，正在等待恢复…`。
   - **判定**：若切 `saver` 后 1–2 秒冻结大幅减少或消失 → 高度指向“VBR 大帧尖峰 + 8 KB 分片放大热点无线抖动”。
4. ⚠️ **排雷提醒**：**切勿把 `#diag-audio` 中显示的 `丢包 0` 当成内录音频无丢包**（默认未在运行时申请 `RECORD_AUDIO` 时 `audioInbound` 为 `null` 恒显示 `丢包 0`；即便手动在系统设置授权麦克风，统计的也只是麦克风 RTP 轨而非 `audioChannel` `REMOTE_SUBMIX` 内录音频）；也不要把 `#diag-bitrate` 中的 `45 fps` 当成实际帧率（启动时若 `OPEN_APP` 先于首个 `BITRATE_CONTROL`，活跃槽实际锁死 30 fps）。

#### Phase 1：5 分钟零工具受控 A/B 物理隔离实验
严格遵守**“每次只改变 1 个变量，每组连续观察 3–5 分钟”**：

| 实验编号 | 控制变量操作 | 观察对比 | 立即归因结论 |
|---|---|---|---|
| **实验 1A（频段与蓝牙）** | 将手机个人热点明确设为 **5 GHz 频段**（关闭 2.4 GHz / 兼容性模式）；并额外对比：临时断开手机与车机蓝牙，或将顶部 `#btn-audio-route` 切为 `🔊 输出: 车机网页` 停用蓝牙 A2DP | 对比 2.4 GHz+蓝牙 vs 5 GHz 独立运行 | **1A 显著改善** → 确诊 **2.4 GHz SoftAP 与车载蓝牙 PTA 同频冲突** |
| **实验 1B（温控与充电）** | 将手机移离中控无线充电板与阳光直射区（拔掉充电或改普通有线慢充，放空调出风口吹凉至机身微凉后复测） | 对比无线充热机 vs 降温冷机 | **冷机丝滑、10–20 分钟热机后卡** → 确诊 **手机温控降频（`THERMAL_STATUS`）** |
| **实验 1C（亮屏 vs 熄屏）** | 对比三种状态：① 手机亮屏且 NIO Cast 在前台；② 点击网页左侧 **「熄屏」**（`#btn-screen-toggle`）；③ 按手机物理电源键锁屏 | 对比三态画面流畅度与掉帧感 | **仅物理锁屏或熄屏后卡** → 确诊 **手机电源管理 / VSync 10fps 退化 / 后台限频** |
| **实验 1D（单屏 vs 多屏 & 驻车 vs 行车）** | ① 仅开 1 个槽位对比同时开 2–3 个虚拟屏；② 原地驻车「关闭 5G 锁定 4G」，并可进一步在**建立 LAN 直连后临时关闭手机「移动数据」**（保持 SoftAP 热点不断开，仅切断蜂窝数据与公网信令；注：LAN 直连建立后信令断开不中断投屏，`connectionPolicy.ts:25–30`；⚠️ **切勿开飞行模式**，飞行模式会立即断开 SoftAP 中断测试且多数 ROM 禁止在飞行模式下开启热点），与行车途经弱 5G 路段对比 | 对比单屏/多屏与驻车/行车 | **仅多屏卡** → 共享 `FrameReassembler` 跨槽乱序 + 编码负载倍增；**仅行车弱 5G 卡** → 5G/SoftAP 共存信道避让或基带发热飙升 |

#### Phase 2：传输层独立压测（剥离 NIO Cast 代码自身影响）
当 Phase 1 仍无法唯一锁定，或需要**定量证明热点链路本身是否健康**时，直接绕开 NIO Cast 测量裸网络质量：

1. **高频 ICMP 抖动探测**（用同连该手机热点的笔记本，或具备终端的车机，向手机热点网关如 `192.168.43.1` / `192.168.x.1` 发包）：
   ```bash
   # Linux / macOS：每 50ms 发 1 包共 400 包（持续 20 秒），严禁使用默认 1s 间隔（会漏掉 PTA 尖峰）
   sudo ping -i 0.05 -c 400 <手机热点网关IP>

   # 非 root 终端回退（无 sudo 权限时）：
   # - macOS（非 root 最小间隔 0.1s，<0.1 会报 Operation not permitted）：
   ping -i 0.1 -c 200 <手机热点网关IP>
   # - 较老 Linux (iputils < 20210202) / Android 终端（非 root 最小间隔 0.2s）：
   ping -i 0.2 -c 100 <手机热点网关IP>
   ```
   - ⚠️ **Windows 终端提示**：Windows 自带 `ping` 不支持 `-i`（间隔）与 `-c`（次数），其中 `-i` 为 TTL、需用 `-n`（次数）或 `-t`（持续）；Windows 下高频探测建议使用 WSL / Git Bash，或直接跳至下一步 `iperf3`。
   - **判据**：健康 5 GHz 热点应满足 `丢包 = 0%`、`avg < 5 ms`、`max < 25 ms`、`mdev（Linux）/ stddev（macOS）< 3 ms`。若频繁出现 `max > 60–150 ms` 尖峰或 `> 0.5%` 丢包，说明无线链路本身存在周期性阻塞。

2. **UDP 模拟视频流压测（`iperf3`）**（手机安装 Termux 运行 `iperf3 -s`，同热点笔记本/车机运行客户端，**加 `--reverse` 测手机→车机下行方向**）：
   ```bash
   # 模拟 5 Mbps 1200B UDP 连续流（贴近 WebRTC DTLS/SCTP MTU），每秒打印 1 次抖动与丢包
   iperf3 -c <手机热点网关IP> -u -b 5M -l 1200 -t 60 -i 1 --reverse
   ```
   - **判据**：
     - 若纯 `iperf3` 下行出现 **丢包 > 1%** 或 **单秒 Jitter > 30–50 ms** → **铁证确认手机热点无线链路本身不稳定**（继续 Phase 3 定位频段/共存/温控）。
     - 若纯 `iperf3` 60 秒全程 **丢包 < 0.1% 且 Jitter < 10 ms**，但 NIO Cast 投屏依然偶发卡顿 → **彻底排除热点硬件性能问题**，问题 100% 位于 **NIO Cast 链路放大器** 或 **车机浏览器解码渲染**（转 Phase 3 编码排查 + Phase 4）。

3. **WebRTC 底层指标观测（`chrome://webrtc-internals`）**（在可打开内置页的车机浏览器或同热点桌面 Chrome 复现时打开）：
   - 展开活跃的 `RTCPeerConnection`，重点检查以下 3 类官方 W3C `webrtc-stats` 节点：
     - **`candidate-pair`（选中对，W3C `RTCIceCandidatePairStats`）**：观察 `currentRoundTripTime` 是否出现尖峰、`totalRoundTripTime`（除以 `responsesReceived` 估算平均 RTT）、`packetsDiscardedOnSend`、`consentRequestsSent` 以及 `requestsSent` 与 `responsesReceived` 差值（注：`availableOutgoingBitrate` 在 Web 接收端仅反映「浏览器→手机」上行控制面 JSON 带宽，并不衡量「手机→车机」视频下行带宽，仅在发送端统计时有参考意义）；
     - **`transport`**：观察 `selectedCandidatePairChanges`（**非 0 说明路径发生抖动切换**）、`packetsReceived` 与 `bytesReceived` 速率曲线是否出现“0 值坑洞”；
     - **`data-channel`（`videoChannel` / `audioChannel`）**：观察 `messagesReceived/s` 与 `bytesReceived/s` 是否出现骤降。
   - ⚠️ **W3C 规范关键提示**：由于本项目系统内录音频与视频走的是 **SCTP `RTCDataChannel`** 而非 SRTP 媒体轨，**`videoChannel` / `audioChannel` 的丢包与抖动不会写入 `inbound-rtp`**（`AndroidManifest.xml:13` 虽声明 `RECORD_AUDIO` 且 `WebRtcCastManager.kt:222–237` 支持可选麦克风 RTP `AudioTrack`，但 `MainActivity.kt` 从未运行时申请该权限，默认 `audioInbound` 为 `null` 恒报 `丢包 0`；即便手动在系统设置授予，统计的也仅是麦克风 RTP 轨而非 `REMOTE_SUBMIX` 内录音频）。同时 `RTCDataChannelStats` 不暴露 SCTP 丢包数，因此必须结合上一步 `iperf3` 与第 4 节建议的应用层序列号埋点才能量化真实丢包。

#### Phase 3：手机端 `adb` 深度诊断（精准区分热点、温控、编码器与守护进程）
通过 USB 或无线 ADB 连接手机，在复现卡顿期间并行执行以下命令：

1. **实时抓取本项目全部真实日志标签**：
   ```bash
   adb logcat -v time -s WebRtcCastManager:V NioCastSvc:V CastDaemon:V NioAudioCap:V NioHiddenApi:V
   ```
   - **核查要点**：
     - `WebRtcCastManager`：是否出现 `onIceConnectionChange: DISCONNECTED`、`controlChannel state=CLOSED`、`Data plane unrecoverable`（出现即代表 ICE 链路瞬断）；
     - `CastDaemon`：核实 `Encoder started [display_0] WxH @ 30fps Kkbps` 实际编码参数，是否出现 `writer thread ended` 或 `client loop ended`（⚠️ **日志盲区提醒**：`VirtualDisplaySession.kt:347` 的 `drain error` 是通过 `System.err.println` 打印的，且被 `LocalAdbClient.kt:132` 的 `</dev/null >/dev/null 2>&1` 重定向到了 `/dev/null`，因此 `adb logcat -s ... CastDaemon:V` **永远看不到 `drain error`**；如需观测编码器 drain 异常，必须先按第 4.2 节将其改为 `Log.e("CastDaemon", ...)`）；
     - `NioCastSvc`：是否出现 `readDaemonLoop ended with error`（守护进程意外退出）或 `wifiLock acquire failed`。

2. **核查热点实际工作频段与信道**：
   ```bash
   adb shell dumpsys wifi | grep -iE "SoftApManager|mCurrentSoftApConfiguration|mCurrentSoftApCapability|frequency=|channel=|band="
   adb shell cmd wifi status
   ```
   - **判据**：若 `frequency=` 处于 `2412–2472` MHz，说明热点实际仍运行在 **2.4 GHz**（即便系统设置勾了“优先 5 GHz”，部分机型在无合适 DFS/可用信道或共存策略下会静默回落 2.4 GHz）。

3. **核查手机实时温控降频等级**（在卡顿发生瞬间执行）：
   ```bash
   adb shell dumpsys thermalservice | grep -iE "Thermal Status|Temperature|Cooling"
   ```
   - **判据**：`Thermal Status: 0 (NONE)` / `1 (LIGHT)` 为正常；达到 **`2 (MODERATE)`** 或 **`3 (SEVERE)`** 及以上即可确诊温控节流。

4. **核查硬件编码器实例与实际帧率/码率**：
   ```bash
   adb shell dumpsys media.metrics | grep -iE "avc|encoder|bitrate|framerate|width"
   adb shell dumpsys media.player | grep -iE "avc|encoder|codec"
   adb shell dumpsys media.resource_manager | grep -iE "avc|encoder|shell|app_process"
   ```
   - ⚠️ **Android 版本与进程名说明**：并非所有 Android ROM 均提供 `dumpsys media.codec`（部分机型改名或无该服务，部分机型为 `media_metrics`），因此优先使用 `media.metrics`、`media.player` 与 `media.resource_manager` 联合核验；且 `VirtualDisplaySession` 运行在 UID `2000` 的 `CastDaemon`（`app_process` / `com.android.shell`）而非 `com.niocast.cloud` 进程中，故 `media.resource_manager` 过滤关键词应匹配 `shell|app_process`。确认调用的是硬件编码器（如高通 `c2.qti.avc.encoder`、联发科 `c2.mtk.avc.encoder`、三星 `c2.exynos.h264.encoder`）而非软件编码器 **`c2.android.avc.encoder`**。

5. **核查电源锁与 Doze 状态**：
   ```bash
   adb shell dumpsys power | grep -iE "mWakefulness|niocast:cast_wakelock|mDeviceIdleMode"
   adb shell dumpsys deviceidle | grep -iE "mState=|mLightState="
   ```
   - **判据**：确认 `niocast:cast_wakelock` 处于持有状态；若用户按了物理锁屏导致 `mWakefulness=Asleep/Dozing` 且 `mDeviceIdleMode=true`，说明已触发系统深度省电。

#### Phase 4：车机浏览器解码与渲染侧隔离排查
1. **最有效的单变量换端对照实验（笔记本 Chrome 对比）**：
   - 将一台**笔记本电脑（桌面 Chrome）**与车机**同时接入同一个手机热点**（或先后接入同一热点打开同一房间投屏）。
   - **决定性判据**：若笔记本画面完全丝滑，唯独车机浏览器偶发卡顿 → **100% 锁定车机端问题**（车机 Wi-Fi STA 信号/省电 或 车机浏览器解码渲染性能），与手机热点和手机编码无关！
2. **车机浏览器远程调试（支持 USB `chrome://inspect` 的车机）**：
   - **Console 面板**：检查是否存在 `[WebRTC]`（`ICE restart reuse failed`、`addIceCandidate error`）或 `[AudioPlayer]`（`AudioDecoder error`）告警；
   - **硬件解码支持检测**：在 Console 执行：
     ```js
     await VideoDecoder.isConfigSupported({ codec: "avc1.640029", hardwareAcceleration: "prefer-hardware" });
     ```
     若 `supported: false` 或 `chrome://gpu` 显示 Video Decode 为 Software only，说明车机回退软解，高码率下极易触发 `decodeQueueSize > 5` 背压丢帧；
   - **Performance 面板录制 10 秒**：观察 Main 线程是否频繁出现 **Long Task > 16.7 ms**（定位是否由同步 `drawImage`、每 20 ms 的 `createBufferSource` GC 或车机系统 UI 抢占引起）。
3. **车机物理与系统侧检查**：关闭车机自带高负载后台（3D 导航、哨兵/行车记录仪回放），将手机移出金属屏蔽储物格靠近中控车机 Wi-Fi 天线复测。

#### Phase 5：最终归因判定矩阵（症状/指标 → 根因 → 行动）

| 观测现象与量化指标 | 唯一归因 | 立即可执行的现场缓解（用户） | 代码/架构级根治（开发者） |
|---|---|---|---|
| `#diag-ice-path` 显示 `公网 TURN 中继 (relay)`，`#diag-rtt` 80–250+ ms | **非热点问题**：车机浏览器 mDNS 掩码未解除，流量绕道公网 TURN | 点 `#btn-unmask-lan`（「授权局域网直连」）授权并重建连接 | 优化 mDNS 解除引导，探索局域网信令/本地 IP 辅助发现 |
| `dumpsys wifi` 显示 2.4 GHz + 蓝牙在线，`ping` 出现 50–150 ms 周期尖峰，`iperf3` UDP 丢包 1–5%，切 5 GHz 后消失 | **因素一（热点射频共存）**：2.4 GHz SoftAP 与车载蓝牙 PTA 同频争抢 | 强制手机热点切 **5 GHz**；音频改走网页减少蓝牙 A2DP 并发 | App 端读取 SoftAP 频段与蓝牙音频状态，2.4 GHz 并发时主动弹出 5 GHz 提醒 |
| 连续投屏 10–20 分钟后开始卡，机身发烫，`dumpsys thermalservice` 显示 `MODERATE(2)` / `SEVERE(3)` | **因素一（手机温控降频）**：无线充/暴晒 + 5G + 热点 + 硬编触发过热节流 | 移离无线充与暴晒位、放空调出风口、切 `saver (1.2M)`、停用多余虚拟屏 | 监听 `PowerManager.addThermalStatusListener()`，热状态 ≥ `MODERATE` 时自动降码率/帧率并在 UI 预警 |
| 仅手机按电源键锁屏或熄屏后掉帧/变卡，亮屏前台流畅；`dumpsys power` 见 `Dozing` | **因素一（电源管理）** + `WIFI_MODE_FULL_LOW_LATENCY` 对 SoftAP/熄屏无效 | 严禁按物理电源键锁屏，仅用网页 **「熄屏」**（`#btn-screen-toggle`）；设省电「无限制」+ 后台加锁 | 监测熄屏后实际编码输出 FPS 跌落并提示，用户手册明示熄屏按钮与物理锁屏的区别 |
| `iperf3` 下行丢包 < 0.5%、Jitter < 15 ms，但画面偶发 **1–2 秒彻底定格** 后跳帧；切 `saver (1.2M)` 后显著减轻 | **因素二（本项目链路放大器）**：VBR IDR 尖峰 + 8 KB 分片 + `FrameReassembler` 乱序/单片丢判 `gap=true` + 1.2s/2.0s 冻结 + ABR 锁 4 Mbps | 暂切 `#quality-select` 为 `balanced (2.5M)` 或 `saver (1.2M)`；保持单屏运行 | ① 每槽独立 `FrameReassembler` + 15–30 ms 短时乱序窗口；② 设 CBR/峰值约束；③ ABR 接入真实 gap/丢包率；④ 缩短关键帧请求冷却（300–400 ms） |
| 画面短暂花屏/拖影或闪黑约 250 ms 后自恢复，`iperf3` 正常 | **因素二（手机端静默丢 P 帧）**：`128 KB` / `28 帧`队列在 `frameSeq` 递增前丢 P 帧 + `DisplaySlot` 漏绑 `onError` | 降低画质预设减少瞬时突发码率 | 手机端丢 P 帧后主动递增 `frameSeq` 或置“丢弃后续 P 帧直至下一 IDR”标记；`DisplaySlot` 绑定 `onError` 上报诊断面板 |
| 画面不彻底冻结但肉眼“一顿一顿”（微顿挫），声音偶发轻微“咔哒”断续 | **因素二（零抖动缓冲与主线程竞争）**：同步 `drawImage` 无 rAF/jitter buffer + `OpusAudioPlayer` 40 ms 主线程紧缓冲 | 单屏运行、关闭车机多余页面 | 引入 1–2 帧（25–50 ms）可配置播放抖动缓冲 + rAF 节拍对齐；音频迁移至 `AudioWorklet` + 动态 60–100 ms 缓冲并按 `ptsUs` 排序 |
| 笔记本连同一手机热点全程丝滑，唯独车机浏览器卡顿 | **因素三（车机端瓶颈）**：车机 Wi-Fi STA 省电/信号遮挡，或车机浏览器无硬解/主线程阻塞 | 手机移近车机中控；降低画质；关闭车机高负载导航/录屏应用 | 检测 `VideoDecoder.isConfigSupported(prefer-hardware)` 并在 `#diag-modal` 展示硬解/软解状态与 `decodeQueueSize` 告警 |

---

## 4. 可执行建议 / 落地路线图

### 4.1 消除链路放大缺陷的工程改造（P0 / P1 / P2）

| 优先级 | 改造项 | 精确目标文件与行号 | 具体方案 | 预期收益 |
|---|---|---|---|---|
| **P0** | **独立槽位 `FrameReassembler` + 短时乱序窗口** | `shared/src/framing.ts:231–336`, `web/src/core/webrtc.ts:96, 785–805`, `WebRtcCastManager.kt:69, 346` | 将单实例 `reassembler` 改为每槽位（`0/1/2`）独立序列号与独立 `FrameReassembler`；引入 `15–30 ms` 乱序等待窗口（小 P 帧超车到达时不再立即把前序仍在收片的帧判成 `gap = true`），真正超时缺片才标 `gap` | **直接消除 0% 丢包乱序与跨屏连带引起的 1–2 秒假冻结** |
| **P0** | **修复手机端静默丢 P 帧破坏参考链 + 缩短 IDR 恢复延迟** | `WebRtcCastManager.kt:335–351`, `CastDaemon.kt:109–122`, `web/src/core/videoDecoder.ts:304–310`, `web/src/core/displaySlot.ts:108–112` | 1）手机端 `WebRtcCastManager` 与 `CastDaemon` 丢弃任意 P 帧后，**依然递增 `frameSeq`（或标记 `awaitingIdr` 跳过后续 P 帧并立刻请求编码器生成 IDR）**，彻底杜绝孤立 P 帧喂入解码器；<br>2）`SlotVideoDecoder.requestKeyFrameThrottled()` 冷却由 `1200 ms` 缩短至 `350–400 ms`；<br>3）`DisplaySlot` 补齐 `onError` 回调并记录日志 | **消除静默花屏与 250 ms 黑屏重置，将真实丢包恢复时间缩短 3 倍** |
| **P1** | **编码器 CBR/峰值约束 + 修复活跃槽 `maxFps` 更新** | `VirtualDisplaySession.kt:216–229, 255–279`, `CastDaemon.kt:232–244`, `PacketProtocol.kt:85`, `shared/src/framing.ts:188`, `WebRtcCastManager.kt:56, 347–354` | 1）**优先通过编码器 CBR / IDR 体积封顶降尖峰**：设置 `MediaFormat.KEY_BITRATE_MODE = BITRATE_MODE_CBR`（或支持时用 `BITRATE_MODE_CBR_FD`）压平 IDR 突发峰值；评估将 `KEY_I_FRAME_INTERVAL` 设为 `1–2s`，并修复活跃槽 `maxFps` 更新；<br>2）⚠️ **`MAX_FRAG_BYTES` 调整硬约束（严禁盲目缩至 `1,200 B`）**：现网 `0xFB` 分片头中 `fragTotal` 为 **`uint8`（硬上限 `<= 255`）**（`PacketProtocol.kt:85` `require(total <= 255)`、`shared/src/framing.ts:188` `if (total > 255) throw`）。若把 `MAX_FRAG_BYTES` 降到 `1,200 B`，单帧最大可编码体积将骤降至 **`255 × 1,200 B = 306,000 B（≈ 298.8 KB）`**，直接撞上 50–300 KB 的大 IDR 帧并抛异常——而 `WebRtcCastManager.kt:352` 的 `catch (_: Throwable)` 会将其**静默吞掉丢帧**导致长冻结；同时因为 `FrameReassembler` 仍需收齐整帧全部分片，拆成 `1,200 B` 消息在线路上产生的 UDP 包总数并未减少，反而使 `0xFB` 头部开销与浏览器 JS `onmessage` 回调频率暴增 ~7×。因此应**优先用 CBR/峰值约束控制 IDR 体积**，若确需缩小 `MAX_FRAG_BYTES`，应选择折中值（如 **`2,400–4,096 B`**，单帧上限约 598 KB–1.0 MB）或同步将双端 `fragTotal` 协议扩展为 `uint16` | **显著降低单帧突发包数与无线瞬时拥塞概率，避免触发 `fragTotal > 255` 静默丢 IDR 陷阱** |
| **P1** | **ABR 接入真实网络丢包/gap 率 + 1 秒高频采样** | `web/src/core/webrtc.ts:887–999`, `web/src/core/videoDecoder.ts:70–112` | 将 `getStats()` 周期由 `3000 ms` 缩短为 `1000 ms` 并维护 3 秒窗口内的 `peakRttMs`、`gapEvents`、`expiredFrames` 与手机端回传的 `droppedFrames`；任一指标超阈即平滑降档（如从 4.0M 降至 2.5M/1.8M），消除 `host` 路径“死锁 4 Mbps” | **使热点遇抖动时能自动降码率稳住流畅度，而非反复冻结** |
| **P2** | **温控联动 + 轻度抖动缓冲 + 音频 `AudioWorklet`** | `CastForegroundService.kt`, `web/src/core/videoDecoder.ts:275–294`, `web/src/core/audioPlayer.ts:135–198` | Android 端注册 `PowerManager.addThermalStatusListener()`，热状态 ≥ `MODERATE` 时自动触发降码率与提示；Web 端增加可选 1–2 帧（25–50 ms）rAF 节奏缓冲（详细权衡见 `docs/research/08-performance-latency-smoothness.md`），音频迁往 `AudioWorklet` + 动态 60–100 ms 缓冲 | **彻底消除微卡顿、音频咔哒声与长途热机崩溃** |

### 4.2 `#diag-modal` 与 `AV_BACKPRESSURE_STATS` 可观测性改造蓝图

当前排障之所以需要借助外部 `iperf3` 和 `adb`，是因为 `#diag-modal` 缺失 4 组关键可观测指标且存在统计错误。建议按以下精确蓝图补齐自诊断能力：

| 改造模块 | 精确目标文件与行号 | 新增/修复指标与实现要点 |
|---|---|---|
| **1. 修复并丰富重组与解码统计** | `shared/src/framing.ts:231–336`<br>`web/src/core/videoDecoder.ts:135–260`<br>`web/src/core/displaySlot.ts:108–112` | - `FrameReassembler` 导出窗口统计：`framesCompleted`、`gapEvents`、`reorderedDeliveries`（区分真丢包与乱序）、`expiredIncompleteFrames`；<br>- `SlotVideoDecoder` 导出：`actualDecodedFps`（近 3 秒实测渲染 FPS）、`decodeQueueSize`、`droppedByBacklog`、`keyFrameRequests`、`decoderErrors`、`isHardwareAccelerated`；<br>- `DisplaySlot`（`L108–112`）正式绑定 `onError` 回调，将错误打印至 Console 并累计入诊断面板 |
| **2. 修复 `#diag-audio` Bug 并接入真实 DataChannel 吞吐** | `web/src/core/webrtc.ts:887–1030`<br>`web/src/core/audioPlayer.ts:74, 106–112, 182–194`<br>`web/index.html:192–201`<br>`web/src/main.ts:755–786` | - `webrtc.ts:pollStatsAndAdapt()` 读取 `report.type === "data-channel"`（`videoChannel`/`audioChannel` 的 `bytesReceived`/`messagesReceived` 计算**真实接收 Mbps 与包率**）与 `report.type === "transport"`（`selectedCandidatePairChanges`）；<br>- **停止将 RTP `inbound-rtp.packetsLost` 显示为 `audioChannel` 丢包**（`webrtc.ts:1024`）！改为在 `OpusAudioPlayer` 内基于 `ptsUs` 间隔（`deltaPtsUs > 25_000`）统计真实音频丢包，并统计缓冲欠载跳变次数 `underrunSnaps`（`audioPlayer.ts:184–186`），UI 文案将 `抖动` 修正为 `缓冲深度`（或计算真实 RFC 3550 到达间抖动）；<br>- `#diag-rtt` 改为展示 **`当前 / 峰值 RTT`**（1 秒采样窗口内最大值），避免 3 秒快照漏掉毛刺 |
| **3. 激活并扩展 `CTRL_CMD.AV_BACKPRESSURE_STATS` 与 `CastDaemon` 异常日志** | `shared/src/protocol.ts:37, 213–220`<br>`android/.../protocol/PacketProtocol.kt:30`<br>`WebRtcCastManager.kt:330–369`<br>`CastDaemon.kt:101–124`<br>`VirtualDisplaySession.kt:347`<br>`CastForegroundService.kt:459–507` | - 扩展 `AvBackpressureStatsMessage` 字段（向后兼容）：在已有 `audioQueueFrames`/`audioQueueMax`/`audioDroppedFrames`/`videoBufferedBytes`/`currentBitrateBps` 基础上，新增 `videoDroppedByBuffered?: number`、`videoDroppedByDaemonQueue?: number`、`actualEncodeFps?: number`、`thermalStatus?: number`（来自 `PowerManager.getCurrentThermalStatus()`）、`softApBand?: "2.4g" \| "5g" \| "unknown"`；<br>- 手机端每 1–2 秒经 `controlChannel` 上报一次至 Web 端，在 `#diag-modal` 新增 **「手机端背压与温控」** 一行直接展示；<br>- 将 `VirtualDisplaySession.kt:347` 的 `System.err.println("[VirtualDisplaySession:$displayName] drain error: ...")` 改为 **`Log.e("CastDaemon", ...)`**，彻底消除因 `LocalAdbClient.kt:132` 重定向 `>/dev/null 2>&1` 导致的编码器 drain 异常日志黑洞；<br>- 在 `WebRtcCastManager.sendVideoFrame()`（`L338–343`）与 `CastDaemon.enqueueFrame`（`L109–121`）中增加限频 `Log.w`（每秒最多 1 条汇总丢帧数），让 `adb logcat` 也能一眼看到手机侧丢帧 |

---

## 5. 参考依据与局限说明

### 5.1 仓库源码核验清单
- `web/src/core/videoDecoder.ts:70–112, 138–157, 197–212, 248–259, 275–310`
- `web/src/core/displaySlot.ts:108–112, 265–267`
- `shared/src/framing.ts:29–32, 188, 231–336`
- `shared/src/protocol.ts:37, 213–220`
- `web/src/core/webrtc.ts:96, 162, 177–185, 554–567, 667–732, 782–827, 887–1030`
- `web/src/core/audioPlayer.ts:19, 26, 42, 74, 106–112, 135–198`
- `web/src/core/connectionPolicy.ts:3–9, 25–30, 84–138`
- `web/index.html:39–46, 70–85, 186–208`
- `web/src/main.ts:287, 399–400, 520–527, 755–786, 1738–1774`
- `android/app/src/main/AndroidManifest.xml:13`
- `android/app/src/main/java/com/niocast/privilege/LocalAdbClient.kt:132`
- `android/app/src/main/java/com/niocast/protocol/PacketProtocol.kt:30, 85`
- `android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:54–56, 69, 222–237, 240–241, 278–289, 330–369`
- `android/app/src/main/java/com/niocast/webrtc/WebRtcSessionPolicy.kt:10–12, 141–155`
- `android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt:216–229, 255–279, 347`
- `android/app/src/main/java/com/niocast/daemon/CastDaemon.kt:34–36, 48, 68, 82, 101–124, 232–244`
- `android/app/src/main/java/com/niocast/daemon/HiddenApi.kt:25, 39–40, 411–454`
- `android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt:23–28`
- `android/app/src/main/java/com/niocast/service/CastForegroundService.kt:140–149, 252–295, 536–569`

### 5.2 外部权威资料来源
- Android `WifiManager.WIFI_MODE_FULL_LOW_LATENCY` 官方规范（明确 STA-only 与前台亮屏约束）：<https://developer.android.com/reference/android/net/wifi/WifiManager#WIFI_MODE_FULL_LOW_LATENCY>
- AOSP Wi-Fi STA/AP 并发机制（DBS vs MCC/SCC）：<https://source.android.com/docs/core/connect/wifi/sta-ap-concurrency>
- AOSP Wi-Fi AP/AP 桥接热点并发机制：<https://source.android.com/docs/core/connect/wifi/ap-ap-concurrency>
- AOSP Wi-Fi 与蜂窝共存信道避让（Android 12+ `setCoexUnsafeChannels`）：<https://source.android.com/docs/core/connect/wifi/coex-channel-avoidance>
- Android `PowerManager.THERMAL_STATUS_*` 温控等级定义：<https://developer.android.com/reference/android/os/PowerManager#THERMAL_STATUS_NONE>
- AOSP 温控降频缓解架构：<https://source.android.com/docs/core/power/thermal-mitigation>
- W3C WebRTC Stats Identifiers 规范（`RTCDataChannelStats`、`RTCIceCandidatePairStats`、`RTCTransportStats`）：<https://www.w3.org/TR/webrtc-stats/>

### 5.3 调研局限与适用边界
1. **无实车硬件抓包基线**：本报告结论基于本仓库逐行源码分析与 Android/W3C 官方规范推演，未在特定品牌手机与特定蔚来/其他品牌车机上采集物理抓包数据；不同机型的温控阈值、单/双射频芯片能力（RSDB vs 非 DBS）及车机 Chromium 版本需按第 3.3 节 Phase 0–4 步骤在目标设备上实测确认。
2. **命令行工具权限差异**：非 Root 量产手机无法运行 `iw dev` 查看底层 802.11 帧重传计数器，且部分 ROM 的 `dumpsys media.metrics` 字段名存在厂商差异，排查手册已优先给出非 Root 通用命令并注明替代项。
3. **结论演进说明**：若后续项目落地了第 4.1 节的 CBR 限制、独立槽位乱序窗口重组、`AV_BACKPRESSURE_STATS` 上报及 `#diag-audio` 真实丢包统计，第 2 节代码基线中的对应放大缺陷与面板误导项需同步更新。
