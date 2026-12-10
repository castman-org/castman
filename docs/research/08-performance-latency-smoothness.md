# 投屏性能优化与“延迟换流畅度”权衡调研（第 8 项 / R1）

> **文档定位**：供 `android-screen-cast`（NIO Cast）项目开发者决策与工程排期参考的深度技术调研报告。所有现状结论均基于仓库当前源码逐行审计核验，不依赖未实现的设想模块。

---

## 1. 核心结论（TL;DR）

### 1.1 直接结论：通过增加可控延迟换取流畅度是否可行？

**明确结论：有条件地高度可行（Conditional Yes），且是当前项目改善观感流畅度 ROI 最高的架构方向之一——前提是“先止血修复零延迟代价的链路 Bug，再叠加有界、场景自适应的小幅延迟缓冲”，而非盲目堆高全局延迟。**

`android-screen-cast` 当前音视频链路为了追求极限裸延迟（局域网 LAN 视频 10 阶段算术和约 **33–105 ms**，非同时最坏的典型稳态约 **55–70 ms**、P95 约 **85 ms**），在传输层采用 `ordered = false, maxRetransmits = 0`（零重传）+ `8_192 B` 大分片，在接收端采用零抖动缓冲 + 同步直绘 `<canvas>`，并叠加跨槽位共享序号与单包丢失即等待 IDR 的机制。结果形成了典型的**“卡顿放大器”**：**仅 0.2%–1% 的无线丢包或 1 ms 的分片乱序，就被放大为长达 1,200–2,000 ms 的画面冻结**。

通过引入 **+30–80 ms 的有界延迟预算（仅在观影/导航流畅模式启用；触控交互时自动收紧至 +0–16 ms）**，配合分槽位 PR-SCTP 1 次选择性重传、预解码压缩态重排/抖动队列与 `requestAnimationFrame`（rAF）VSync 节拍，预期可实现：

- **P99 尾部冻结从 1,200–2,000 ms 降至 40–80 ms（改善 20–30 倍）**；
- **消除非 VSync 对齐与突发到达导致的微抖动（Judder）及画面撕裂**；
- **在局域网（LAN）下顺带改善音画同步**：当前音频端到端延迟（LAN ~90–145 ms，典型 ~105–120 ms）本来就比视频（LAN ~33–105 ms，典型 ~55–70 ms）滞后约 **35–65 ms（中位差约 48 ms）**，给视频增加 30–60 ms 缓冲反而使视频向音频收敛，而非恶化唇音不同步。

### 1.2 量化延迟预算与适用边界

| 运行模式 | 触发条件 | 相对视频增加缓冲 | 局域网（LAN `host`）典型总视频延迟（含 P0/P1 减负） | 流畅度与体验目标 | 必须满足的硬约束 |
| --- | --- | --- | --- | --- | --- |
| **触控低延迟模式**（Interactive） | `DisplayInputController` 检测到 DOM `pointerdown`/`pointermove`/`wheel`/`keydown`（对应内部 `"touchstart"`/`"touchmove"` 事件）后保持 1.5–2.0 s | **+0 ~ +16 ms** | **45–85 ms**（未减负基线典型 55–85 ms；触控闭环典型 ~65–105 ms） | 守住车机直接触控 `<80–100 ms` 跟手线，避免驾驶中拖拽滞后误触 | 仅靠 1-Slot rAF 对齐与 `maxRetransmits=1` 1-RTT 丢包兜底，严禁额外排队 |
| **观影 / 导航流畅模式**（Smooth） | 无触控 2 s 后平滑过渡（自动启用） | **+30 ~ +80 ms** | **75–135 ms**（未减负基线典型 85–150 ms） | P99 冻结 `<80 ms`，60 Hz 屏恒定 30/60 fps VSync 丝滑节拍 | 缓冲**必须位于解码前 `EncodedVideoChunk` 队列**，禁止滞留未 `close()` 的 `VideoFrame`，并启用慢速时钟漂移追踪 |
| **纯免触控观影模式**（可选扩展） | 识别到 `LONG_VIDEO_APPS` / `SHORT_VIDEO_APPS`（`web/src/core/mediaKey.ts:19-37`）且无触控，尤其在公网/TURN 抖动链路 | **+120 ~ +180 ms**（公网极端抖动可延展至 200–250 ms） | **165–235 ms**（未减负基线典型 175–250 ms；公网 TURN 典型 280–355 ms，极端可达 ~450 ms） | 彻底抹平高抖动热点/4G/TURN 突发丢包，实现近似在线视频级顺滑度 | **必须统一音视频单调时钟并动态抬高 `OpusAudioPlayer` 缓冲**，严守音频不得早于画面 `>45 ms`（ITU-R BT.1359）；`pointerdown` 时瞬间回落低延迟模式 |

**何时有效 vs 何时无效（甚至有害）**：
- **极其有效**：① Wi-Fi/手机热点/4G 短时到达抖动（10–60 ms）；② 0.1%–3% 随机或短突发丢包引发的 1.2–2.0 s IDR 冻结；③ 单片 P 帧超车前序多分片帧引发的乱序伪 `gap`。
- **完全无效（增加缓冲反而恶化体验）**：① 持续带宽饥饿（目标码率持续高于链路吞吐，仅制造 Bufferbloat 排队膨胀）；② 手机端热降频掉帧或 `VirtualDisplaySession` 30 fps 锁死（源头缺帧无法靠接收端缓冲生帧）；③ 车机浏览器 3 槽位并发硬解饱和（`decodeQueueSize` 积压，若在解码后缓存 `VideoFrame` 甚至会耗尽 GPU 表面池导致解码器静默死锁）。

### 1.3 推荐演进优先级总览（P0 / P1 / P2）

| 阶段 | 核心方向 | 延迟代价 | 核心收益 | 预估工作量 |
| --- | --- | --- | --- | --- |
| **P0（立即止血，高 ROI）** | 修复核心链路花屏/冻结/叠音/ABR 缺陷 + 拆分每槽位独立通道并配置 **`ordered=true, maxRetransmits=1`**（复用 dcSCTP 原生流内重排，保持 `MAX_FRAG_BYTES=8_192/4_096`）+ 开启 CBR / 修复 `maxFps` 30 fps 锁死 / 45→30/60 fps + 补齐真实背压遥测 | **+0 ~ +10 ms**（仅丢包时 +1 RTT 恢复） | **消除 80%+ 的 1.2–2.0 s 冻结**、根除跨槽位连坐与花屏、解锁主屏 60 fps | 3–5 人日 |
| **P1（核心平滑架构，架构 A + D）** | Web 端预解码 `EncodedVideoChunk` 抖动/乱序队列（含 IDR 快冲刷与长时间行车时钟漂移追踪；通道可按需切回 `ordered=false, maxRetransmits=1`）+ 1-Slot `rAF` VSync 节拍 + 触控/观影双模式自适应 + 音视频时钟统一与 `AudioWorklet` + 500–1,000 ms AIMD ABR + 消除冗余拷贝校验 | 触控 **+0–16 ms**；流畅 **+30–80 ms** | **P99 冻结压至 40–80 ms**、消除微抖动/撕裂/音频叠音、实现真音画同步 | 2–3 周 |
| **P2（长期传输演进，架构 C 原型）** | 单槽位原型验证原生 WebRTC `MediaStreamTrack`（自定义 Android `VideoEncoder` H.264 `EncodedImage` 透传）+ `RTCRtpReceiver.jitterBufferTarget` + `<video>` 零拷贝渲染 | 与 P1 接近，弱网发包平滑更优 | 完整获得 GCC/TWCC、逐包 NACK/RTX、FlexFEC 与零拷贝合成，需以车机 Chromium 版本实测为全量门禁 | 4–6 周 |

---

## 2. 基于本项目代码的现状基线

### 2.1 端到端音视频与反控链路全景图

