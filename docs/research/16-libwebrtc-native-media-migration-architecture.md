# `libwebrtc` 原生音视频轨全量迁移详细架构设计（零拷贝透传 SRTP 融合方案）

> **文档定位**：面向 `android-screen-cast`（NIO Cast）的终极演进架构蓝图，阐述如何在保留现网守护进程**真硬件零拷贝编码、纯净双声道内录与静态近似零发包省电**全部优势的前提下，将音视频传输与车机渲染层全量迁移至 `libwebrtc` 原生 SRTP `VideoTrack`（×3）+ `AudioTrack`（×1），做到**运行期优点全拿、缺点全消**。  
> **状态**：终极融合架构已定稿（待全量迁移排期立项）；现网版本已先行修复抖音冻结等 P0 Bug。

---

## 1. 背景、核心设计哲学与立项门禁

### 1.1 现网 DataChannel 方案与默认 `libwebrtc` 方案的“双难困境”

1. **现网全 DataChannel 自定义分片架构的上限**：
   - **链路**：`UID 2000` 守护进程 [`VirtualDisplaySession.kt`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt) 硬件编码 H.264、[`AudioCaptureSession.kt`](../../android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt) 编码 128 kbps Opus → `127.0.0.1:39481` 回环 TCP → App 进程 [`WebRtcCastManager.kt`](../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt) 切 4 KB `"NV"`/`"NA"` 分片发往 PR-SCTP DataChannel → 车机 [`webrtc.ts`](../../web/src/core/webrtc.ts) 在 JS 主线程拼包后喂给 WebCodecs `<canvas>` 与 `AudioWorklet`。
   - **优点**：`SurfaceFlinger → MediaCodec` 真零拷贝硬编、H.264 High Profile 精准受控、画面静止 `750 ms` 停编 + 静音 `300 ms` 零发包极度省电、471B 极简 SDP 契合蔚来车机端口摇号。
   - **痛点**：缺乏 1.2 KB RTP 包级 NACK 重传、FEC 与 C++ 微秒级 Pacer（分片级拥塞易放大为整帧/整段 GOP 损失）；车机媒体流每秒 150–250+ 次唤醒 JS 主线程与 `<canvas>` 绘制，吃车机 CPU。
2. **直接套用默认 `libwebrtc` 原生轨带来的新副作用**：
   - 默认用法把**「采集/编码层」**与**「SRTP 传输/渲染层」**捆绑在一起：为了换取 SRTP NACK/Pacer 和车机 `<video>` 硬解，被迫引入 `SurfaceTextureHelper` 额外一次 OES GPU 着色器纹理拷贝（手机 GPU 功耗 `+5%–10%`）及跨 UID 传 `Surface` 的国产 ROM 兼容隐患；音频默认开启通话 3A（AEC/NS/AGC）损伤音乐动态并白耗 DSP 电；更严重的是空闲/导航静态画面下持续发静音包、带宽探测 Padding 与高频 Transport-CC 反馈，使手机待机功耗反增 `+10%–20%`，还会拖垮蔚来车机 `60000–60050` UDP Pre-roll。

### 1.2 破局核心：「劈开重组」的零拷贝透传 SRTP 融合架构

把 `libwebrtc` 的采集编码层与传输渲染层彻底解耦，组合出无短板的五位一体方案：
1. **视频透传零拷贝**：守护进程原封不动保留 `SurfaceFlinger → MediaCodec` 真零拷贝硬编，App 进程实现轻量自定义透传编码器 `PassthroughH264VideoEncoder`，零像素拷贝将压缩好的 H.264 帧直喂 `libwebrtc` C++ SRTP/NACK/FEC/Pacer，车机直出 `<video>` Hardware Overlay（**0% JS 媒体主线程占用**）。
2. **静态免协商毫秒级休眠**：复用守护进程静音与静止帧检测，空闲时在 App 进程将 `RtpEncodingParameters.active` 置为 `false`（免信令重协商），瞬间切断 RTP、Padding 与 Transport-CC 唤醒包，保住静态导航近似 0 发包休眠省电；有新帧时 `<0.5 ms` 同步置回 `true` 瞬时恢复。
3. **纯净立体声共享内存直通**：通过 Android `SharedMemory`（`ashmem` 无锁环形区，运行期零系统调用）跨进程喂入自定义无 3A `AudioDeviceModule`，SDP 锁定 128 kbps 双声道 Opus + 带内 FEC，车机直享 C++ `NetEQ`。
4. **两阶段协商锁端口**：阶段一维持 471B 纯控制通道 Offer 极速命中蔚来 `60000–60050` UDP 端口；阶段二走 `nc.control` 带内 `<2 ms` 一次性预建固定 `3 Video + 1 Audio` Transceiver，全生命周期零二次重协商、零闪黑、零漏 `ontrack`。
5. **动态 `jitterBufferTarget` 双模跟手同步**：触控态音视频缓冲同步压至 `0 ms` 极致跟手，松手观影态平滑升至 `60–80 ms` 原生锁死唇音同步。