```text
┌──────────────────────────────── Android 手机侧 ────────────────────────────────────────┐
│                                                                                       │
│  [UID 2000 特权守护进程: CastDaemon (127.0.0.1:27183)]                                 │
│   ├─ SurfaceFlinger ──► VirtualDisplaySession (display_0 / display_1 / display_2)     │
│   │                       • MediaCodec(video/avc), KEY_LOW_LATENCY=1, B=0, GOP=2s     │
│   │                       • maxFps 构造期不可变锁死 30; 未设 KEY_BITRATE_MODE (VBR)     │
│   │                       • PTS = SurfaceFlinger CLOCK_MONOTONIC (µs)                 │
│   ├─ AudioFlinger   ──► AudioCaptureSession (REMOTE_SUBMIX, 48kHz/20ms PCM)           │
│   │                       • MediaCodec(audio/opus, 96kbps), PTS 从 0 起算合成 (µs)     │
│   └─ CastDaemon.enqueueFrame() [Copy #2,#3 | Checksum #1 | NALU Scan #1]              │
│       ──► 共享 LinkedBlockingDeque(28) (3视频+音频混排, 无锁溢出竞态)                    │
│       ──► 单条 Loopback TCP 127.0.0.1:27183 (大 IDR 队头阻塞音频)                       │
│                                     │                                                 │
│  [普通 App 进程: CastForegroundService + WebRtcCastManager]                            │
│   ├─ readDaemonLoop (64KB) + StreamParser [Copy #4,#5,#6,#7 + tail copy | Checksum #2]│
│   └─ WebRtcCastManager (stream-webrtc-android:1.3.8)                                  │
│       ├─ videoChannel (ordered=false, maxRetransmits=0)                               │
│       │   • >128KB 丢非IDR(未递增 frameSeq!); >512KB 丢IDR; 全局共享 frameSeq          │
│       │   • 0xAA55 + 0xFB (MAX_FRAG_BYTES=8192 ≈ 7 UDP包) [Copy #8,#9,#10 | Cksum #3] │
│       ├─ audioChannel (ordered=false, maxRetransmits=0, >64KB 丢弃)                    │
│       └─ controlChannel (ordered=true, JSON + 0xAA55) ◄── 反向触控/ABR/IDR 请求        │
└─────────────────────────────────────┼─────────────────────────────────────────────────┘
                                      ▼  (LAN Host / 国内 STUN / Cloudflare TURN Relay)
┌──────────────────────────────── 车机浏览器 Web 侧 ─────────────────────────────────────┐
│  WebRtcManager (web/src/core/webrtc.ts)                                               │
│   ├─ videoChannel.onmessage ──► 单一共享 FrameReassembler (0xFB, 乱序回退+跨槽连坐)     │
│   │                             [Copy #11] ──► parseSingleInnerPacket [Checksum #4]   │
│   │                             ──► SlotVideoDecoder[0..2]                            │
│   │                                  • NALU Scan #3 + EncodedVideoChunk [Copy #12/#13]│
│   │                                  • hasGap && !isIdr → 丢 P 帧冻结 1.2–2.0s 等 IDR  │
│   │                                  • VideoDecoder.output 同步 ctx.drawImage()       │
│   │                                  • canvas 2D { desynchronized: true }, 0 缓冲/rAF  │
│   ├─ audioChannel.onmessage ──► OpusAudioPlayer (AudioDecoder + AudioContext 40ms)    │
│   │                             • 无 ptsUs 重排; 主线程 50次/s 分配; 溢出回弹叠音 Bug   │
│   ├─ 3s ABR 轮询 (computeAdaptiveBitrate): 仅看 RTT 与 decodeQueueSize>5 (网络丢包盲区) │
│   └─ DisplayInputController (moveThrottleMs=16, 双次 getBoundingClientRect)            │
│       ──► controlChannel ──► CastDaemon.handleTouchEvent (每帧同步 Binder IPC 查尺寸)   │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 Android 采集、编码与跨进程桥接现状核验

| 模块与精确代码位置 | 关键符号 / 常量 / 行为 | 已核实的瓶颈与缺陷 |
| --- | --- | --- |
| `android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt:29, 255-279` | `MediaFormat.MIMETYPE_VIDEO_AVC`、`COLOR_FormatSurface`、`KEY_BIT_RATE`（默认 `2_000_000` bps，范围 `400_000..8_000_000`，`:217`）、`KEY_I_FRAME_INTERVAL = 2`（`:260`）、`KEY_REPEAT_PREVIOUS_FRAME_AFTER = 100_000`（`:261`）、API 29+ `KEY_MAX_FPS_TO_ENCODER = maxFps.toFloat()`（`:265`）、`KEY_MAX_B_FRAMES = 0`（`:266`）、`KEY_PREPEND_HEADER_TO_SYNC_FRAMES = 1`（`:267`）、API 30+ `KEY_LOW_LATENCY = 1`（`:270`） | ① **未设置 7 项关键编码参数**：`KEY_BITRATE_MODE`、`KEY_OPERATING_RATE`、`KEY_PRIORITY`、`KEY_INTRA_REFRESH_PERIOD`、`KEY_PROFILE`、`KEY_LEVEL`、`KEY_LATENCY`（API 26–29 缺低延迟提示；SoC 默认 VBR 导致 IDR 码率突冲 60–150 KB）；<br>② **API 26–28 无内联 SPS/PPS**：`minSdk = 26`（`android/app/build.gradle.kts:62`），`drainLoop`（`:334-340`）未缓存 `BUFFER_FLAG_CODEC_CONFIG`，首包在不可靠通道丢失将导致永久无法起播。 |
| `VirtualDisplaySession.kt:29, 132-214, 216-229` 与 `CastDaemon.kt:48, 232-244, 289` | `private val maxFps: Int`（构造期不可变）；`CastDaemon.currentMaxFps = 30`；`updateBitrate()` 仅设 `PARAMETER_KEY_VIDEO_BITRATE` 与可选 `PARAMETER_KEY_REQUEST_SYNC_FRAME` | **主屏 `display_0` 永久锁死 30 fps**：`display_0`（`launcher`）在 `onChannelsReady` 瞬间创建（`web/src/main.ts:391-393`），早于首次 ABR `BITRATE_CONTROL`；后续 `updateBitrate()` 与 `resize()` 均复用构造期 `this.maxFps = 30`，导致即使用户在 LAN 选择 `auto (45 fps)` 或 `hd (60 fps)`，主屏依然永远 30 fps。 |
| `VirtualDisplaySession.kt:132-214, 327-352` | `resize()` 在 `synchronized(resizeLock)` 中先启动 `newCodec`（`:144`）与 `startDrainThread(newCodec)`（`:189`），再置 `oldDrainFlag?.set(false)`（`:192`）与 `oldCodec?.stop()`（`:198`）；`drainLoop` 每次 `dequeueOutputBuffer(info, 20_000)` 分配 `ByteArray(info.size)`（`:337`） | ① 3 槽位全开时执行 `resize()` 会短暂并发 **4 路硬件 H.264 编码器**，中端 SoC 存在硬编实例耗尽风险；<br>② 新旧两个 `enc-*` drain 线程存在短暂并发写同一 `slotIndex` 窗口；<br>③ 传递 SurfaceFlinger `CLOCK_MONOTONIC` 时间戳（`info.presentationTimeUs`，`:339`），与音频时钟域割裂。 |
| `android/app/src/main/java/com/niocast/daemon/CastDaemon.kt:35-36, 58-68, 82-124` | `DAEMON_PORT = 27183`、`tcpNoDelay = true`、`sendBufferSize = 256 KB`、`MAX_OUTBOUND_QUEUE = 28`（`LinkedBlockingDeque`）跨 3 路视频 + 音频共享 | ① **容量偏小且共享**：3 路 30 fps + 50 pkt/s 音频 = 140 pkt/s，28 槽仅约 200 ms（60 fps 下仅 ~120 ms）；<br>② **无锁溢出竞态（`:109-122`）**：4 个生产者线程并发检查 `remainingCapacity() == 0`、遍历删旧 P 帧、再 `offerLast()`，并发下仍可能静默丢弃高优 IDR 或音频；<br>③ **单 TCP 队头阻塞（`:88`）**：大体积视频 IDR 阻塞 240 B `AUDIO_OPUS`；<br>④ **静默丢帧无序号缺口通知**：被丢弃的 P 帧不递增 `frameSeq`，下游直接拿错参考帧解码花屏。 |
| `CastDaemon.kt:296-343` 与 `HiddenApi.kt:51-54, 59-74, 456-485, 778` | `handleTouchEvent()` 在单控制读线程处理每次触控；`swipe`/`pagescroll` 每次 `Thread { ... Thread.sleep(14) }.start()`（`:328-340`） | 每一次 62.5 Hz `touchmove` 均同步调用 `HiddenApi.getDisplayLogicalSize(session.displayId)`（`CastDaemon.kt:301` → `HiddenApi.kt:51-54`），委托 `getDisplayLogicalMetrics()`（`HiddenApi.kt:59-74`）触发反射 + `DisplayManagerGlobal.getDisplayInfo` Binder IPC；滑动手势创建无界裸线程。 |
| `android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt:24-27, 48-56, 109-230` | `REMOTE_SUBMIX`、48 kHz 立体声 16-bit、`PCM_FRAME_BYTES = 3840`（20 ms）、`AudioRecord` 缓冲 `≥ PCM_FRAME_BYTES * 6`（≥120 ms）、`c2.android.opus.encoder` 96 kbps（未设 Opus `inband_fec`） | **音视频时钟域彻底错位（`:192-193`）**：`ptsUs = (totalSamples * 1_000_000L) / SAMPLE_RATE` 从 `0 µs` 起算（且 `dequeueInputBuffer` 超时跳过会累积时钟漂移），而视频 PTS 为开机单调微秒数（`10^11–10^13 µs`），导致 Web 端**完全无法做基于 PTS 的音画同步**。 |
| `android/app/src/main/java/com/niocast/service/CastForegroundService.kt:252-295, 536-569` | `readDaemonLoop` 单 `Dispatchers.IO` 协程 64 KB 读 + `buf.copyOf(n)`（`:544`）→ `StreamParser.push()`（`PacketProtocol.kt:115-153`）→ `copyOfRange(8)`（`:553`）；`PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_LOW_LATENCY`（API 29+） | ① 单次 64 KB 读取包含多帧时，`StreamParser` 反复 `copyOfRange` 产生 **O(N²) 尾部拷贝**与 4 次拷贝 + 第 2 次全帧校验；<br>② `WifiLock` 仅作用于 Wi-Fi STA 省电模式，对手机作为 SoftAP（热点）的射频调度或 OEM 温控降频无约束力。 |

### 2.3 传输、分片、重组与拥塞控制现状核验

| 模块与精确代码位置 | 关键符号 / 常量 / 行为 | 已核实的瓶颈与缺陷 |
| --- | --- | --- |
| `android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:55-56, 69, 278-290, 330-369` | `stream-webrtc-android:1.3.8`；`videoChannel` / `audioChannel` 均为 `ordered = false, maxRetransmits = 0`；`MAX_VIDEO_BUFFERED_BYTES = 128 KB`（IDR 上限 `512 KB`；音频 `64 KB`）；`MAX_FRAG_BYTES = 8_192`（覆写 `DEFAULT_MAX_FRAG_PAYLOAD = 14_000`）；`frameSeq = AtomicInteger(0)` 全局共享 | ① **静默丢非 IDR 未递增 `frameSeq`（高危 Bug，`:338-346`）**：当 `buffered > 128 KB` 丢弃 P 帧时直接 `return`，跳过 `frameSeq.getAndIncrement()`，下一 P 帧序号仍连续，Web 判定 `gap = false` 送入解码器引发严重马赛克/绿屏花屏；<br>② **跨 3 槽位共享 `frameSeq` 与 128 KB 缓冲池**：副屏突发 I 帧可挤占并丢弃主屏帧，且序号交错放大伪缺口；<br>③ **`dc.send()` 返回值被忽略（`:350`）**；<br>④ **历史注释误导**：`WebRtcCastManager.kt:46` 与 `webrtc.ts:73` 提及的原生 `AudioTrack`（`:221-237`）仅在授予 `RECORD_AUDIO` 时采集手机麦克风 `phone_audio_0`，并非内录音频。 |
| `PacketProtocol.kt:30, 39-153` 与 `shared/src/framing.ts:6-32, 47-106, 180-217` 与 `shared/src/protocol.ts:37, 213-220` | 内层 `0xAA 0x55`（10 B 头 + 16-bit 逐字节求和校验）+ 外层 `0xFB`（11 B 头，`uint16 frameId`、`uint8 fragTotal (1..255)`、`uint8 fragIdx`、`uint48 ptsUs`）；`AV_BACKPRESSURE_STATS` 接口已定义 | ① **全链路 11 次（单片 ≤8 KB）/ 12–13 次（多分片 >8 KB）全帧内存拷贝 + 4 次冗余软件逐字节校验 + 3 次全帧 H.264 NALU 扫描**（单片 `fragTotal===1` 在 `framing.ts:260` 走零拷贝 `subarray`；底层回环 TCP 与 DTLS-SCTP 已自带校验与 AEAD 加密，应用层 4 次逐字节求和纯属 CPU 浪费）；<br>② `AV_BACKPRESSURE_STATS` 在 Android 与 Web 端**均未实现**，发送端真实 `bufferedAmount` 与丢帧数完全未回传。 |
| `shared/src/framing.ts:231-336` 与 `web/src/core/webrtc.ts:96, 788-805` | 单一全局 `FrameReassembler(fragTtlMs=1000, maxPending=64)`；`fragTotal === 1` 走快路径立即 `deliver()`；`deliver()` 仅判断 `frameId !== ((lastDeliveredId + 1) & 0xffff)` 并无条件 `this.lastDeliveredId = frameId`（`:315-320`） | ① **单片超车多分片引发“三重伪 gap 级联”Bug**：`ordered=false` 下若 1 片帧 `N+1` 比多分片帧 `N` 早 1 ms 拼齐：`N+1` 触发第 1 次 `gap=true`（冻结并置 `lastDeliveredId=N+1`）→ 1 ms 后 `N` 拼齐触发第 2 次 `gap=true` 且 **`lastDeliveredId` 倒退回 `N`** → 随后 `N+2` 到达对比 `N+1` 再次触发第 3 次 `gap=true`；<br>② **跨槽位连坐冻结**：3 个显示槽位共用单一 `FrameReassembler`，任意一屏丢片或乱序均会冻结其他健康屏幕。 |
| `web/src/core/webrtc.ts:167-185, 887-1030` 与 `web/src/core/videoDecoder.ts:70-112` 与 `web/src/main.ts:436` | ABR 每 **3,000 ms** 轮询 `pc.getStats()`；`auto` 基线 `host=4.0M/45fps`、`srflx=2.6M/30fps`、`relay=1.8M/30fps`；单槽按 `baseBps / slots^0.65`（手动预设按 `/ sqrt(slots)`）分配；`#diag-modal` 展示诊断字段 | ① **ABR 严重盲区**：`droppedFramesRecent` 仅统计 `decodeQueueSize > 5`（`videoDecoder.ts:197-199`），对网络丢包、重组 gap、IDR 冻结弃帧及 Android `bufferedAmount` 丢帧**完全无感知**；<br>② **ABR 非 `host` 路径错升 45 fps Bug（`videoDecoder.ts:96, 104-106`）**：`relay`、`srflx`、`prflx` 与 `unknown` 初始 `maxFps = 30`，但当 `80 < rttMs <= 140` 且 `droppedFramesRecent <= 8` 时写死 `maxFps = 45`（未取 `Math.min`），反而在公网/中继高延迟下把帧率从 30 错升至 45；<br>③ **`sendControl()` 失败仍覆写 ABR 缓存（`webrtc.ts:988-999`）**：未检查 `sendControl()` 返回值（`:167-175`）即先覆写 `lastBitrateSentBps` 与 `lastFpsSent`，若首帧 `ice === "connected"` 时 `controlChannel` 尚未 `"open"`，会静默丢弃首次 `BITRATE_CONTROL` 并抑制后续下发直到差值 `> 250 kbps` 或 `maxFps` 变化；<br>④ **多槽位总码率反增**：3 槽位在 `auto` 下总码率达 `1.47×`（5.88 Mbps），`hd` 下达 `1.73×`（8.66 Mbps），极易击穿共享 128 KB 发送缓冲；<br>⑤ **多槽位 IDR 风暴（`webrtc.ts:177-185` + `CastDaemon.kt:238-243`）**：`requestKeyFrame()` 省略 `displayName`，导致单屏缺帧强迫全部 2–3 路编码器同时吐出 IDR（瞬时 150–300 KB 冲击）；<br>⑥ **诊断失真（`webrtc.ts:1024`）**：`#diag-modal` 的 `audioLost` 读取的是 RTP `inbound-rtp.packetsLost`，对于走 `audioChannel` 的内录音频恒显示 `0`。 |

### 2.4 Web 解码、渲染、音频与反控现状核验

| 模块与精确代码位置 | 关键符号 / 常量 / 行为 | 已核实的瓶颈与缺陷 |
| --- | --- | --- |
| `web/src/core/videoDecoder.ts:124-311` | `canvas.getContext("2d", { alpha: false, desynchronized: true })`（`:140`）；`VideoDecoder.configure({ codec: "avc1.640029", optimizeForLatency: true })`（`:159-162`）；`decodeQueueSize > 5 && !isIdr` 丢帧（`:197-200`）；`hasGap && !isIdr` 冻结等 IDR（`:203-212`，请求节流 `1,200 ms`，`:306`）；`handleFrame` 在 `VideoDecoder.output` 同步 `ctx.drawImage(frame)` 并 `frame.close()`（`:275-294`） | ① **1.2–2.0 s 冻结放大器**：任意 `hasGap` 清空 `hasKeyFrame` 后静默丢弃后续全部 P 帧，等待 `1,200 ms` 节流请求或 `2,000 ms` 周期 GOP；<br>② **积压丢帧花屏 Bug（`:197-200`）**：`decodeQueueSize > 5` 丢弃 P 帧时**未置 `hasKeyFrame = false`**，后续 P 帧因缺参考帧花屏；<br>③ **零视频抖动缓冲 & 零 rAF VSync 节拍**：完全忽略 `frame.timestamp`，突发到达帧在同一刷新周期内连续覆写并随后出现停顿空白，叠加 `desynchronized: true` 易引发画面撕裂与抽动；<br>④ 编解码器写死 `avc1.640029`，未用 `isConfigSupported()` 探测 `hardwareAcceleration: "prefer-hardware"`。 |
| `web/src/core/audioPlayer.ts:5-233` | `AudioContext({ sampleRate: 48_000, latencyHint: "interactive" })`（`:26`）；`AudioDecoder(opus, 48kHz, 2ch)`（`:39-50`）；目标缓冲 `40 ms`，欠载 `< 5 ms` 或溢出 `> 220 ms` 时重置 `nextPlayTime = now + 0.04`（`:184-186`） | ① **溢出回弹叠音 Bug（`:184-193`）**：`nextPlayTime > now + 0.22` 回弹到 `now + 0.04` 时，**未停止/断开已调度在 `[now+0.04, now+0.22]` 的旧 `AudioBufferSourceNode`**，导致约 **180 ms 新旧声音重叠双声道混响**；<br>② 无 `ptsUs` 乱序重排与丢包 PLC；<br>③ 主线程每 20 ms（50 次/秒）分配新 `AudioBuffer` + `AudioBufferSourceNode`，增加车机浏览器 GC 与主线程抖动。 |
| `web/src/core/inputController.ts:66-74, 312, 322, 460, 507` 与 `displaySlot.ts:344-352` 与 `slotLayout.ts:31-53` | `moveThrottleMs = 16`（~62.5 Hz）；`maxEdge = 1280` 对齐编码尺寸（1x 竖屏 `576×1280`=0.74 MP，2x 宽屏 `1088×1280`=1.39 MP，全屏横屏 `1280×720–800`） | ① 每次 `pointermove` 先调 `toCanvasCoords()`（`:312`）再调 `emitTouch()`（`:322, 507`），触发**双次 `getBoundingClientRect()`** 同步强制回流；<br>② 3 槽位并发像素负载达 **2.21–2.87 MP/帧**（30–60 fps 下 66–172 MP/s），全部挤压在单队列、单回环 TCP、单 `frameSeq`、单 `128 KB` 通道与单浏览器主线程上。 |

### 2.5 端到端延迟、内存拷贝与校验开销拆解表

> 注：以下延迟区间基于当前代码已核实参数（`PCM_FRAME_BYTES`、`KEY_I_FRAME_INTERVAL=2`、`40 ms` 音频缓冲、`16 ms` 触控节流、`8_192 B` 分片、`128 KB` 发送上限）与标准 MediaCodec/WebRTC/Chromium 耗时模型推演，属静态分析估算，需在实车以遥测标定。

#### 表 2-A：视频端到端路径（Android SurfaceFlinger → 车机浏览器 `<canvas>`）

| 阶段 | 组件与代码定位 | 预估耗时（LAN `host` / TURN `relay`） | 用户态/JNI 全帧拷贝 | 校验 / NALU 扫描 | 核心瓶颈 / 风险 |
| --- | --- | --- | --- | --- | --- |
| 1 | SurfaceFlinger 合成 → `MediaCodec` Surface（`VirtualDisplaySession.kt:257`） | ~8–16.7 ms（60–120 Hz 1 VSync） | 0（GPU 零拷贝） | — | `maxFps` 锁死 30 fps（`:29, 265`） |
| 2 | 硬件 H.264 编码 + `dequeueOutputBuffer(20_000)`（`VirtualDisplaySession.kt:274-278, 331-339`） | ~8–20 ms（API 30+ `KEY_LOW_LATENCY=1`；API 26–29 约 15–35 ms） | **#1** `ByteArray(info.size)`（`:337`） | — | 未设 `KEY_BITRATE_MODE` 致 VBR IDR 尖峰 |
| 3 | `CastDaemon.enqueueFrame` + `outboundQueue(28)` + `daemon-writer`（`CastDaemon.kt:82-124`） | ~1–4 ms（拥塞时可达 ~200 ms） | **#2** `8B+h264`（`:104`）、**#3** `encodeInnerPacket`（`:107`） | **校验 #1**、**NAL 扫描 #1** | 3 视频+音频共享 28 槽；无锁竞态；单 TCP HOL |
| 4 | 回环 TCP `127.0.0.1:27183` 内核传输（`CastDaemon.kt:88` → `CastForegroundService.kt:542`） | ~0.3–1.5 ms | 内核 socket 拷贝 | — | 跨本地回环重复做 `0xAA 0x55` 封装 |
| 5 | `CastForegroundService.readDaemonLoop` + `StreamParser`（`CastForegroundService.kt:536-555`, `PacketProtocol.kt:115-153`） | ~0.5–3 ms | **#4** `buf.copyOf`、**#5** `merged`、**#6** `payload`、**#7** `copyOfRange(8)` + O(N²) tail copy | **校验 #2** | 单 IO 协程承担 4 次拷贝 + 冗余校验 |
| 6 | `WebRtcCastManager.sendVideoFrame` → usrsctp/DTLS（`WebRtcCastManager.kt:330-355`） | ~1–5 ms（近 128 KB 拥塞时 ~100–250 ms） | **#8** `encodeInnerPacket`、**#9** `fragmentFrame`、**#10** JNI `dc.send` | **校验 #3**、**NAL 扫描 #2** | 8 KB 分片→~7 UDP 包；丢 P 帧未增 `frameSeq`；跨槽共享序号 |
| 7 | 网络单程传输（0.5 RTT） | **LAN `host`：~3–15 ms**；国内 STUN：~15–40 ms；跨境 CF TURN：~60–180 ms | — | DTLS AEAD + SCTP CRC32C | 零重传：1% UDP 丢包 → 13.1% 16KB P 帧 / 43.0% 64KB IDR 丢失 |
| 8 | 浏览器 `videoChannel.onmessage` → `FrameReassembler` → `parseSingleInnerPacket`（`webrtc.ts:788-805`, `framing.ts:242-322`） | 正常 ~1–5 ms；**缺口/乱序冻结 1,200–2,000 ms** | **#11** 多分片 `merged`（`framing.ts:291`） | **校验 #4** | 单全局重组器 + `lastDeliveredId` 倒退 3 重伪 gap |
| 9 | WebCodecs `SlotVideoDecoder.feed` + 硬件解码（`videoDecoder.ts:159-253`） | ~6–18 ms（`optimizeForLatency: true`） | **#12** `EncodedVideoChunk`（`:242`）；拼 SPS/PPS 时 **#13**（`:229`） | **NAL 扫描 #3** | `decodeQueueSize>5` 丢帧未清 `hasKeyFrame` 致花屏 |
| 10 | 同步 `ctx.drawImage(frame)`（`desynchronized: true`）→ 屏幕扫描（`videoDecoder.ts:140, 275-294`） | ~4–16.7 ms（0–1 VSync） | GPU blit / 纹理上传 | — | **0 ms 抖动/rAF 节拍** → 突发覆写 + 停顿 + 撕裂 |
| **合计** | **视频端到端（Glass-to-Glass）** | **LAN：~33–105 ms**（10 阶段算术和 32.8–104.9 ms；非同时最坏典型稳态 ~55–70 ms，P95 ~85 ms）；**TURN：~90–270 ms**（算术和 89.8–269.9 ms，典型 ~160–175 ms）；**丢包/乱序尖峰：+1,200–2,000 ms** | **11 次（单片 ≤8 KB）/ 12–13 次（多分片 >8 KB）** | **4 次校验 + 3 次 NAL 扫描** | **稳态裸延迟低，但尾延迟与抖动被灾难性放大** |

#### 表 2-B：音频端到端路径（`REMOTE_SUBMIX` → 车机浏览器 WebAudio）

| 阶段 | 组件与代码定位 | 预估耗时（LAN / TURN） | 关键说明 |
| --- | --- | --- | --- |
| 1 | `AudioRecord` `REMOTE_SUBMIX` 20 ms 读帧 + AudioFlinger 混音（`AudioCaptureSession.kt:110-185`） | ~30–45 ms | 采集缓冲 `≥ 120 ms`（`PCM_FRAME_BYTES * 6`） |
| 2 | `c2.android.opus.encoder` 96 kbps（`AudioCaptureSession.kt:48-56, 186-221`） | ~5–15 ms | 合成 0 起算 PTS，与视频单调时钟不兼容 |
| 3 | `CastDaemon` → 回环 TCP → `CastForegroundService` → `audioChannel`（`maxRetransmits=0`） | ~2–8 ms（若被视频大 IDR 阻塞在回环 TCP 上则更高） | 64 KB 丢弃上限；经历 3 次 `0xAA 0x55` 校验 |
| 4 | 网络单程传输（0.5 RTT） | LAN：~3–15 ms；TURN：~60–180 ms | 无序不可靠，无 Opus FEC/PLC |
| 5 | `OpusAudioPlayer` WebCodecs `AudioDecoder` + WebAudio `40 ms` 目标缓冲（`audioPlayer.ts:26, 39-50, 182-194`） | ~40 ms 缓冲 + ~10–20 ms WebAudio 硬件输出 | 无 `ptsUs` 重排；主线程 50 次/秒分配；溢出回弹叠音 Bug |
| **合计** | **音频端到端** | **LAN：~90–145 ms**（算术和 90–143 ms，典型 ~105–120 ms）；**TURN：~150–310 ms**（算术和 147–308 ms） | **关键发现：当前 LAN 下音频本身已比视频（~33–105 ms，典型 ~55–70 ms）滞后约 35–65 ms（中位差约 48 ms）！** |

#### 表 2-C：反向触控闭环路径（`<canvas>` 触控 → Android 注入 → 画面反馈）