### 1.3 立项门禁条件

正式切换前，在目标蔚来车机（`NioBrowser`，8155/8295）完成单轨原型实测确认：
1. 车机 Chromium 内核同时承载 **3 路 `1080p/60fps` 原生 `<video>`（H.264 High Profile）硬件 Overlay 解码**无黑屏、无解码器实例池耗尽；
2. 车机 `RTCRtpReceiver` 支持 `jitterBufferTarget` 或 `playoutDelayHint` 以驱动交互/观影双模延迟切换；
3. 守护进程到 `PassthroughH264VideoEncoder` 的 PLI 关键帧回求与 `setRates` 码率闭环在目标手机上延迟 `<20 ms`。

---

## 2. 端到端目标架构总览

控制面继续保留可靠 DataChannel（`nc.control`），媒体面在不增加任何手机端 GPU 拷贝的前提下直通 `libwebrtc` C++ SRTP 引擎与车机硬件图层：

```mermaid
flowchart LR
  subgraph Phone["Android 手机端（双进程零拷贝协同）"]
    subgraph Daemon["UID 2000 守护进程 (DisplayHostDaemon)"]
      VD["VirtualDisplay × 3 -> MediaCodec\n(真零拷贝硬编 H.264 High + 750ms 静止检测)"]
      RS["AudioRecord (REMOTE_SUBMIX)\n(48kHz 双声道 PCM + 300ms 静音检测)"]
    end
    subgraph App["App 进程 (com.niocast.cloud / WebRtcCastManager)"]
      PVE["PassthroughH264VideoEncoder\n(零像素拷贝封装 EncodedImage + GCC/PLI 桥接)"]
      ADM["ExternalPcmAudioDeviceModule\n(硬/软 3A 全关 · 128kbps 立体声)"]
      GATE["Dynamic Idle Gate\n(空闲置 encodings[0].active = false 免协商断流)"]
      VT["VideoTrack × 3\n(固定预分配 RtpTransceiver v0..v2)"]
      AT["AudioTrack × 1\n(固定预分配 RtpTransceiver a0)"]
      DC["DataChannel: nc.control\n(两阶段升轨 / 触控 / 通知 / 状态)"]
      PC_A["libwebrtc PeerConnection\n(max-bundle + C++ NACK/FEC/Pacer)"]
      VD -->|"回环仅传 ~600KB/s H.264 压缩流"| PVE
      RS -->|"ashmem 共享内存无锁环形区 (零 syscall)"| ADM
      PVE --> VT
      ADM --> AT
      GATE -.->|"毫秒级启停 RTP/Padding"| VT
      GATE -.->|"毫秒级启停 RTP"| AT
      VT --> PC_A
      AT --> PC_A
      DC --> PC_A
    end
  end

  PC_A <== "唯一共享 UDP 端口\n(60000–60050 · DTLS-SRTP + SCTP)" ==> PC_W

  subgraph Car["蔚来车机浏览器 (NioBrowser / Web)"]
    PC_W["RTCPeerConnection\n(阶段一 471B Pre-roll 锁端口 + 阶段二带内升轨)"]
    VE0["video (playsinline muted) stage-0"]
    VE1["video (playsinline muted) stage-1"]
    VE2["video (playsinline muted) stage-2"]
    AE["audio (C++ NetEQ + Opus FEC/PLC)"]
    JB["Dynamic jitterBufferTarget\n(触控 0ms / 观影 60–80ms)"]
    CTRL["JS 主线程 (0% 媒体开销 · 仅控制面)"]
    PC_W -->|Hardware Overlay| VE0
    PC_W -->|Hardware Overlay| VE1
    PC_W -->|Hardware Overlay| VE2
    PC_W -->|C++ 实时音频线程| AE
    JB -.-> PC_W
    PC_W <-->|nc.control| CTRL
  end
```