| 阶段 | 组件与代码定位 | 预估耗时（LAN / TURN） | 关键说明 |
| --- | --- | --- | --- |
| 1 | 浏览器 `pointerdown`/`pointermove`（`moveThrottleMs=16`，`inputController.ts:73, 277-326`） | 0–16 ms（按下/抬起 0 ms） | 每次 `pointermove` 触发双次 `getBoundingClientRect()`（`:312, 507`） |
| 2 | `controlChannel`（`ordered=true`）+ 0.5 RTT（`webrtc.ts:167-175`） | LAN：~3–15 ms；TURN：~60–180 ms | 可靠有序通道，载荷 ~150 B JSON |
| 3 | Android 回环转发 → `CastDaemon.handleTouchEvent`（`CastDaemon.kt:296-343`, `HiddenApi.kt:51-54, 59-74, 778`） | ~2–6 ms | 每次事件同步 Binder IPC 查 `getDisplayLogicalSize`→`getDisplayLogicalMetrics`（`CastDaemon.kt:301`）；注入为异步模式 `0` |
| 4 | Android App UI 响应 + 视频回传端到端（表 2-A） | LAN：~33–105 ms（典型 ~55–70 ms）；TURN：~90–270 ms | **闭环耦合**：视频每增加 `+X ms` 缓冲，触控跟手延迟直接增加 `+X ms` |
| **合计** | **触控到像素闭环（Touch-to-Glass）** | **LAN：~38–142 ms**（典型稳态 ~65–95 ms）；**TURN：~152–472 ms** | 车机交互舒适上限约 100–150 ms；被动观影可容忍 150–300 ms |

---

## 3. 深度分析与方案对比

### 3.1 核心权衡：以可控延迟换取流畅度的收益、边界与代价

#### 3.1.1 拆解三个正交指标：为什么“零延迟设计”反而更卡？

工程上必须把主观“卡顿”拆解为三个正交维度，否则极易陷入“越压延迟越卡”的误区：

1. **平均端到端延迟（Mean E2E Latency）**：决定触控**跟手性**（当前 LAN 典型稳态 ~55–70 ms，10 阶段算术区间 ~33–105 ms，裸延迟表现优秀）。
2. **帧间隔方差 / 节拍抖动（Inter-Frame Jitter / Frame Pacing）**：相邻画面呈现时间与屏幕刷新周期（60 Hz = 16.67 ms）的偏差，决定视觉**丝滑度（Judder）**。当前完全没有接收端抖动/rAF 节拍缓冲，无线突发到达会导致多帧挤在同一 VSync 周期被瞬间覆盖，随后出现 50–80 ms 静止空窗。
3. **尾部冻结时长（P99 Stall / Freeze Duration）**：决定肉眼**明显卡死感**。当前零重传 + 单包缺口即清 `hasKeyFrame` 等待 1.2–2.0 s IDR，使 P99 尾部停顿比平均延迟高出 **20–40 倍**。

#### 3.1.2 车机人因感知阈值与音画同步红线

| 维度 | 权威人因与行业标准 | 对 `android-screen-cast` 车机场景的工程指导 |
| --- | --- | --- |
| **直接触控延迟** | Ng et al., ACM UIST 2012 (*Designing for Low Latency Direct-Touch Input*)：直接触控拖拽人类可察觉差异低至 5–10 ms；1 m/s 拖拽时 100 ms 延迟对应 100 mm 脱手偏移，商用触控基线 50–200 ms | **<80–100 ms**：跟手安全；<br>**100–150 ms**：点按/地图可接受，拖拽略发黏；<br>**>200 ms**：驾驶中易引发反复误触与视线偏离（**安全红线**）。因此**绝不可全天候固定叠加 >80 ms 缓冲**。 |
| **60 Hz 屏帧率与 VSync 拍频** | 60 Hz 屏幕刷新周期为 16.67 ms；30 fps（每 2 VSync）与 60 fps（每 1 VSync）整数倍对齐无拍频；**45 fps 无法整除 60 Hz，必然产生 `1:2:1:2` 周期性 Judder** | 当前 `videoDecoder.ts:82, 96` 中 `balanced` 与 `auto(host)` 预设目标帧率为 **`45 fps`**，天生与车机 60 Hz 屏拍频冲突。应统一收口为 **24（弱网省流）/ 30（公网与均衡）/ 60 fps（局域网主交互与观影）**。 |
| **音画唇音同步（Lip-Sync）** | **ITU-R BT.1359**：可察觉区 **[+45 ms 音早, −125 ms 音晚]**，可接受区 **[+90 ms, −185 ms]**；<br>**EBU R37**：广电端到端容差 **[+40 ms 音早, −60 ms 音晚]** | 人类对**“声音早于画面（+45 ms）”的敏感度远高于“声音晚于画面（−125 ms）”**（自然界光速快于声速）。 |

> **关键交叉发现（重新校准音画同步策略）**：结合表 2-A 与表 2-B，当前局域网下音频端到端约 **90–145 ms（典型 ~105–120 ms）**，本来就比视频（**33–105 ms，典型 ~55–70 ms**）滞后约 **35–65 ms（中位差约 48 ms，共享 0.5 RTT 抵消）**，恰好落在 ITU-R BT.1359 音频略晚的宽容区内。因此：
> - **给 LAN 视频增加 +30–60 ms 缓冲，反而会缩小当前 35–65 ms 的音画偏差，改善唇音同步！**
> - **但一旦将视频缓冲扩展到 >80–120 ms（如纯免触控观影模式或高抖动公网）**，视频延迟就会反超音频并迅速刺穿 **+45 ms 音频过早红线**！此时**必须**先在 Android 侧统一音视频 `CLOCK_MONOTONIC` 时间戳，并动态抬高 `OpusAudioPlayer` 目标缓冲，使音频始终保持相对视频滞后 0–20 ms。

#### 3.1.3 三大工程硬红线（Guardrails）

1. **硬红线一：WebCodecs 硬件解码 GPU 表面池耗尽（严禁解码后缓存 `VideoFrame`）**
   - 依据 W3C WebCodecs 规范，`VideoFrame` 持有底层硬件解码器零拷贝 GPU 表面（Chromium VA-API / MediaCodec / V4L2 / DXVA 表面池通常仅 **4–16 帧**），必须显式调用 `frame.close()` 归还，绝不能依赖 JS GC。
   - 车机骁龙 8155 / 8295 浏览器在 3 槽位（`display_0/1/2`）并发硬解时单路可用表面更加紧张。若在 `VideoDecoder.output` 之后缓存 3–5 帧 `VideoFrame` 做抖动缓冲，极易耗尽表面池导致 `VideoDecoder` **静默阻塞停止输出（Silent Decoder Stall）**。
   - **唯一安全解**：把 20–80 ms 抖动/乱序缓冲全部放在**解码前的压缩态 `EncodedVideoChunk` 队列**（纯 `Uint8Array`，单路 4 Mbps × 80 ms 仅占 ~40 KB 内存、零 GPU 占用）；解码后仅保留 **1 槽位 `pendingFrame`** 等待下一 `rAF`，新帧到达若旧帧未绘则立即 `oldFrame.close()` 覆写。

2. **硬红线二：驾驶场景触控安全与双模式自动切换**
   - 挂钩 `DisplayInputController.bindEvents()`（`web/src/core/inputController.ts:66-74, 277-357`）实际绑定的 DOM 事件 `pointerdown` / `pointermove` / `wheel` / `keydown`（注：`"touchstart"` / `"touchmove"` 是其内部向控制通道发射的 JSON `event_type`，而非直接监听的 DOM Touch Events）：触控活跃时立即在 1–2 帧内收紧缓冲至 `0–16 ms`（并保持 1.5–2.0 s 防抖）；无触控后平滑恢复至 `30–80 ms`。
   - 复用仓库已维护的 `LONG_VIDEO_APPS` / `SHORT_VIDEO_APPS` 列表（`web/src/core/mediaKey.ts:19-37`），仅当聚焦应用命中长/短视频且无触控时，才允许在抖动链路下自动扩展至 120–180 ms（并同步联动音频缓冲）。

3. **硬红线三：精准区分“增加缓冲有效 vs 无效/有害”的 6 类卡顿根因**

| 编号 | 卡顿根因类型 | 增加 +30–100 ms 缓冲是否有效？ | 机理说明与正确治本手段 |
| --- | --- | --- | --- |
| 1 | **Wi-Fi / 手机热点 / 4G 短时到达抖动（10–60 ms）** | **极其有效** | 吸收到达间隔方差，由 `rAF` 按恒定 16.67/33.33 ms 输出，彻底消除微抖动 |
| 2 | **0.1%–3% 随机/短突发丢包引发 1.2–2.0 s IDR 冻结** | **极其有效（ROI 最高）** | 留出 1 RTT 重传与乱序重组窗口，将 1.2–2.0 s 冻结压至 40–80 ms |
| 3 | **多分片帧乱序完成（单片超车前序多分片帧）** | **极其有效** | 20–40 ms 预解码重排窗口恢复自然序号，根除伪 `gap=true` |
| 4 | **持续带宽饥饿（目标码率 > 链路持续吞吐）** | **完全无效（有害）** | 队列必然持续填满并溢出，纯增排队延迟（Bufferbloat）；必须靠 **AIMD ABR 降码率 + CBR 限峰** |
| 5 | **手机端编码器掉帧 / 过热降频 / 30 fps 锁死** | **完全无效** | 源头缺帧无法靠接收端缓存补帧；必须靠 **修复 `maxFps`、降拷贝、合理分辨率与槽位降级** |
| 6 | **车机浏览器 3 槽位并发硬解饱和（`decodeQueueSize` 积压）** | **完全无效（有害）** | 解码吞吐不足时加缓冲仅增加延迟，解码后加缓冲更会触发 **GPU 表面池死锁**；必须按槽位限帧/限分辨率 |

---

### 3.2 四大候选架构深度对比（架构 A / B / C / D）

#### 架构 A：接收端有界抖动/乱序缓冲 + `requestAnimationFrame` VSync 节拍

```text
[videoChannel 0xFB]
   │
   ▼
[Per-Slot FrameReassembler] ──(1. 按槽位独立 frameSeq 拼帧, 修复 16-bit 滑窗与倒退 Bug)
   │
   ▼
[Pre-Decode EncodedVideoChunk Queue] ──(压缩态字节缓冲: 触控 0~16ms / 流畅 30~80ms; IDR 到达时快速冲刷过期缺口 P 帧)
   │  • 吸收乱序与 PR-SCTP 1-RTT 重传 (单路 4Mbps×80ms ≈ 40KB, 零 GPU 占用)
   │  • 按 targetDecodeMs = baseOffsetMs + ptsUs/1000 + jitterBufferMs - decodeLeadMs 节拍喂帧 (baseOffsetMs 慢速漂移追踪)
   ▼
[WebCodecs VideoDecoder (optimizeForLatency: true, hardwareAcceleration: "prefer-hardware")]
   │
   ▼
[1-Slot Pending VideoFrame Holder] ──(至多持有 1 帧! 新帧覆盖旧帧时立即 oldFrame.close())
   │
   ▼
[requestAnimationFrame VSync Loop] ──(严格按 60Hz VSync 绘制并立即 frame.close())
```

- **动态抖动估算**：采用 RFC 3550 风格到达间隔抖动 EWMA `J = J + (|D| - J) / 16`，在流畅模式下令 `jitterBufferMs = clamp(2.5 * J + rttMargin, 30, 80)` ms；触控触发时平滑收紧至 `0–16 ms`（避免硬跳造成画面闪跳）。
- **长时间行车晶振漂移追踪（Clock-Skew / Drift Tracking）**：手机 `CLOCK_MONOTONIC` 与车机浏览器 `performance.now()` 两颗独立晶振通常存在 **20–100 ppm** 的频率偏差（即 **72–360 ms/小时**）。若采用静态锚点 `(baseLocalMs, basePtsUs)`，在 1–2 小时高速行车中会必然出现两种退化之一——手机时钟偏慢导致 30–80 ms 抖动缓冲被彻底抽干（持续微卡顿），或手机时钟偏快导致队列持续累积 `>150 ms` 延迟并被迫跳帧。因此必须引入**连续慢速时钟偏移追踪器**：利用 10–30 s 滑动窗口的最小传输偏移估算 `minTransitMs = min(localArrivalMs - ptsUs / 1000)`，或通过低通 PLL 以约 **0.01%–0.05%/s** 的极慢速率平滑微调 `baseOffsetMs`，在不扰动帧节拍的前提下彻底消除数小时长途驾驶的时钟漂移。
- **`canvas 2D` `desynchronized` 与 `OffscreenCanvas` 取舍**：当前 `videoDecoder.ts:140` 写死 `{ alpha: false, desynchronized: true }`。在支持直接扫描输出（Direct Scanout）的 Chromium 车机上，`desynchronized: true` 虽能减少约 8–16.7 ms 合成延迟，但脱离 VSync 易引起水平撕裂与 `rAF` 拍频失步。因 context 创建后不可动态更改该属性，建议：① 流畅路径评估改为 `desynchronized: false`（或提供“抗撕裂流畅 / 极限低延迟”开关）；② 将解码与绘制迁至 `OffscreenCanvas` Web Worker，避免主线程 DOM 布局与触控事件阻塞 `rAF`。
- **音频端配套升级（`OpusAudioPlayer`）**：
  - 立即修复 `audioPlayer.ts:184-193` 溢出回弹叠音 Bug（追踪并 `stop()/disconnect()` 被回弹覆盖的旧 `AudioBufferSourceNode`）；
  - 进一步增加基于 `ptsUs` / 序列号的轻量乱序队列，并迁至 **`AudioWorkletNode` 环形缓冲（Ring Buffer）**，消除主线程 50 次/秒对象分配，采用 0.99×–1.01× 轻微重采样（或线性插值）平滑追赶/降速，避免硬跳 `nextPlayTime = now + 0.04` 的咔嗒声，同时与视频 `jitterBufferMs` 动态联动。

---

#### 架构 B：传输层部分可靠性调优（PR-SCTP / DataChannel）

1. **分片尺寸与丢包放大效应数学量化**：
   WebRTC DTLS/SCTP/UDP 的有效路径 MTU 约 ~1,200 B（单 UDP 载荷约 1,150–1,180 B）。当前 `WebRtcCastManager.kt:56` 设 `MAX_FRAG_BYTES = 8_192`（+11 B 帧头 = 8,203 B），dcSCTP 需将其二次拆为 **~7 个 UDP 数据报**。在独立随机 UDP 丢包率 $p$ 下：

   | 网络状况 | 单 UDP 丢包率 $p$ | 8 KB 单片（7 UDP 包）失败率 | 16 KB P 帧（14 UDP 包）失败率 | 40 KB IDR（35 UDP 包）失败率 | 64 KB IDR（56 UDP 包）失败率 | **开启 `maxRetransmits=1` 后 40 KB IDR 失败率（独立重传 $p^2$）** |
   | --- | --- | --- | --- | --- | --- | --- |
   | 轻度热点干扰 | 0.2% | **1.39%** | **2.76%** | **6.77%** | **10.61%** | **0.014%**（下降 **480 倍**） |
   | 典型无线/4G 波动 | 1.0% | **6.79%** | **13.13%** | **29.66%** | **43.04%** | **0.35%**（下降 **85 倍**） |
   | 拥塞 Wi-Fi / 高峰 TURN | 2.0% | **13.19%** | **24.64%** | **50.69%** | **67.74%** | **1.39%**（下降 **36 倍**） |

   - **核心机理**：SCTP 内部每个 MTU 级 DATA chunk 拥有独立 TSN；开启 `maxRetransmits = 1` 后，只重传丢失的那 1 个 UDP 数据报，而非整条 8 KB 消息，且 1 RTT 后的重传自带时间分集，能将 IDR 丢失率压低 1–2 个数量级。

2. **`maxPacketLifeTime`（`maxRetransmitTimeMs`）vs `maxRetransmits` 互斥约束、RTO 陷阱与关键的 P0/P1 乱序依赖闭环**：
   - 依据 RFC 3758 / RFC 8831 与 W3C `RTCDataChannelInit` / Android `org.webrtc.DataChannel.Init`，**`maxRetransmitTimeMs`（对应 W3C `maxPacketLifeTime`）与 `maxRetransmits` 严格互斥**，不可同时配置。
   - **Fast Retransmit vs 尾包丢失 RTO（`rto_min`）差异**：视频流在连续发包期间，帧内非尾包丢失会迅速因后续包的 SACK 缺失报告触发 **Fast Retransmit（~1 RTT：LAN 10–30 ms，国内 TURN 40–80 ms）**；但若丢失的是**帧尾包**且恰逢 33 ms 帧间隔，在下一帧触发 SACK 前可能回退到 **T3-rtx RTO 定时器**（RFC 4960 默认 `rto_min = 1,000 ms`，libwebrtc `dcSCTP` 虽通过内部配置压低至数十至数百毫秒量级，但未暴露标准 API 修改）。若配置固定 `maxRetransmitTimeMs = 50–80 ms`，在公网/TURN（RTT 60–120 ms）或遇尾包 RTO 时，存活时间短于 1 RTT 就会被 `FORWARD-TSN` 直接放弃，重传形同虚设；因此 PR-SCTP 次数上限优先选择 **`maxRetransmits = 1`（`maxRetransmitTimeMs = -1`）**。
   - **⚠️ 关键陷阱：为什么 P0 严禁在无重排缓冲的前提下直接启用 `ordered = false, maxRetransmits = 1`？**
     - 在 60 fps（帧间隔 `16.7 ms`）或 30 fps（帧间隔 `33.3 ms`）下，只要链路 **`RTT > 16.7–33.3 ms`**（覆盖几乎全部 STUN/TURN 链路及多数 60 fps 热点链路），若通道为 `ordered = false` 且接收端 `FrameReassembler` 尚无重排暂存窗口（若把重排窗口推迟到 P1）：当帧 `N` 丢失 1 个 UDP 包时，晚 `16.7/33.3 ms` 发送且无丢包的帧 `N+1` 会**先于帧 `N` 的 1-RTT 重传包完成拼帧**；`FrameReassembler` 立刻以 `gap = true` 向上游交付 `N+1` 并推进 `lastDeliveredId = N+1`，直接触发 `SlotVideoDecoder` 清空 `hasKeyFrame` 引发 1.2–2.0 s IDR 冻结；5–50 ms 后帧 `N` 的重传包抵达时已落后于 `lastDeliveredId` 被白白丢弃！结果是白付了重传带宽与延迟，P0 却依然每次丢包就冻结。
   - **稳健的 P0 → P1 分阶段配置方案**：
     - **P0 推荐方案（方案 A，零额外 JS 状态机）**：在拆分后的每槽位独立视频通道（`video_0` / `video_1` / `video_2`，已彻底消除跨槽位队头阻塞）上，P0 直接配置 **`ordered = true, maxRetransmits = 1`**（`maxRetransmitTimeMs = -1`）。因为 H.264（`KEY_MAX_B_FRAMES = 0`）在单槽位内本来就严格依赖前序参考帧，启用 `ordered = true` 可免费复用 `dcSCTP` 原生 C++ 每流重排缓冲——帧 `N` 触发 1 次重传期间，`dcSCTP` 自动暂存帧 `N+1` 并在重传成功后按 `N → N+1` 顺序交付（`gap = false`）；若该次重传仍失败，`PR-SCTP` 立即发送 `FORWARD-TSN` 放行 `N+1`（最坏卡顿有界，绝无 TCP 无限队头阻塞）。
     - **P0 备选方案（方案 B）**：若坚持在 P0 就保持 `ordered = false, maxRetransmits = 1`，则**必须**把一个轻量的 JS 帧级重排暂存窗口（收到 `N+1` 时最多等待 `clamp(rttMs + 15, 25, 80) ms` 以等候缺失的 `N`，遇到新 IDR 则立即快冲刷；注：该 `80 ms` 上限可覆盖 LAN 与国内 STUN 链路 `RTT ≤ ~65 ms`，但在高 RTT 的跨境 TURN `RTT 120–360 ms` 下可能在 1-RTT 重传抵达前即超时，这也进一步印证了在每槽位独立通道上采用**方案 A `ordered = true, maxRetransmits = 1`** 可原生自适应 LAN 与 TURN 全链路 RTT、为更优首选）**前移合并进 P0-1/P0-2**，不可留待 P1。
     - **P1 演进**：待 P1-1 上线 Web 端预解码 `EncodedVideoChunk` 重排/抖动队列（自带 IDR 快冲刷）后，每槽位通道可按需切换回 `ordered = false, maxRetransmits = 1`，让新到达的 IDR 直接超车已丢失且尚未完成 `FORWARD-TSN` 的过期 P 帧，进一步压缩极端双丢包下的恢复耗时。

3. **P0-2 必须保持 `MAX_FRAG_BYTES = 8_192`（或 `4_096`），严禁无 FEC 过早缩片至 `~1,150 B`**：
   - **为什么 P0-2 不应缩片至 `~1,150 B`**：如上文核心机理所述，dcSCTP 底层已经自动将 8 KB 消息拆分为独立 TSN 的 MTU 级 DATA chunk，开启 `maxRetransmits = 1` 后**本就只重传丢失的那 1 个 UDP 数据报**。在尚未引入应用层 XOR/RS FEC 的 P0 阶段，把 `0xFB` 分片从 `8_192 B` 缩到 `~1,150 B` 对帧失败率 $1 - (1 - p^2)^N$ **零收益**，反而带来三大确定性回归：① 将 Android JNI `dc.send()` 跨界调用、`PacketProtocol.fragmentFrame` `ByteArray` 分配、Chromium IPC 投递以及单线程车机浏览器 JS `videoChannel.onmessage` 回调频次放大 **~7 倍**（4–6 Mbps 下达 **~450–700 次回调/秒**，显著加重骁龙 8155 车机主线程与 GC 抖动）；② 增加约 1% 的 `0xFB` 包头冗余开销；③ 主动触发 `uint8 fragTotal = 255` 溢出风险。
   - **何时才做 MTU 级（`~1,150 B`）分片（明确绑定至 P1+/P2 可选应用层 FEC）**：仅当未来引入应用层 XOR/RS FEC 需要按单 UDP 包粒度恢复缺失分片时，才同步下调 `MAX_FRAG_BYTES` 至 `~1,120–1,150 B`，并且必须同步处理代码硬边界：`shared/src/framing.ts:18, 188-190` 与 `PacketProtocol.kt:85` 中 `fragTotal` 为 **`uint8`（上限 255）**，按 `1,150 B` 分片单帧上限仅 `255 × 1,150 ≈ 293 KB`，须搭配 CBR + 动态分片底线 `max(1150, ceil(inner.length / 250))` 或升级 `0xFB` 为 `uint16 fragTotal`，避免抛 `Frame too large to fragment`。

4. **彻底消除跨槽位干扰：3 条独立视频 DataChannel vs 帧头加 `slotId`**：
   - 推荐直接拆分为 3 条独立 DataChannel（`video_0` / `video_1` / `video_2`，复用同一 SCTP Association，协议开销极低），每条独享独立 `AtomicInteger` 序号、独立 `FrameReassembler`、独立 `dcSCTP` 流内重排队列（使 P0 `ordered = true, maxRetransmits = 1` 零跨槽位队头阻塞）与独立 `dc.bufferedAmount()` 背压隔离，从根源避免副屏大 IDR 挤爆主屏 128 KB 丢帧上限。若希望零 SDP/通道拓扑改动，也可退而求其次在 `0xFB` 头部扩展 `slotId` 并在 Web 端按槽位路由至 3 个独立 `FrameReassembler`（注意：单通道下不可直接启 `ordered = true`，必须采用上文方案 B 的 JS 重排暂存窗口）。

---

#### 架构 C：将视频从 DataChannel 迁移至原生 WebRTC `MediaStreamTrack`（RTP/SRTP）

1. **原生 RTP/SRTP 的理论上限优势**：
   - **拥塞控制与发包平滑**：内置 Google Congestion Control（**GCC**）+ Transport-Wide CC（**TWCC**）毫秒级带宽估计 + 发送端 Pacer（避免大 IDR 突发冲爆路由器/热点队列）。
   - **丢包恢复**：逐包 **RTCP NACK（RFC 4585）+ RTP RTX（RFC 4588）**（单 MTU 级精准 1-RTT 重传，无 SCTP 封装限制）+ 自适应 **FlexFEC / ULPFEC**。
   - **接收端缓冲与零拷贝渲染**：Chromium C++ 原生自适应 `JitterBuffer` + W3C 标准 **`RTCRtpReceiver.jitterBufferTarget`**（Chrome/Edge 124+ 支持 `0..4000 ms`，JS 可一键实现触控 15 ms / 观影 60 ms 双模式，取代实验性 `playoutDelayHint`）+ `<video>` 零拷贝硬解直通合成器（彻底规避 WebCodecs `VideoFrame` 表面池管理）+ `requestVideoFrameCallback()` + RTCP SR 原生音画同步。