---

## 3. 核心设计一：两阶段协商 + 预建固定 4 轨 Transceiver（解决蔚来车机 UDP `60000–60050` Pre-roll 与 `ontrack` 陷阱）

### 3.1 问题根因剖析（为何不能首轮直接发 5 轨 Unified Plan Offer）

手机端 [`WebRtcCastManager.kt`](../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt#L264-L265) 与车机端 [`webrtc.ts`](../../web/src/core/webrtc.ts#L1338-L1339) 均已启用 **`bundlePolicy: "max-bundle"` + `rtcpMuxPolicy: "require"`**，多轨本身**依然只共用一个本地 UDP 端口**。真正的冲突出在 [`preRollNioPeerConnection`](../../web/src/core/webrtc.ts#L1324-L1435) 的暴力摇号机制与事件时序：

1. **400 次重型音视频引擎初始化撑爆 `150 ms` 探测窗口**：
   - 蔚来车机防火墙仅放行入站 UDP `60000–60050`（共 51 个端口，单次随机命中率约 `0.31%`）。[`webrtc.ts`](../../web/src/core/webrtc.ts#L53-L58) 需在 **`2,800 ms`** 内按 **`50 批 × 8 并发 = 最多 400 个 RTCPeerConnection`** 盲抽，每批仅等 **`150 ms`**（`NIO_PREROLL_PROBE_TIMEOUT_MS`），抽中后**直接保留该 `pc` 实例作为正式连接**。
   - 因获胜 `pc` 直接转正，每次 `probeOne()` 都必须对真实 `remoteSdp` 执行 `setRemoteDescription(offer) → createAnswer() → setLocalDescription(answer)`。
   - 现状 **471B 纯 `m=application` SDP** 不触碰音视频引擎，每批仅耗时 `~30–40 ms`；若首轮直接塞入 **5 个 `m=` 段的 Unified Plan SDP（~6–10 KB）**，由于同页面所有 `RTCPeerConnection` **共享同一个全局 WebRTC Signaling / Worker 线程**，车机 8155/8295 芯片需在 2.8 秒内排队构造并析构最多 **`400 × 4 = 1,600` 个 `RTCRtpTransceiver` 与音视频编解码通道**，导致单批耗时突破 `150 ms` 超时线，端口命中率雪崩。
2. **`ontrack` 在 `probeOne()` 内同步触发导致漏接黑屏**：
   - [`webrtc.ts`](../../web/src/core/webrtc.ts#L1201-L1237) 在 `preRollNioPeerConnection` 内跑完 `setRemoteDescription` 后，才在外层 `L1236` 绑定事件回调。
   - `ondatachannel` 要等后续 SCTP 连通才触发所以无碍；但 Unified Plan 的 **`pc.ontrack` 在 `setRemoteDescription(offer)` 阶段同步触发**——车机走 Pre-roll 分支时，`ontrack` 早在 `probeOne()` 内就已经触发并丢弃了。

### 3.2 两阶段协商（Two-Stage Negotiation）标准时序

```mermaid
sequenceDiagram
  autonumber
  participant Phone as 手机端 (WebRtcCastManager)
  participant Sig as 云端信令 (WS)
  participant Car as 车机端 (NioBrowser / webrtc.ts)

  Note over Phone,Car: 阶段一：Bootstrap — 471B 极简 SDP 极速锁定 60000–60050 端口
  Phone->>Sig: Offer #1 (仅 1 个 m=application nc.control, ~471B, max-bundle)
  Sig->>Car: 转发 Offer #1
  Car->>Car: preRollNioPeerConnection (50×8 极速探测, ~30ms/批, 命中 60000–60050)
  Car->>Sig: Answer #1 + typ host 候选 (直接保留获胜 pc)
  Sig->>Phone: 转发 Answer #1 + 候选
  Phone-->>Car: ICE + DTLS + SCTP 连通 (唯一 60000–60050 UDP 端口已锁死)
  Car->>Car: 预先挂载 pc.ontrack 及 3 路 video + 1 路 audio 容器
  Car->>Phone: [nc.control] { cmd: "session.media_ready", slots: 3 }

  Note over Phone,Car: 阶段二：In-Band Upgrade — 同端口带内一次性升轨 (无 iceRestart)
  Phone->>Phone: 同一个 PeerConnection 预建固定 4 个 SEND_ONLY Transceiver (v0, v1, v2, a0)
  Phone->>Car: [nc.control / LAN_SIGNAL] Offer #2 (复用阶段一 ufrag/pwd 与 DtlsTransport)
  Car->>Car: setRemoteDescription(Offer #2) -> 100% 触发 pc.ontrack 绑定 v0..v2 与 a0
  Car->>Phone: [nc.control / LAN_SIGNAL] Answer #2 (<2ms 局域网带内返回)
  Phone-->>Car: SRTP 音视频流直接复用已锁定的 60000–60050 UDP 端口起播 (<10ms)
```

### 3.3 全生命周期“零二次重协商”法则

1. **阶段二严禁 `iceRestart`**：沿用阶段一 `ice-ufrag`/`ice-pwd`，车机端**完全不触发** `preRollNioPeerConnection`，底层直接共享同一个 `DtlsSrtpTransport`。
2. **一次性预建固定 4 轨 Transceiver**：阶段二固定创建 `v0`（`stage-0`）、`v1`（`stage-1`）、`v2`（`stage-2`）三个视频发送器与 `a0` 音频发送器；未开启的分屏初始设为 `encodings[0].active = false`。后续用户开关第二/第三分屏或切应用时，**仅切换对应 `RtpSender` 的 `encodings[0].active` 布尔值，整个投屏会话期间再无第 3 次 SDP 协商**，彻底根除多屏切换引起的画面闪黑。

---

## 4. 核心设计二：视频链路——守护进程真零拷贝硬编 + App 透传 `PassthroughH264VideoEncoder`

### 4.1 严禁踩坑的负向方案

- **严禁 `ImageReader` 裸像素走 Socket 跨进程**：`1152×1280 @ 60fps` RGBA8888 裸流高达 `265 MB/s`（三屏超 `500 MB/s`），手机内存带宽与发热会瞬间失控。

### 4.2 主推方案：守护进程保留 `MediaCodec` 硬编 + App 进程自定义透传 `PassthroughH264VideoEncoder`

通过实现项目现有依赖 [`io.getstream:stream-webrtc-android:1.3.8`](../../android/app/build.gradle.kts#L145) 暴露的 `org.webrtc.VideoEncoderFactory` 与 `org.webrtc.VideoEncoder` 接口，把已压缩的 H.264 帧零像素拷贝注入 `libwebrtc` C++ SRTP 栈：

1. **守护进程侧（`UID 2000` [`VirtualDisplaySession.kt`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt)）保持零拷贝优势**：
   - 继续使用 `SurfaceFlinger → MediaCodec.createInputSurface()` 硬件直通（**0 次额外 GPU 纹理着色器拷贝**）；
   - 继续保留 `AVCProfileHigh`（Level 4.2 CABAC 高压缩率）精准选择与 [`swapEncoderKeepingDisplayOn`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt#L885-L915) 占位 `ImageReader` 无缝切分辨率（避免触发 `Display.STATE_OFF -> STATE_ON` 导致抖音弹出热启动开屏广告）；
   - 跨进程回环仅传输 `~600 KB/s` 的 H.264 Annex-B 压缩帧（附带 `slotIndex`、`ptsUs`、`width`、`height`、`KEYFRAME`/`CODEC_CONFIG` 标志）。
2. **App 进程侧（`PassthroughH264VideoEncoder`）零像素内存桥接**：
   - `PassthroughH264EncoderFactory.getSupportedCodecs()` 仅通告 `H264` High Profile（`profile-level-id=64002a;packetization-mode=1;level-asymmetry-allowed=1`）。
   - 为每路槽位创建 `VideoSource(/* isScreencast = */ true)`。收到回环 H.264 帧时，将其 `DirectByteBuffer` 包装进**不分配任何 YUV/RGB 像素内存的轻量令牌 Buffer（`PassthroughPacketBuffer`）**，调用 `capturerObserver.onFrameCaptured(VideoFrame(packetBuf, 0, ptsNs))`。
   - `libwebrtc` C++ `VideoStreamEncoder` 线程随即回调 `PassthroughH264VideoEncoder.encode(frame, encodeInfo)`：从中取出 `DirectByteBuffer` 构造 `EncodedImage`（标记 `VideoFrameKey` 或 `VideoFrameDelta`），直接调用 `encodeCallback.onEncodedFrame(encodedImage, CodecSpecificInfoH264())` 送入底层 C++ **RFC 6184 RTP 打包器、NACK 重传历史池、ULPFEC 与微秒级 Pacer**。
3. **三条关键控制闭环**：
   - **RTCP PLI / FIR 丢包求救闭环**：若 `encodeInfo.frameTypes` 包含 `EncodedImage.FrameType.VideoFrameKey`（表明车机解码器或 NACK 超窗请求关键帧），立即经回环指令触发对应槽位的 `requestKeyFrame()`（含高通 Codec2 `-1 -> 0` 同步帧序列保障）。
   - **GCC 带宽估计（BWE）闭环**：在 `PassthroughH264VideoEncoder.setRates(RateControlParameters)` 中接收 `libwebrtc` C++ GCC 实时计算的带宽与帧率目标，节流后下发给守护进程 `updateEncoderConfig(bitrateBps, maxFps)` 动态调节硬编目标码率。
   - **锁死分辨率防触控错位**：对 3 个视频 `RtpSender` 强制设置 `degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION`，禁止 `libwebrtc` 私自缩放分辨率导致车机点击坐标偏移。

> **为什么优于标准 `SurfaceTextureHelper` 方案**：不仅省下了每秒 `60–180` 次（三屏）全分辨率 OES GPU 着色器拷贝（手机省 `5%–10%` GPU 电），还彻底避开了跨 UID（`untrusted_app ↔ shell`）传递 `IGraphicBufferProducer` `Surface` 在部分深度定制国产 ROM 上的 SELinux / BufferQueue 兼容性隐患。

### 4.3 备选对照方案：Binder 跨进程传递硬件 `Surface`

若未来演进需要依赖 `libwebrtc` 原生硬件编码器内部的多层 Simulcast 能力，可由 App 进程的 `HardwareVideoEncoderFactory(eglContext, false, /* enableH264HighProfile= */ true)` 生成输入 `Surface`，经鉴权 `ContentProvider.call()` 跨进程传给 `DisplayHostDaemon` 绑定 `virtualDisplay.setSurface(remoteSurface)`。现阶段优先采用更轻量、零额外 GPU 开销的 **§4.2 透传方案**。

---

## 5. 核心设计三：静态导航/暂停省电——硬件静默检测 + `encodings[0].active` 免协商毫秒级休眠

### 5.1 原生 WebRTC 静态待机多耗电 `10%–20%` 的三大根源

车载场景大量时间处于静态或半静态（如高德导航等红灯、看歌词、暂停视频）：
1. 默认 `AudioTrack` 在全静音时仍以 **50 包/秒**编码发送静音帧（或 CNG 帧）；
2. 视频 `PacedSender` / `BitrateProber` 在无新视频帧或低码率期会主动发送 **RTP Padding 带宽探测包**；
3. 只要线上有 RTP/Padding 包流动，车机就会高频回传 **RTCP Transport-CC** 报文，双向高频包将手机 Wi-Fi 射频持续锁死在高功耗唤醒态（Active），无法进入硬件浅睡眠（PSM）。

### 5.2 动态发送端门控（Dynamic `RtpEncodingParameters.active` Gating）

> **关键区分**：切勿使用 `MediaStreamTrack.setEnabled(false)`——它在 `libwebrtc` 中只会把输入替换成黑帧/全零静音继续编码发包！必须操作 **`RtpSender` 的 `encodings[0].active = false`**，它会在 C++ `RtpSender` 层**原地立即停掉一切 RTP 与 Padding 发送，且纯本地生效、0 信令重协商**。

1. **进入静默休眠（Idle Sleep）**：
   - **音频轨**：守护进程复用 [`AudioCaptureSession.kt`](../../android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt#L79-L94) 的 64-bit 全零检测，连续静音满 **`300 ms`** 后停止向共享内存写帧并置位 `audioIdle = true` → App 进程调用 `audioRtpSender.setParameters(...)` 设 `encodings[0].active = false`（`0 pkt/s`）。
   - **视频轨**：某槽位 `VirtualDisplaySession` 连续 **`750 ms`** 无新合成帧输出时通知 `videoIdle[slot] = true` → App 进程将对应 `videoRtpSender[slot]` 的 `encodings[0].active` 设为 `false`，并在 `PeerConnectionFactory` 初始化 FieldTrials 中关闭空闲态周期性探测包。
   - **无线电效果**：音视频 RTP 与 Padding 全部归零后，车机端 Transport-CC 反馈同步归零，链路上仅剩与现网 DataChannel 完全一致的秒级 ICE 保活心跳，**手机静态功耗 100% 追平现网极低底噪**。
2. **毫秒级无感唤醒（Instant Wake）**：
   - 一旦用户触控屏幕、画面变化吐出新 H.264 帧、或 `REMOTE_SUBMIX` 出现非零音频样本，App 进程在喂入该帧前**同步调用一次 `encodings[0].active = true`**（JNI 调用耗时 `<0.5 ms`，无需任何网络信令交互），首帧当即发出，零黑屏、零吞字。

---

## 6. 核心设计四：音频链路——`ashmem` 共享内存直通 + 零 3A 纯净立体声 + 车机 NetEQ

1. **`SharedMemory`（`ashmem`）零系统调用跨进程环形缓冲**：
   - 会话启动时，App 进程创建一块约 `64 KB` 的 `android.os.SharedMemory`（`ashmem`），通过已鉴权本地通道将文件描述符（fd）传给 `UID 2000` 守护进程做 `mmap`；
   - 运行期守护进程将 `REMOTE_SUBMIX` 采集的 `48 kHz` 立体声 10 ms PCM（`1,920 B`）直接写入共享内存原子环形区，App 进程自定义 `ExternalPcmAudioDeviceModule` 的 10 ms 拉流线程直接读取——**运行期 0 次 Socket 拷贝、0 次额外读写系统调用**。
2. **硬/软语音 3A 全关 + 128 kbps 音乐级双声道**：
   - 自定义 `ExternalPcmAudioDeviceModule`（及 `MediaConstraints`）彻底禁用 **AEC（回声消除）、NS（降噪）、AGC（自动增益）、高通滤波与打字噪声检测**，既保护抖音/音乐的低频鼓点与立体声声场不被压扁，又省去手机端 DSP 算力消耗；
   - 在阶段二 Offer/Answer SDP 的 Opus `a=fmtp` 行注入：
     ```sdp
     stereo=1;sprop-stereo=1;maxaveragebitrate=128000;cbr=0;useinbandfec=1;usedtx=1
     ```
3. **车机端完全脱离 JS 主线程**：
   - 车机浏览器在底层 C++ 实时音频线程内完成 SRTP 解密 → **`NetEQ` 自适应抖动缓冲 + Opus FEC/PLC（丢包波形补偿）** → 硬件声卡输出；即便网页 UI 发生复杂重排阻塞 JS 主线程，声音也绝不破音或断流。

---

## 7. 核心设计五：车机 Web 端 `<video>` 硬件合成、自动播放与动态 `jitterBufferTarget` 双模跟手同步

1. **自动播放策略零拦截**：
   - 3 路分屏槽位统一使用 **`<video autoplay playsinline muted>`**（静音视频元素在车机与桌面 Chromium 中均允许无手势 100% 自动播放）；
   - 全局音频流挂载在独立的隐藏 `<audio>` 元素上，复用现有 [`mediaKey.ts`](../../web/src/core/mediaKey.ts) 的用户首次点击解锁与方向盘媒体键焦点锚点。
2. **触控坐标与无感尺寸切换**：
   - [`DisplaySlot`](../../web/src/core/displaySlot.ts) 渲染源切换为 `<video>`；[`computeContainedContentRect`](../../web/src/core/inputController.ts) 改读 `video.videoWidth` / `video.videoHeight` 并监听 `resize` 事件实时更新黑边裁剪框。
3. **触控跟手（`0 ms`）与观影丝滑（`60–80 ms`）原生兼得**：
   - 移除手写 JS `preDecodeQueue` 与 `<canvas>` `rAF` 搬运，直接联动用户触控计时器动态调节对应 `RTCRtpReceiver.jitterBufferTarget`（回退兼容 `playoutDelayHint`）：
     - **触控交互态（点击/滑动后 `1.8 s` 内）**：音视频 Receiver 同步压至 `0 ms`，获得极致跟手响应；
     - **观影平滑态（刷抖音/看视频免触控满 `2 s`）**：平滑抬升至 `60–80 ms`，吸收车机热点突发空口抖动，并由 Chromium C++ 引擎依据 RTCP SR 时间戳原生保持唇音同步。

---

## 8. 三方案全维度量化账单对比

| 评估维度 | 现网方案（DataChannel + WebCodecs） | 默认原生迁移（标准 `SurfaceTexture` + 常驻流） | **本终极融合方案（透传 SRTP + 免协商动态休眠）** |
| :--- | :--- | :--- | :--- |
| **弱网抗卡顿（抖音 60fps）** | 丢 1 片易毁整段 GOP、重求 400KB IDR | 1.2KB 包级 NACK/FEC + C++ Pacer | **1.2KB 包级 NACK/FEC + C++ Pacer（极稳）** |
| **端到端音画延迟** | 基准（经 SCTP 拼包 → JS → `<canvas>`） | 快 `8–20 ms` | **快 `8–20 ms`（触控态 `0ms` 缓冲直出）** |
| **车机浏览器 CPU / 主线程** | 每秒 150–250+ 次 JS 拼包与绘制回调 | 媒体面 0% JS 占用，省 `20%–35%` CPU | **媒体面 0% JS 占用，省 `20%–35%` CPU** |
| **手机功耗：持续 60fps 刷抖音** | 基准（真零拷贝硬编 + SCTP 开销） | 多一次 OES GPU 纹理拷贝（GPU `+5%–10%`） | **真零拷贝硬编 + 省去 SCTP（持平甚至略低于现状）** |
| **手机功耗：高德导航 / 暂停待机** | 静止停编 + 静音零发包（极省电） | 持续发静音/Padding/反馈包（反增 `+10%–20%`） | **`encodings[0].active=false` 自动断流（追平现状极低功耗）** |
| **音频音质与抗主线程卡顿** | 128kbps 纯净立体声，但收包依赖 JS 主线程 | C++ NetEQ 不断音，但易误开 3A 伤音质 | **128kbps 零 3A 纯净立体声 + C++ NetEQ 永不断音** |
| **蔚来 `60000–60050` 端口摇号** | 471B SDP，`~30ms/批` 极速命中 | 5 轨大 SDP 拖垮 `150ms` 窗口、易漏 `ontrack` | **两阶段协商：`~30ms/批` 锁端口 + 带内零重摇升轨** |
| **唯一真实代价（工程研发期）** | 已上线 | SDK 开箱即用，但运行期有多项妥协 | **运行期零妥协；研发期需多维护约 300–400 行自定义透传 `VideoEncoder`、`ashmem` 音频与空闲门控桥接代码** |

---

## 9. 分阶段落地路线图与双栈回滚方案

1. **双协议栈 Feature Flag 门控**：保留 `?transport=dc|native` 与手机侧调试开关，全量验证完成前支持秒级无损切回现网 DataChannel 管线。
2. **Phase M1（两阶段协商与车机端口验证）**：落地 `WebRtcCastManager` 与 `webrtc.ts` 的 `Two-Stage Negotiation` + 固定 4 轨预分配状态机，在真实蔚来 `NioBrowser` 上验证 `60000–60050` UDP Pre-roll 命中率无退化且 `pc.ontrack` 100% 稳定挂载。
3. **Phase M2（`PassthroughH264VideoEncoder` + `ashmem` 零 3A 音频 + 动态休眠门控）**：打通守护进程 H.264 透传、RTCP PLI 关键帧回求、GCC `setRates` 码率联动、`SharedMemory` 128 kbps 立体声以及 `encodings[0].active` 静默自动断流/毫秒级唤醒。
4. **Phase M3（车机 `<video>` Hardware Overlay 与双模 `jitterBufferTarget` 验收）**：完成 `DisplaySlot`、触控黑边映射与交互/观影延迟联动改造，通过“高德导航静止功耗 + 抖音 60fps 弱网抖动 + 三分屏并发”全场景实车验收后切换默认通道。