2. **针对 `android-screen-cast` 的三大现实障碍（为何排在 P2 而非 P0/P1）**：
   - **最大障碍——UID-2000 `CastDaemon` 跨进程预编码 H.264 透传难题**：本项目截屏与 `MediaCodec` 硬编运行在特权进程 `CastDaemon`（经 `127.0.0.1:27183` 输出已编码 Annex-B H.264 字节流），而 `PeerConnection` 运行在普通 App 进程 `CastForegroundService`。`libwebrtc` 标准 `VideoTrack` 期望接收未压缩原始 `VideoFrame`/EGL Surface 再自行编码；若保持 `CastDaemon` 编码，必须在 `stream-webrtc-android` 中实现**自定义 `VideoEncoderFactory` + `VideoEncoder` 透传桥**，手工把 Annex-B H.264 包装为 `org.webrtc.EncodedImage`（换算 90 kHz RTP 时间戳、保证 IDR 前置 SPS/PPS、把 `setRateAllocation()` 与 `EncodeInfo.frameTypes` 反向路由给 `CastDaemon`），并处理 `VideoStreamEncoder` 帧驱动拉取模型与版本升级耦合，工程维护成本极高。
   - **3 槽位多虚拟屏管理**：需预分配 3 个 `RtpTransceiver` 避免每次开关应用触发 SDP Renegotiation 抖动。
   - **车机浏览器 Chromium 碎片化风险**：`RTCRtpReceiver.jitterBufferTarget` 要求 **Chromium ≥ 124**，而大量在途车机浏览器（如 NioBrowser 或车机定制 WebView）仍停留在 Chromium 90–118；此外 3 路 `<video>` 并发硬解上限、自动播放策略及 H.264 SDP Profile 协商（`42e01f` vs `640029`）存在显著机型差异。
   - **附注（WebTransport / QUIC）**：Chrome 97+ 已支持 `WebTransport` 不可靠数据报与独立流，可避开 SCTP 限制；但其基于 HTTP/3 C/S 模型与受信任 TLS 证书，**无法替代 WebRTC ICE 实现公网 P2P 打洞**，仅在纯中继或手机内建本地服务场景有参考价值，不适合作为本项目统一公网+LAN 主架构替代。

---

#### 架构 D：编码端与发送端协同优化（Android 侧治本）

1. **码率控制与编码器实时参数（`VirtualDisplaySession.kt:255-279`）**：
   - 启动前通过 `MediaCodecInfo.EncoderCapabilities.isBitrateModeSupported()` 动态探测，优先启用 **`BITRATE_MODE_CBR`**（API 21+ 广泛支持），彻底抑制每 2 秒 IDR 冲穿 128 KB 通道阈值的 VBR 码率尖峰；API 31+ 弱网保清晰度场景可按需评估 `BITRATE_MODE_CBR_FD`（但 `CBR_FD` 会在码率吃紧时主动掉帧，日常高流畅度投屏首选标准 `CBR`）。
   - 同步补充 `KEY_PRIORITY = 0`（最高实时优先级）、`KEY_OPERATING_RATE`（按目标 FPS 或高刷余量提示时钟频率）、API 26–29 `KEY_LATENCY = 1`、显式 H.264 Profile/Level（匹配 Web 解码配置），并在 Android `drainLoop` 缓存 `BUFFER_FLAG_CODEC_CONFIG`（SPS/PPS）兜底 API 26–28。
2. **修复 `maxFps` 30 fps 锁死 Bug + 60 Hz 帧率选型修正**：
   - `KEY_MAX_FPS_TO_ENCODER`（API 29+）仅在 `configure()` 阶段生效。可直接复用 `VirtualDisplaySession.kt:132-214` 已验证的 **`vd.setSurface(...)` 原地热替换编码器机制**（加 ≥10 s 防抖），但必须修正当前 `:144-205` 的时序缺陷：先 **`vd.setSurface(null)`** 解绑并停止/释放 `oldDrainFlag`、`oldCodec` 与 `oldSurface`，再创建 `newCodec`/`newSurface` 并重新绑定 `vd.setSurface(newSurface)`（同时保留 `virtualDisplay == null` 时的旧版 `mirrorToken` 降级分支，`VirtualDisplaySession.kt:79-87, 135`），从而彻底消除 3 槽位 `resize()` 期间短暂并发 4 路硬件编码器与双 drain 线程竞争的风险，在不重启 App、不黑屏的前提下动态切换 24 / 30 / 60 fps；
   - 将当前预设中的 **45 fps** 统一修正为 **30 / 60 fps**，根除 60 Hz 车机屏 1:2:1:2 拍频 Judder。
3. **帧内刷新 `KEY_INTRA_REFRESH_PERIOD` + 自适应 IDR 节流 + 按槽位作用域隔离**：
   - 探测 `CodecCapabilities.FEATURE_IntraRefresh`（API 24+）：支持时设置 `KEY_INTRA_REFRESH_PERIOD = maxFps` 并将 `KEY_I_FRAME_INTERVAL` 拉长至 5–10 s，将关键帧码率平摊到每一帧；
   - 将 Web 端 `videoDecoder.ts:306` 写死的 `1,200 ms` IDR 请求节流改为 **`clamp(Math.round(rttMs * 3), 300, 900)` ms**；
   - `WebRtcManager.requestKeyFrame(displayName)`（`webrtc.ts:177-185`）显式传入发生缺口的 `displayName`，根除单屏缺帧触发 3 路同步 IDR 风暴。
4. **消除 11–13 次全帧拷贝与 4 次冗余校验 + 闭环修复全链路静默丢帧**：
   - 本地 `127.0.0.1` 回环 TCP 与 WebRTC DTLS-SCTP 底层均已有可靠/密码学完整性保障，引入 `ver = 2` 视频快速帧（保留魔数+长度定界，跳过 4 次全帧逐字节求和校验），配合 `CastForegroundService` 环形字节缓冲区与直接 `ByteBuffer` 切片，将 Android 拷贝从 10 次压缩至 2–3 次（全链路从 11 次[单片]/12–13 次[多分片]降至 3–5 次）；
   - **闭环修复两处静默丢帧花屏源头**：① `WebRtcCastManager.kt:338-346` 丢弃非 IDR 帧时必须照常递增 `frameSeq`；② 仅给 `CastDaemon.kt:109-122` `outboundQueue` 加锁仍无法消除参考帧花屏（上游被淘汰的 P 帧永远不会到达 `WebRtcCastManager`，下游序号依然连续），因此必须二选一彻底闭环——**(a)（首选方案，更简洁无状态）**在 `CastDaemon` 入队 `outboundQueue` *之前*即按槽位分配 `frameSeq` 并随回环协议透传，使上游任何淘汰都能在 `WebRtcCastManager` 保留真实序号缺口；或 **(b)（备选方案）**`CastDaemon` 加锁从 `outboundQueue` 头部淘汰某槽位 `S` 最老的非关键 P 帧（`P1`）时，**必须同步清空 `outboundQueue` 中已排队的所有该槽位非关键 P 帧（`P2..Pn`）**（且若触发本次淘汰的新入队帧本身即为槽位 `S` 的 P 帧则直接跳过不入队），再置 `slotAwaitingIdr[S] = true` 丢弃后续 P 帧直至新 IDR 到达，并立即触发 `session.requestKeyFrame()`；
   - 缓存 `CastDaemon.handleTouchEvent` 的 `displayId -> logicalSize`（`CastDaemon.kt:301` → `HiddenApi.kt:51-54, 59-74`），消除 62.5 Hz 同步 Binder IPC。
5. **落地 `AV_BACKPRESSURE_STATS` + 500–1,000 ms AIMD ABR + 修复 4 项 ABR/诊断 Bug**：
   - 实现 `shared/src/protocol.ts:213-220` 已声明的 `AV_BACKPRESSURE_STATS`（每 500 ms 回传 Android `videoBufferedBytes`、发送端弃帧数、编码实际 FPS）；
   - 将 ABR 周期从 `3,000 ms` 缩短至 `500–1,000 ms`，综合 **RTT 梯度 + 重组 gap 率 + Android 丢帧 + 解码队列积压** 执行 AIMD（拥塞乘性降 0.75×，平稳加性升 +200 kbps）；
   - 修复 `videoDecoder.ts:96, 104-106` 非 `host` 路径（`relay`/`srflx`/`prflx`/`unknown`）在 `80 < rttMs <= 140` 时错升 45 fps 的 Bug；修复 `webrtc.ts:988-999` 在 `sendControl()` 返回 `false` 时仍覆写 `lastBitrateSentBps`/`lastFpsSent` 导致后续 `BITRATE_CONTROL` 被抑制的 Bug；将多槽位总码率封顶至 `baseBps`（按聚焦/视频主屏 60–70%、静态副屏低帧率 10–15 fps 分配）；在 `#diag-modal` 中补齐真实接收 FPS、gap/冻结次数与 `audioChannel` 丢包统计。

---

#### 架构 A / B / C / D 横向对比矩阵

| 对比维度 | 架构 A（接收端预解码缓冲 + 时钟漂移追踪 + 1-Slot rAF + AudioWorklet） | 架构 B（分槽位 PR-SCTP `ordered=true, maxRetransmits=1` + 保持 8 KB/4 KB 分片） | 架构 C（迁移至原生 WebRTC RTP `MediaStreamTrack`） | 架构 D（编码端 CBR / 动态 FPS / 零拷贝 / AIMD ABR） |
| --- | --- | --- | --- | --- |
| **稳态延迟影响** | 触控 `+0–16 ms`；流畅 `+30–80 ms` | 无丢包 `+0 ms`；丢包时 `+1 RTT`（10–80 ms） | 约 `+15–60 ms`（由 `jitterBufferTarget` 可控） | **`-5 ~ -15 ms`**（减拷贝、提帧率、消缓冲堆积） |
| **流畅度收益** | 消除非 VSync 微抖动、撕裂、长途时钟漂移、音频叠音与音画失步 | **P0 即刻消除 80%+ 的 1.2–2.0 s 冻结**及跨槽位连坐（避免 `ordered=false` 乱序伪 gap 陷阱） | 理论天花板（GCC+TWCC+NACK/RTX+FlexFEC+零拷贝） | 消除 VBR 突发丢帧、解锁 60 fps、根除持续拥塞与花屏 |
| **3 槽位与车机浏览器兼容性** | **极高**（纯 JS/WebCodecs，兼容所有支持 WebCodecs 的车机 Chromium） | **极高**（标准 DataChannel API，全版本浏览器兼容） | **中低**（`jitterBufferTarget` 需 Chromium ≥ 124；3 路 `<video>` 硬解碎片化） | **极高**（通过 `EncoderCapabilities` 动态探测并安全降级） |
| **工程复杂度** | 中（1.5–2 周，需严守 `VideoFrame.close()` 红线） | **低**（2–3 人日，改动面集中，零额外 JS 状态机） | **极高**（4–6 周，需跨 UID-2000 透传 `EncodedImage` 与 3 路 Transceiver） | 低–中（1–2 周，可拆分为 P0/P1 渐进交付） |
| **主要风险** | 解码后误缓存 `VideoFrame` 触发 GPU 池死锁；音频平滑追帧与漂移参数调优 | 仅在未来叠加应用层 FEC 才需评估 `~1,150 B` 分片（届时须防 `uint8 fragTotal=255` 293 KB 上限与 ~7× 回调开销） | `stream-webrtc-android` 内部耦合高；旧车机不支持新 API 导致收益打折 | 个别 OEM SoC 对 `CBR`/`IntraRefresh` 遵循度不一，需做白名单/探测兜底 |
| **推荐定位** | **P1 核心支柱** | **P0 立即落地**（P1 可按需切 `ordered=false`） | **P2 单槽位原型验证** | **P0 + P1 同步治本** |

---

### 3.3 业界标杆方案对比与可迁移经验

| 标杆方案 | 传输与抗丢包机制 | 缓冲与帧节拍策略 | 码控与音画同步 | 对 `android-screen-cast` 的可迁移经验 |
| --- | --- | --- | --- | --- |
| **scrcpy** | ADB/TCP 可靠传输（无应用层 NACK/FEC） | 显式暴露 `--video-buffer=ms`、`--audio-buffer=50`、`--audio-output-buffer=10` | `KEY_MAX_FPS_TO_ENCODER` 限制高刷源，依赖本地低延迟链路 | **高**：高刷机 `KEY_MAX_FPS_TO_ENCODER` 控制与显式可调缓冲档位设计可直接借鉴 |
| **Moonlight / Sunshine** | UDP + Reed-Solomon FEC + 发送端 Token/Leaky-Bucket 发包平滑（Pacing） | 有界 Drop-Oldest 预解码队列 + 客户端 VSync 三档节拍（最低延迟 / 平衡 / 最流畅） | 区分“偶发抖动迟到”与“持续拥塞”，仅对持续拥塞降码率 | **极高**：预解码有界队列、VSync 节拍档位切换与区分抖动/拥塞的 ABR 逻辑完全可迁入架构 A + D |
| **Parsec** | 自研 UDP（BUD）+ 激进 NACK/FEC | 紧耦合硬件解码 + VSync 节拍 + 快速丢帧恢复 | 毫秒级 RTT/抖动反馈动态调节 QP 与码率 | **中**：毫秒级背压反馈（`AV_BACKPRESSURE_STATS`）与激进 1-RTT 恢复思路可复用；自研 UDP 无法直接跑在浏览器 |
| **Chromium WebRTC (RTP)** | SRTP/UDP + GCC/TWCC + NACK/RTX + FlexFEC | C++ 自适应 `JitterBuffer` + `RTCRtpReceiver.jitterBufferTarget` | RTCP SR 原生 A/V Sync；`<video>` 零拷贝渲染 | **中高（P2）**：能力最完备，但受制于本项目 UID-2000 跨进程编码与旧版车机 Chromium 碎片化，宜先做原型评估 |

---

## 4. 可执行建议 / 落地路线图（P0 / P1 / P2）

### 4.1 P0：零/极低延迟代价的缺陷修复与高 ROI 止血（预计 3–5 人日）

| 序号 | 改造项 | 目标文件与关键符号 | 延迟影响 | 流畅度收益 | 风险与缓解 |
| --- | --- | --- | --- | --- | --- |
| P0-1 | **每槽位独立视频通道（`video_0/1/2`）/序号与重组器 + 修复 16-bit 滑窗倒退 Bug** | `WebRtcCastManager.kt:69, 278-282, 346`；`shared/src/framing.ts:231-336`；`web/src/core/webrtc.ts:96, 788-805` | `+0 ms` | 彻底根除跨槽位连坐冻结、单片超车 3 重伪 gap 与跨槽背压互相挤占，为 `P0-2` 流内有序重传消除跨槽 HOL | 拆为 `video_0/1/2` 三通道需 Web/Android 双端兼容回退旧 `videoChannel`；若回退单通道则须配合 `P0-2` 备选方案 B |
| P0-2 | **分槽位 PR-SCTP `ordered=true, maxRetransmits=1`（保持 `MAX_FRAG_BYTES=8_192/4_096`）** | `WebRtcCastManager.kt:56, 278-289, 347`；`PacketProtocol.kt:47, 63-110` | 无丢包 `+0 ms`；丢包 `+1 RTT` | 1% UDP 丢包下 40 KB IDR 失败率下降 **85 倍**；利用 `dcSCTP` 原生流内重排彻底避免 `ordered=false` 下 `RTT > 16.7–33.3 ms` 时 `N+1` 超车仍触发 `gap=true` 冻结的依赖陷阱，P0 即刻消除 80%+ 冻结 | **严禁在无应用层 FEC 的 P0 过早缩片至 `~1,150 B`**（零可靠性收益却放大 ~7× JNI/JS 回调与 293 KB 溢出风险，`~1,150 B` + `uint16 fragTotal`/动态底线留待 P1+/P2 应用层 FEC）；若坚持 P0 用 `ordered=false, maxRetransmits=1`（备选方案 B），则必须同步前移 JS 帧级重排暂存窗口 `clamp(rttMs + 15, 25, 80) ms`（含 IDR 快冲刷；其 `80 ms` 上限仅覆盖 LAN 与国内 STUN `RTT ≤ ~65 ms`，高 RTT TURN `RTT 120–360 ms` 下可能在 1-RTT 重传抵达前超时，进一步说明每槽位方案 A `ordered=true, maxRetransmits=1` 在 LAN 与 TURN 均更优）至 P0 |
| P0-3 | **闭环修复 4 项关键花屏/冻结/叠音 Bug（含 `CastDaemon` 上游弃帧缺口）** | ① `WebRtcCastManager.kt:338-346`（弃非 IDR 仍递增 `frameSeq`）；<br>② `CastDaemon.kt:109-122`（加锁同步 `outboundQueue` 淘汰，且**二选一闭环上游静默丢 P 帧**：*(a) 首选方案*——在入队 `outboundQueue` 前按槽位分配 `frameSeq` 并随回环协议透传使下游保留序号缺口；或 *(b) 备选方案*——淘汰槽位 `S` 最老非关键 P 帧 `P1` 时，**同步清除 `outboundQueue` 内已排队的同槽位非关键 P 帧 `P2..Pn`**，若触发入队的新帧本身为槽位 `S` 的 P 帧亦跳过不入队，再置 `slotAwaitingIdr[S]=true` 丢弃后续 P 帧直至新 IDR 并立即调用 `session.requestKeyFrame()`）；<br>③ `videoDecoder.ts:197-200`（积压丢 P 帧置 `hasKeyFrame=false`）+ `:306`（IDR 节流改 `clamp(3*rttMs, 300, 900)`）+ `webrtc.ts:177-185`（`requestKeyFrame` 带 `displayName`）；<br>④ `audioPlayer.ts:184-193`（溢出回弹停止旧 `AudioBufferSourceNode`） | **`-300 ~ -900 ms`**（丢包恢复显著提速） | 彻底根除上下游两处参考帧花屏、3 槽同步 IDR 风暴与 180 ms 音频叠音 | 纯缺陷修复，回归风险极低，可直接补单元测试覆盖 |
| P0-4 | **编码器开启 CBR + 修复 `maxFps` 30 fps 锁死 + 修正 45 fps 拍频与 `resize()` 4 编并发** | `VirtualDisplaySession.kt:29, 79-87, 132-214, 255-279`；`CastDaemon.kt:48, 232-244`；`videoDecoder.ts:78-111` | **`-8 ~ -16.7 ms`**（主屏 30→60 fps 帧间隔减半） | 消除 VBR IDR 突发丢帧；解锁主屏 60 fps；消除 45 fps/60 Hz 拍频；修复非 `host` 路径（`relay`/`srflx`/`prflx`/`unknown`）在 `80<rttMs<=140` 错升 45 fps Bug 与多槽位总码率封顶 | 用 `EncoderCapabilities.isBitrateModeSupported()` 探测 `CBR` 失败降级默认；`resize()` 须先 `vd.setSurface(null)` 解绑并停止/释放 `oldDrainFlag`/`oldCodec`/`oldSurface` 再建 `newCodec`（保留 `virtualDisplay == null` 的 `mirrorToken` 旧版回退），加 ≥10 s 防抖避免 3 槽位短暂并发 4 路硬编 |
| P0-5 | **落地 `AV_BACKPRESSURE_STATS`、修复 ABR 缓存覆写 Bug 与补齐真实诊断遥测** | `shared/src/protocol.ts:213-220`；`WebRtcCastManager.kt`；`webrtc.ts:167-175, 988-999, 1007-1026`；`web/src/main.ts:755-786` | `+0 ms` | 为 P1 调参提供真实数据闭环（每槽位实际 FPS、重组 gap/冻结时长、Android `bufferedAmount`/弃帧、`audioChannel` 丢包）；修复 `webrtc.ts:988-999` 在 `sendControl()` 返回 `false` 时仍覆写 `lastBitrateSentBps`/`lastFpsSent` 抑制后续 `BITRATE_CONTROL` 的缺陷 | 控制通道每 500 ms 仅增加 ~120 B JSON，可忽略；仅在 `sendControl() === true` 时更新缓存 |

### 4.2 P1：有界延迟平滑架构 + 双模式自适应 + 音画时钟统一（预计 2–3 周）

| 序号 | 改造项 | 目标文件与关键符号 | 延迟影响 | 流畅度收益 | 风险与缓解 |
| --- | --- | --- | --- | --- | --- |
| P1-1 | **Pre-Decode `EncodedVideoChunk` 重排/抖动队列 + 慢速时钟漂移追踪 + 1-Slot `rAF` VSync 绘制** | `web/src/core/videoDecoder.ts:124-311`；`WebRtcCastManager.kt:278-289`（可选切换） | 触控 `+0–16 ms`；流畅 `+30–80 ms` | **P99 冻结压至 40–80 ms**，彻底消除突发到达微抖动；通过滑动窗口 `minTransitMs` 或 ~0.01–0.05%/s 低通 PLL 追踪 `baseOffsetMs` 吸收 20–100 ppm（72–360 ms/h）多小时行车晶振漂移；队列自带 IDR 快冲刷后，每槽位通道可按需切回 `ordered=false, maxRetransmits=1` 让新 IDR 超车过期丢失 P 帧 | **铁律**：绝不在解码后缓存 `VideoFrame`；覆盖旧槽必调 `oldFrame.close()`，压测 3 槽位连续运行 30 分钟以上无 GPU 池泄漏与长途漂移 |
| P1-2 | **触控低延迟 ↔ 观影流畅双模式自适应** | `web/src/core/inputController.ts:66-74, 277-357, 460, 507`（顺带合并双次 `getBoundingClientRect`）；`web/src/core/mediaKey.ts:19-37`；`videoDecoder.ts` | 增幅：触控 `+0–16 ms` / 流畅 `+30–80 ms` / 纯观影 `+120–180 ms`；对应 LAN 典型总视频延迟（含 P0/P1 减负）：`45–85 ms` / `75–135 ms` / `165–235 ms`（与表 1.2 一致） | 兼顾驾驶触控安全与观影/导航丝滑度 | 模式切换采用 200–300 ms 渐进追帧/降速，避免画面瞬间跳帧 |
| P1-3 | **`desynchronized` 评估开关 + `OffscreenCanvas` Worker** | `web/src/core/videoDecoder.ts:140`；`web/src/core/displaySlot.ts` | `+0 ~ +16 ms`（关闭 `desynchronized` 时换取 VSync 抗撕裂） | 消除车机 Direct Scanout 撕裂与主线程 DOM 卡顿对 rAF 的干扰 | 保留降级到主线程 `<canvas>` 路径，兼容无 `OffscreenCanvas` 的旧版车机浏览器 |
| P1-4 | **统一音视频 `CLOCK_MONOTONIC` 时钟锚点 + `AudioWorklet` 环形缓冲联动** | `AudioCaptureSession.kt:192`（优先 `AudioRecord.getTimestamp(outTimestamp, AudioTimestamp.TIMEBASE_MONOTONIC)` API 24+，与 `SurfaceFlinger` 视频 PTS 同属不含休眠时长的 `CLOCK_MONOTONIC`，对应 `System.nanoTime()`）；`VirtualDisplaySession.kt:339`；`web/src/core/audioPlayer.ts:5-233` | 音频动态对齐视频（保持滞后 0–20 ms） | 消除主线程 50 次/秒 GC、乱序爆音与音频采样时钟抖动，并在纯观影高缓冲模式下严守 ITU-R BT.1359 `+45 ms` 红线 | `AudioWorklet` 需 HTTPS（本项目已满足），不支持时回退修复后的 `AudioBufferSourceNode`；OEM `REMOTE_SUBMIX` 路由上 `getTimestamp()` 不可用时，采样计数降级锚点**必须使用 `System.nanoTime() / 1000L`（`CLOCK_MONOTONIC`）**——**严禁**使用 `SystemClock.elapsedRealtimeNanos()`（`CLOCK_BOOTTIME` 含深度休眠时长，设备休眠后会与 `CLOCK_MONOTONIC` 偏离数小时导致音画同步彻底失效）；平滑重采样限幅 ±1% 避免变调 |
| P1-5 | **500–1,000 ms AIMD ABR + 零拷贝/去校验 + `KEY_INTRA_REFRESH_PERIOD` + 触控尺寸缓存** | `web/src/core/webrtc.ts:887-999`；`PacketProtocol.kt`；`CastForegroundService.kt:536-561`；`CastDaemon.kt:101-124, 301`；`VirtualDisplaySession.kt:255-279` | **`-5 ~ -12 ms`**（CPU/GC 显著下降） | 手机与车机 CPU 占用下降；弱网 1 s 内完成码率收敛；Android 拷贝从 10 次降至 2–3 次（全链路从 11–13 次降至 3–5 次）、校验从 4 次降至 0 次 | 保留 `ver=1` 兼容旧版客户端；`FEATURE_IntraRefresh` 动态探测回退 |

### 4.3 P2：原生 WebRTC RTP `MediaStreamTrack` 单槽位原型与全量决策门禁（预计 4–6 周）

- **原型范围**：仅针对 `display_0` 在实验开关后验证自定义 Android `VideoEncoderFactory` + `VideoEncoder`（Annex-B H.264 → `EncodedImage` 透传），Web 端用 `<video>` + `requestVideoFrameCallback()` + `RTCRtpReceiver.jitterBufferTarget`（不可用时回退旧 `playoutDelayHint`）。
- **全量迁移决策门禁（Go/No-Go Gate）**：只有在目标主力车机浏览器（如 NioBrowser / 骁龙 8155 & 8295 车机 Chromium）实测同时满足以下 3 项条件时才启动全量迁移，否则长期停留在 P1（DataChannel + WebCodecs）架构：
  1. 目标车机浏览器支持 `jitterBufferTarget` 或低延迟 RTP 渲染且无不可控的强制 200 ms+ 硬件播放缓冲；
  2. 3 路并发 `<video>` 硬解无黑屏、无解码器实例耗尽；
  3. 在 1%–3% 丢包 + 抖动弱网下，相对 P1 的 P99 冻结时长或画质 PSNR/码率效率提升 `≥ 30%`，足以覆盖跨进程 H.264 透传层的长期维护成本。

### 4.4 可执行的实机 A/B 验证方案与验收指标

在每阶段（基线 vs P0 vs P1 vs P2 原型）于两类网络环境——**① 手机热点直连 LAN**、**② 弱网模拟（如路由器/PC `tc netem delay 30ms 15ms loss 1%` 与 `loss 2%`）**——对比采集以下 4 项硬指标：

| 验收指标 | 测量方法 | 当前基线预期 | P0 验收门槛 | P1 验收门槛 |
| --- | --- | --- | --- | --- |
| **1. 触控到像素闭环延迟** | 240 fps 手机慢动作拍摄手指点按/滑动车机屏至画面首像素响应帧差（`Δframes × 4.17 ms`） | LAN 典型 ~65–95 ms（全阶段区间 ~38–142 ms） | LAN 典型 ≤ 90–100 ms | 触控模式 LAN 典型 **≤ 75–100 ms**（与基线基本持平或更优） |
| **2. 帧间隔分布与尾部冻结** | P0 遥测记录连续 5 分钟单槽/3 槽渲染帧间隔 P50/P95/P99 及 `>150 ms` 冻结次数/分钟 | 1% 丢包下频繁触发 1,200–2,000 ms 冻结 | `>150 ms` 冻结次数下降 **≥ 80%**；跨槽连坐冻结 = **0** | 流畅模式 P99 冻结 **≤ 80 ms**；60 Hz 屏帧间隔标准差下降 **≥ 60%** |
| **3. WebCodecs 解码稳定与 GPU 表面池** | 3 槽位并发连续播放 30 分钟，监控 `decodeQueueSize`、Web 内存、`chrome://media-internals` / GPU 表面占用 | 偶发积压花屏或 `resize()` 4 编并发异常 | 积压花屏 = **0** | `decodeQueueSize` 常态 `≤ 2`，**零 Silent Decoder Stall** |
| **4. 音画同步偏移（Lip-Sync）** | 播放标准 1 Hz 闪光+咔嗒声（AV Sync Test）视频，高速摄像/录音轨对齐测量 `T_video - T_audio`（正值=音早、负值=音晚，与 ITU-R BT.1359 同号） | LAN 音频滞后约 −35 ~ −65 ms（中位约 −48 ms），偶发溢出叠音 | 溢出叠音 = **0** | 触控/流畅/观影三模式全程落于 **[-60 ms, +20 ms]**（严格远离 `+45 ms` 音频过早红线） |

---

## 5. 参考依据与局限说明

### 5.1 本项目代码参考索引（已逐行核验）

- **Android 采集与编码**：
  - `android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt:21-37, 68-87, 132-279, 327-352`（`VirtualDisplaySession`、`maxFps` 不可变、`mirrorToken` 旧版回退、`resize()`、`updateBitrate()`、`createAndStartEncoder()`、`drainLoop()`）
  - `android/app/src/main/java/com/niocast/daemon/CastDaemon.kt:35-49, 58-68, 82-124, 232-244, 265-343`（`DAEMON_PORT`、`MAX_OUTBOUND_QUEUE`、`enqueueFrame`、`BITRATE_CONTROL`、`openDisplaySlot`、`handleTouchEvent`）
  - `android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt:24-27, 48-56, 109-230`（`REMOTE_SUBMIX`、Opus 编码、0 起算合成 `ptsUs`）
  - `android/app/src/main/java/com/niocast/daemon/HiddenApi.kt:51-54, 59-74, 456-485, 778`（`getDisplayLogicalSize` 委托 `getDisplayLogicalMetrics`、`injectMotionEvent`、`injectInputEvent`）
  - `android/app/src/main/java/com/niocast/service/CastForegroundService.kt:252-295, 536-569`（`acquireKeepAliveLocks`、`readDaemonLoop`）
  - `android/app/src/main/java/com/niocast/privilege/PrivilegeManager.kt:215-224`（`connectDaemonSocket`）
  - `android/app/build.gradle.kts:62, 144`（`minSdk = 26`、`io.getstream:stream-webrtc-android:1.3.8`）
- **协议、分片与 WebRTC 传输**：
  - `android/app/src/main/java/com/niocast/protocol/PacketProtocol.kt:30, 39-153`（`0xAA 0x55` / `0xFB`、`StreamParser`）
  - `android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:46, 55-56, 69, 177-184, 221-291, 330-369, 428-434, 501-549`（`MAX_VIDEO_BUFFERED_BYTES`、`MAX_FRAG_BYTES`、`frameSeq`、DataChannel 初始化、`sendVideoFrame`、`sendAudioOpusPacket`）
  - `shared/src/framing.ts:6-32, 47-106, 180-217, 231-336`（`DEFAULT_MAX_FRAG_PAYLOAD`、`computeChecksum`、`fragmentFrame`、`FrameReassembler`）
  - `shared/src/protocol.ts:37, 213-220, 248`（`AV_BACKPRESSURE_STATS`、`AvBackpressureStatsMessage`）
- **Web 接收、ABR、解码、音频与反控**：
  - `web/src/core/webrtc.ts:30-42, 73, 96, 167-185, 578-584, 782-827, 887-1030`（`reassembler`、`sendControl`、`requestKeyFrame`、`videoChannel`/`audioChannel`、`startStatsLoop`、`pollStatsAndAdapt`）
  - `web/src/core/videoDecoder.ts:70-112, 124-311`（`computeAdaptiveBitrate`、`SlotVideoDecoder`、`feed`、`handleFrame`、`requestKeyFrameThrottled`）
  - `web/src/core/audioPlayer.ts:5-233`（`OpusAudioPlayer`、`feedPacket`、`handleAudioData`）
  - `web/src/core/inputController.ts:66-74, 277-357, 460, 507`（`DisplayInputController`、`moveThrottleMs`、`bindEvents`、`getContentRect`、`emitTouch`）
  - `web/src/core/mediaKey.ts:19-37`（`LONG_VIDEO_APPS`、`SHORT_VIDEO_APPS`）
  - `web/src/core/displaySlot.ts:344-352` 与 `web/src/core/slotLayout.ts:31-53`（槽位编码分辨率计算）
  - `web/src/main.ts:391-400, 436, 755-786` 与 `web/index.html:192-201`（主屏自动打开、`onNeedKeyFrame`、`#diag-modal`）

### 5.2 外部权威规范与公开资料

- W3C WebCodecs Specification（`VideoFrame.close()`、`VideoDecoderConfig.optimizeForLatency`）: <https://www.w3.org/TR/webcodecs/>
- MDN `RTCRtpReceiver.jitterBufferTarget`: <https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpReceiver/jitterBufferTarget>
- MDN `RTCDataChannel.maxPacketLifeTime`: <https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel/maxPacketLifeTime>
- RFC 3758 — *Stream Control Transmission Protocol (SCTP) Partial Reliability Extension*: <https://www.rfc-editor.org/rfc/rfc3758>
- RFC 8831 — *WebRTC Data Channels*: <https://www.rfc-editor.org/rfc/rfc8831>
- RFC 4585 — *Extended RTP Profile for RTCP-Based Feedback (RTP/AVPF / NACK)*: <https://www.rfc-editor.org/rfc/rfc4585>
- RFC 4588 — *RTP Retransmission Payload Format (RTX)*: <https://www.rfc-editor.org/rfc/rfc4588>
- Android Developers `MediaCodecInfo.EncoderCapabilities`（`BITRATE_MODE_CBR`、`BITRATE_MODE_CBR_FD`）: <https://developer.android.com/reference/android/media/MediaCodecInfo.EncoderCapabilities>
- Android Developers `MediaFormat`（`KEY_INTRA_REFRESH_PERIOD`、`KEY_MAX_FPS_TO_ENCODER`）: <https://developer.android.com/reference/android/media/MediaFormat>
- Android Developers `AudioRecord.getTimestamp`（`AudioTimestamp.TIMEBASE_MONOTONIC`）: <https://developer.android.com/reference/android/media/AudioRecord#getTimestamp(android.media.AudioTimestamp,%20int)>
- Ng et al., ACM UIST 2012 (*Designing for Low Latency Direct-Touch Input*); ITU-R BT.1359 & EBU Recommendation R37（音画同步人因阈值标准）
- Genymobile `scrcpy`（缓冲参数与高刷帧率控制参考）: <https://github.com/Genymobile/scrcpy>

### 5.3 局限与边界说明

1. **静态源码审计与工程模型推演，不含实机抓包数据**：文中端到端各跳耗时（表 2-A/B/C）与丢包放大概率（第 3.2 节架构 B 丢包放大表，基于独立随机丢包模型）均为依据仓库代码参数与行业公开机制的理论推演；真实手机热点与车机 Wi-Fi 存在突发相关丢包，最终缓冲上下限与重排/分片参数最优值必须依托 P0 遥测在实车 A/B 标定。
2. **`stream-webrtc-android:1.3.8` 内嵌 `dcSCTP` 精确 `rto_min` 常量未直接读取 C++ 源码**：本文对 `rto_min` 的分析限定于已核实的 RFC 4960（默认 1,000 ms）与现代 dcSCTP 工程优化范围（数十至数百毫秒量级）以及 Fast Retransmit vs RTO 触发机理，未臆测特定二进制发行版的精确硬编码常数。
3. **Android OEM 硬件编码器与车机浏览器内核碎片化**：不同手机 SoC（高通/联发科/麒麟/猎户座）对 `BITRATE_MODE_CBR`、`KEY_INTRA_REFRESH_PERIOD`、`KEY_LOW_LATENCY` 的遵循程度不一；车机浏览器 Chromium 版本（90–124+）对 `desynchronized`、`OffscreenCanvas`、`AudioWorklet` 与 `jitterBufferTarget` 的支持度亦存在差异，所有 P0–P2 改动均需保留能力探测与降级回退逻辑。
