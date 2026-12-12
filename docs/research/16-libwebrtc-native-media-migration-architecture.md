# `libwebrtc` 原生音视频轨（SRTP `VideoTrack` + `AudioTrack`）全量迁移详细架构设计

> **文档定位**：面向 `android-screen-cast`（NIO Cast）的长期演进架构方案，系统阐述如何将现网基于 SCTP DataChannel（`nc.video.0..2` + `nc.audio`）的自定义投屏管线全量迁移至 `libwebrtc` 原生 SRTP `VideoTrack`（×3）+ `AudioTrack`（×1），并给出针对蔚来车机 `60000–60050` UDP 端口 Pre-roll、Android `UID 2000` 跨进程硬件 `Surface` 零拷贝及静态省电补偿的完整工程设计。  
> **状态**：架构设计已定稿（待全量迁移评审立项）；当前版本先行修复现网抖音冻结等 P0 Bug。

---

## 1. 背景、定位与立项门禁

### 1.1 现状与全量迁移的核心动因

当前管线采用**全 DataChannel 自定义分片架构**：
- **Android 端**：`UID 2000` 守护进程 [`VirtualDisplaySession.kt`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt) 硬件编码 H.264、[`AudioCaptureSession.kt`](../../android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt) 编码 128 kbps Opus → 经 `127.0.0.1:39481` 回环 TCP 发往 App 进程 → [`WebRtcCastManager.kt`](../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt) 切分为 4 KB `"NV"` / `"NA"` 帧后发送至 PR-SCTP DataChannel（`nc.video.0..2`、`nc.audio`）。
- **Web 端**：[`webrtc.ts`](../../web/src/core/webrtc.ts) 组包 → JS 主线程喂入 WebCodecs `VideoDecoder`（[`videoDecoder.ts`](../../web/src/core/videoDecoder.ts)）画至 `<canvas>`，音频喂入 `AudioDecoder` + `AudioWorklet`（[`audioPlayer.ts`](../../web/src/core/audioPlayer.ts)）。

这一设计在纯热点的极限静态功耗和首版开发复杂度上具有优势，但在实时视频抗抖动与车机主线程开销上存在结构性上限：
1. **整帧级丢弃放大冻结**：DataChannel 上任何 4 KB 分片丢失或队列水线触发丢帧，都导致整帧 P 帧作废并连锁锁死后续整个 GOP（必须回求 ~400 KB 巨型 IDR），而原生 SRTP 支持 **~1.2 KB RTP 包级 NACK 精准重传（1–3 ms 补齐）+ ULPFEC/FlexFEC + C++ 微秒级 Pacer 平滑发包**。
2. **JS 主线程成为渲染瓶颈**：三路 60 fps 高码率流每秒在车机端产生 150–250+ 次 DataChannel `onmessage` 回调与 `ArrayBuffer` 拷贝，JS 主线程与 `<canvas>` GC 偶发抖动会直接传导至音画呈现。

### 1.2 立项门禁条件

启动全量迁移实施前，建议在目标蔚来车机（`NioBrowser`，8155/8295）上完成以下单轨原型验证：
1. 车机 Chromium 内核同时承载 **3 路 `1080p/60fps` 原生 `<video>`（H.264 High Profile）硬件 Overlay 解码**无黑屏、无解码器池耗尽；
2. 车机 `RTCRtpReceiver` 支持 `playoutDelayHint` 或 `jitterBufferTarget`（Chromium ≥ 124）以维持触控态与观影态的延迟切换；
3. 弱网抖动场景下，迁移前后实测端到端卡顿恢复时间与车机 CPU 占比满足预期收益。

---

## 2. 端到端目标架构总览

全量迁移后，**控制面继续保留可靠 DataChannel（`nc.control`）**，**音视频数据面全部下沉至 `libwebrtc` C++ SRTP 引擎与车机浏览器硬件媒体管线**：

```mermaid
flowchart LR
  subgraph Phone["Android 手机端（双进程）"]
    subgraph Daemon["UID 2000 守护进程 (DisplayHostDaemon)"]
      VD["VirtualDisplay × 3\n(stage-0..2)"]
      RS["AudioRecord\n(REMOTE_SUBMIX 48kHz PCM)"]
    end
    subgraph App["App 进程 (com.niocast.cloud / WebRtcCastManager)"]
      B["Binder Surface Bridge\n(方案 A 零拷贝硬件 Surface)\n或 透传编码器 (方案 B)"]
      ADM["Custom AudioDeviceModule\n(无 3A / 128kbps 立体声)"]
      VT["VideoTrack × 3\n(预分配 3 个 RtpTransceiver)"]
      AT["AudioTrack × 1"]
      DC["DataChannel: nc.control\n(信令升轨 / 触控 / 通知 / 状态)"]
      PC_A["libwebrtc PeerConnection\n(max-bundle + require rtcp-mux)"]
      VD -->|Hardware Surface| B
      B --> VT
      RS -->|SharedMem / LocalSocket 10ms PCM| ADM
      ADM --> AT
      VT --> PC_A
      AT --> PC_A
      DC --> PC_A
    end
  end

  PC_A <== "唯一共享 UDP 端口\n(60000–60050 · DTLS-SRTP + SCTP)" ==> PC_W

  subgraph Car["蔚来车机浏览器 (NioBrowser / Web)"]
    PC_W["RTCPeerConnection\n(Two-Stage Pre-roll 锁定端口)"]
    VE0["<video playsinline muted> stage-0"]
    VE1["<video playsinline muted> stage-1"]
    VE2["<video playsinline muted> stage-2"]
    AE["<audio> + AudioOutput / Focus Anchor"]
    CTRL["JS 主线程 (仅控制面)\n触控坐标 / 通知 / 品质策略"]
    PC_W -->|Hardware Overlay| VE0
    PC_W -->|Hardware Overlay| VE1
    PC_W -->|Hardware Overlay| VE2
    PC_W -->|C++ NetEQ + libopus| AE
    PC_W <-->|nc.control| CTRL
  end
```

---

## 3. 核心设计一：两阶段协商（Two-Stage Negotiation）解决蔚来车机 UDP `60000–60050` Pre-roll 与 `ontrack` 时序陷阱

### 3.1 问题根因剖析（为何不能直接发送 5 个 `m=` 段的 Unified Plan Offer）

需要首先澄清：由于手机端 [`WebRtcCastManager.kt`](../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt#L264-L265) 与车机端 [`webrtc.ts`](../../web/src/core/webrtc.ts#L1338-L1339) 均强制启用了 **`bundlePolicy: "max-bundle"` + `rtcpMuxPolicy: "require"`**，即使媒体面扩展为 `3 × m=video + 1 × m=audio + 1 × m=application`，最终所有 SRTP 与 SCTP 流依然**复用同一个本地 UDP 端口**，并不会因为多轨而要求命中多个端口。

真正的冲突来自 [`preRollNioPeerConnection`](../../web/src/core/webrtc.ts#L1324-L1435) 的暴力端口摇号机制与 `ontrack` 生命周期：

1. **400 次重型音视频引擎初始化撑爆 `150ms` 探测窗口**：
   - 蔚来车机防火墙仅放行入站 UDP `60000–60050`（共 51 个端口，`NIO_TARGET_UDP_PORT_MIN..MAX`）。由于浏览器 JS API 无法手动指定本地 `bind()` 端口，[`webrtc.ts`](../../web/src/core/webrtc.ts#L53-L58) 采用在 **`2,800ms`** 内按 **`50 批 × 8 并发 = 最多 400 个 RTCPeerConnection`** 并发探测的策略，每批仅有 **`150ms`**（`NIO_PREROLL_PROBE_TIMEOUT_MS`）超时预算，抽中目标端口后**直接保留该 `pc` 实例作为正式连接**（关闭即释放内核 socket）。
   - 为在 `probeOne()` 中触发候选采集，必须向每个候选 `pc` 喂入真实的 `remoteSdp` 并依次执行 `setRemoteDescription(offer) → createAnswer() → setLocalDescription(answer)`。
   - **现状（471 字节纯 DataChannel SDP）**：无任何 `m=video`/`m=audio` 段，不触发 `VoiceEngine`/`VideoEngine` 与编解码器能力查询，8 并发每批仅需 `~30–40ms`。
   - **直接塞入 5 轨 Unified Plan SDP（~6–10 KB）**：Chromium 同页面内所有 `RTCPeerConnection` **共享同一个全局 Signaling / Worker 线程**。每次 `probeOne()` 都需解析 5 个媒体段、匹配 H.264/Opus 负载、并在全局 Worker 线程上构造并销毁 **4 个 `RTCRtpTransceiver` + 编解码信道 + NetEQ 实例**——400 个 `pc` 对应最多 **1,600 个 Transceiver** 在车机 SoC（8155/8295）上排队初始化与析构，直接拖垮 `150ms` 单批窗口，导致 `2.8s` 内可探测批次锐减、端口命中率雪崩（退化为 fallback 端口后被车机防火墙拦截）。
2. **`ontrack` 同步触发被漏接**：
   - 现网 [`webrtc.ts`](../../web/src/core/webrtc.ts#L1201-L1237) 在 `preRollNioPeerConnection` 内部（`L1347`）已执行完 `setRemoteDescription`，随后（`L1236`）才为获胜 `pc` 挂载 `pc.ondatachannel`。
   - DataChannel 的 `ondatachannel` 直到后续 ICE + DTLS + SCTP 连通收到 `DATA_CHANNEL_OPEN` 帧时才触发，所以晚挂有效；但 Unified Plan 的 **`pc.ontrack` 在 `setRemoteDescription(offer)` 执行瞬间就会同步触发**。若继续在 `L1236` 挂载 `pc.ontrack`，车机走 Pre-roll 分支时将 100% 漏掉全部音视频轨（桌面浏览器不走 Pre-roll 却正常，极易产生隐蔽线上故障）。

### 3.2 两阶段协商（Two-Stage Negotiation）标准方案

核心思路：**阶段一保持 471 字节极简 SDP 专心锁死 UDP `60000–60050` 端口；阶段二在同一条已连通的 Bundle 连接上通过 `nc.control` 带内升轨，零二次 Pre-roll、零端口重抽。**

```mermaid
sequenceDiagram
  autonumber
  participant Phone as 手机端 (WebRtcCastManager)
  participant Sig as 云端信令 (WS)
  participant Car as 车机端 (NioBrowser / webrtc.ts)

  Note over Phone,Car: 阶段一：Bootstrap — 极速锁定 60000–60050 UDP 端口
  Phone->>Sig: Offer #1 (仅 1 个 m=application nc.control, ~471B, max-bundle)
  Sig->>Car: 转发 Offer #1
  Car->>Car: preRollNioPeerConnection (50×8 轻量探测, ~30ms/批, 命中 60000–60050)
  Car->>Sig: Answer #1 + typ host 候选 (复用获胜 pc)
  Sig->>Phone: 转发 Answer #1 + 候选
  Phone-->>Car: ICE + DTLS + SCTP 握手连通 (已锁定唯一 UDP 端口)
  Car->>Car: 先注册 pc.ontrack 与 3 个占位 slot 视频容器
  Car->>Phone: [nc.control] { cmd: "session.media_ready", slots: 3 }

  Note over Phone,Car: 阶段二：In-Band Media Upgrade — 同端口带内升轨 (无 iceRestart)
  Phone->>Phone: 复用同一个 PeerConnection，挂载 3× VideoTrack(RtpTransceiver) + 1× AudioTrack
  Phone->>Car: [nc.control / LAN_SIGNAL] Offer #2 (3 m=video + 1 m=audio + 1 m=application, 同 ufrag/pwd)
  Car->>Car: setRemoteDescription(Offer #2) -> 立即触发 pc.ontrack 绑定到 stage-0..2 & <audio>
  Car->>Phone: [nc.control / LAN_SIGNAL] Answer #2 (复用同一 Transport/UDP 端口)
  Phone-->>Car: SRTP 音视频流立即在已连通的 60000–60050 UDP 通道上起播 (<10ms)
```

### 3.3 关键工程约束与幂等细节

1. **阶段二严禁触发 `iceRestart`**：阶段二 Offer 沿用阶段一的 `ice-ufrag` / `ice-pwd` 与现有 `DtlsTransport`，因此不生成新的候选端口，车机端**完全跳过** `preRollNioPeerConnection`，只做一次轻量 `setRemoteDescription` + `createAnswer` + `setLocalDescription`。
2. **预分配固定 3 个视频 Transceiver（防反复重协商黑屏）**：
   - 在阶段二一次性建好 **4 个媒体 Transceiver**（`mid: "v0"`, `mid: "v1"`, `mid: "v2"` 为 `SEND_ONLY`；`mid: "a0"` 为 `SEND_ONLY`）。
   - 后续车机开启/关闭 `stage-1`/`stage-2` 或切换应用时，手机端只需调用 `rtpSender.replaceTrack(newTrackOrNull)`，**无需再次发 Offer/Answer 重协商**，彻底消除多屏开关引起的全局闪黑或端口重绑定风险。
3. **非蔚来车机 / 桌面浏览器兼容**：所有浏览器统一走两阶段协商状态机，只需将阶段一在桌面端跳过 `preRollNioPeerConnection`，代码路径保持单轨一致、无分支分叉。
4. **`LAN_SIGNAL` 带内信令已具备复用基础**：现网 [`NioCastSessionService.kt`](../../android/app/src/main/java/com/niocast/service/NioCastSessionService.kt#L1331-L1340) 与 [`webrtc.ts`](../../web/src/core/webrtc.ts#L1173-L1179) 已实现 `nc.control` 上的 `LAN_SIGNAL` 信令通道，仅需放开 `type == "offer"`（非 `iceRestart` 升轨协商）即可在 `<2ms` 内完成阶段二交互，不依赖公网 WebSocket 在线状态。

---

## 4. 核心设计二：Android 双进程（`UID 2000` ↔ App 进程）零拷贝视频采集与编码

由于 Android 虚拟屏创建、应用跨屏启动与物理熄屏（`DisplayControl` / `SurfaceControl`）需要 `UID 2000 (shell)` 权限（在 [`DisplayHostDaemon.kt`](../../android/app/src/main/java/com/niocast/daemon/DisplayHostDaemon.kt) 中运行），而 `libwebrtc` `PeerConnectionFactory` 驻留在普通 App 进程 [`WebRtcCastManager.kt`](../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt)，跨进程连接方式直接决定手机端功耗生死。

### 4.1 严禁踩坑的负向方案

- **严禁 `ImageReader` 像素经回环 Socket 传输**：`1152×1280 @ 60fps` 的 RGBA8888 裸流带宽高达 `265 MB/s`（三屏可超 `500 MB/s`），CPU 拷贝与内存总线占用会使手机功耗与发热翻倍，不可采用。

### 4.2 主推方案 A：Binder 跨进程传递硬件 `Surface`（标准 `libwebrtc` 编码路径）

1. **链路流向**：
   - App 进程为每个活跃槽位创建 `SurfaceTextureHelper` + 自定义 `VideoSource(isScreencast = true)` + `VideoTrack`；
   - `libwebrtc` `HardwareVideoEncoderFactory` 创建输入 `Surface`（或通过 `SurfaceTextureHelper.surfaceTexture` 包装为 `android.view.Surface`）；
   - App 进程通过带鉴权的 `ContentProvider.call()` / Binder `Bundle` 将 `Surface`（实现了 `Parcelable`，底层仅传 `IGraphicBufferProducer` 句柄，零内存拷贝）发送给 `UID 2000` `DisplayHostDaemon`；
   - `DisplayHostDaemon` 调用 `virtualDisplay.setSurface(remoteSurface)`，由 SurfaceFlinger 直接合成渲染进该硬件缓冲区。
2. **必须落地的四项约束**：
   - **显式开启 H.264 High Profile**：构造 `HardwareVideoEncoderFactory(eglBase.eglBaseContext, /* enableIntelVp8Encoder= */ false, /* enableH264HighProfile= */ true)`，并在初始化编码参数中确保优先选中 `AVCProfileHigh`（与现网 [`VirtualDisplaySession.kt`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt#L727-L748) 对齐），否则默认 Baseline 同画质码率会上升 `15%–20%`。
   - **锁定 `degradationPreference = MAINTAIN_RESOLUTION`**：通过 `rtpSender.setParameters()` 强制设置 `MAINTAIN_RESOLUTION`，严禁 WebRTC 拥塞控制器私自触发 `1/2` 或 `3/4` 分辨率缩放（会导致车机端触控点击区域与虚拟屏逻辑坐标错位）。
   - **保留占位 `ImageReader` 无缝切分辨率机制**：沿用现网 [`swapEncoderKeepingDisplayOn`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt#L885-L915) 模式，切换 `1x/2x/全屏` 分辨率时先切临时占位 `Surface` 再换新 `Surface`，确保不触发 `Display.STATE_OFF -> STATE_ON`（防止抖音/长视频 App 再次弹出热启动开屏广告）。
   - **进程断连兜底**：App 进程崩溃重启或关闭槽位时，`DisplayHostDaemon` 检测到 `Surface` 生产者端 `BinderDied` 后立即切回占位 `Surface` 并在超时后安全释放虚拟屏。

### 4.3 备选方案 B：守护进程保留 `MediaCodec` + App 进程自定义透传 `VideoEncoderFactory`

如果实测发现标准 `SurfaceTextureHelper` 在 `750ms` 静止画面上缺乏低功耗停帧机制或 `SurfaceTexture` 额外一次 OES 着色器转换在 3 屏同时运行下带来不可接受的 GPU 升温，可启用方案 B：
- **守护进程侧**：完全保留现有 [`VirtualDisplaySession.kt`](../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt) 的 `SurfaceFlinger → c2.qti.avc.encoder` 直接零拷贝硬编（以及 `REPEAT_FRAME_AFTER_US` 静态画面自动停编节电）；
- **App 进程侧**：实现自定义 `org.webrtc.VideoEncoderFactory` / `org.webrtc.VideoEncoder`（透传型假编码器），直接将回环 Socket 收到的已编码 H.264 Annex-B 字节流与 `KEYFRAME`/`CODEC_CONFIG` 标志封装为 `org.webrtc.EncodedImage`，交给 `callback.onEncodedFrame(encodedImage, codecSpecificInfo)`——从而由 `libwebrtc` C++ 引擎负责 **SRTP 打包、NACK 环形重传缓存、FEC 冗余与平滑 Pacer 发送**，同时保留当前零 GPU 拷贝与静态画面零功耗编码优势。

> **选型建议**：优先验证方案 A（链路标准、支持动态 SVC/Simulcast 与更精细码率调节）；若静态功耗或跨进程 `Surface` 在部分 OEM ROM（如激进厂商限制跨 UID `IGraphicBufferProducer`）受阻，则无缝退回方案 B。

---

## 5. 核心设计三：`REMOTE_SUBMIX` 系统内录音频高保真立体声与静音省电

现网音频采集通过 `UID 2000` `AudioRecord(REMOTE_SUBMIX)` 抓取手机系统内录，全量迁移到 `AudioTrack` 后需重点解决**音质保真（防语音 3A 毁音）**与**静音待机耗电**两个问题：

1. **彻底禁用通话 3A 处理（Audio Processing）**：
   - `libwebrtc` 默认按 VoIP 通话配置开启 **AEC（回声消除）+ NS（降噪）+ AGC（自动增益）**，且默认编码单声道 `32 kbps`。在车载音乐/抖音场景下，这些 DSP 不仅会显著增加手机 CPU 功耗，还会把低频伴奏当成稳态噪声切掉。
   - **Android 采集侧**：构造自定义 `AudioDeviceModule`（或在 `JavaAudioDeviceModule.builder(context)` 中）强制关闭所有 3A：
     - `setUseHardwareAcousticEchoCanceler(false)`
     - `setUseHardwareNoiseSuppressor(false)`
     - `MediaConstraints` 禁用 `googEchoCancellation` / `googAutoGainControl` / `googNoiseSuppression` / `googHighpassFilter` / `googTypingNoiseDetection`。
   - **SDP 参数改写**：在本地 Offer 与远端 Answer 的 `a=fmtp` 中为 Opus Payload 显式注入立体声高码率参数：
     ```sdp
     stereo=1;sprop-stereo=1;maxaveragebitrate=128000;cbr=0;useinbandfec=1;usedtx=1
     ```
2. **跨进程 PCM 搬运与 `AudioTrack` 静音门控补偿**：
   - `AudioDeviceModule` 内部消费 **48 kHz 立体声 10 ms PCM（每帧 `1,920 B`）**，跨进程流量约 `192 KB/s`。建议使用 Android `MemoryFile` / `SharedMemory` 无锁环形缓冲区替代频繁小包 TCP，进一步降低内核态上下文切换开销。
   - 沿用 [`AudioCaptureSession.kt`](../../android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt#L79-L94) 的 64-bit 步长全零检测（`<2 μs`）：连续静音超过 `300 ms` 时暂停向上层 `AudioDeviceModule` 推送音频帧，并配合 SDP `usedtx=1` 与局部 `AudioTrack.setEnabled(false)`（或静音 DTX 抑制）避免在导航待机场景下维持 50 pps 的 Wi-Fi 发包。

---

## 6. 核心设计四：车机 Web 端 `<video>` 渲染、自动播放、触控坐标与动态延迟

1. **规避车机浏览器自动播放策略拦截**：
   - 3 路槽位全部渲染为 **`<video autoplay playsinline muted>`**。在浏览器策略下，`muted` 的 `<video>` 轨道可 100% 自动起播，不受手势激活限制；
   - 全部系统声音汇总至**独立 `<audio>` 元素**播放，复用现有 [`mediaKey.ts`](../../web/src/core/mediaKey.ts) 的音频上下文激活交互及方向盘媒体键保活锚点。
2. **触控与分辨率适配**：
   - [`DisplaySlot`](../../web/src/core/displaySlot.ts) 由 `<canvas>` 替换为 `<video>`（或按开关双模挂载）；
   - [`computeContainedContentRect`](../../web/src/core/inputController.ts) 在原生模式下改读 `video.videoWidth` / `video.videoHeight`，配合 `video.onresize` 自动触发坐标标定与比例更新；分辨率切换期间保留上一帧静态快照或平滑淡入以防闪黑。
3. **动态延迟与音画同步（Lip-Sync）**：
   - 不再在 JS 中自建 `preDecodeQueue`；改为读取 `pc.getReceivers()` 对应音视频 `RTCRtpReceiver`，根据用户操作状态动态设置 `receiver.playoutDelayHint` / `receiver.jitterBufferTarget`：
     - **触控交互态（1.8s 内有点击/滑动）**：`0 ms`（追求跟手度）；
     - **观影平滑态（抖音/长视频免触控）**：同步将视频与音频 Receiver 的目标抖动缓冲调整为 `60–100 ms`，由 Chromium C++ `NetEQ` 与 `VideoReceiveStream` 自动基于 RTCP SR 绝对时间对齐唇音。

---

## 7. 性能与耗电量量化对比及静态场景节电补偿

| 评估维度 | 当前架构（DataChannel + WebCodecs） | 全量迁移架构（SRTP 原生 `VideoTrack` + `AudioTrack`） | 关键决定因素与补偿策略 |
| :--- | :--- | :--- | :--- |
| **弱网抗卡顿（抖音 60fps）** | 丢 1 片即弃整帧并锁死整段 GOP，触发 ~400 KB IDR 自激拥塞 | **1.2 KB RTP 包级 NACK 精准重传 + FEC + C++ Pacer**，丢包毫秒级无感自愈 | **显著胜出** |
| **端到端音画延迟** | SCTP 拼包 → JS 主线程 → WebCodecs → `<canvas>` | C++ 线程直通硬件解码 → `<video>` Hardware Overlay | **降低约 `8–20 ms`** |
| **车机浏览器 CPU 占用** | 媒体包高频唤醒 JS 主线程（150–250+ 次/s） | 媒体面 **0 次 JS 唤醒、0 次 JS GC**，仅保留稀疏 `nc.control` 控制面 | **降低约 `20%–35%`** |
| **手机功耗：刷抖音（持续 60fps）** | SurfaceFlinger 直连硬编码器 + SCTP 分片状态机 | 方案 A 多一次 OES GPU 纹理变换（`+5%–10%`），但省去 SCTP 分片与重传 IDR | **基本打平（`±5%`）**；选方案 B 可更优 |
| **手机功耗：导航 / 静止画面 / 暂停** | 静止 `750ms` 停编 + 静音 `300ms` 停发（近似 0 发包，Wi-Fi 可休眠） | 音频 DTX/CNG + 高频 RTCP/Transport-CC 心跳与带宽探测 Padding | **原生流高约 `10%–20%`**；需靠 `usedtx=1`、静音关闭音频发送及降低静止期探测包补偿 |

---

## 8. 分阶段落地路线图与双栈回滚方案

1. **双协议栈 Feature Flag 门控**：在 Android `PrivilegeManager` / 调试设置与 Web `?transport=dc|native` 保留运行期切换能力，默认协议未全面验证前支持秒级切回现网 DataChannel 管线。
2. **Phase M1（两阶段协商与车机端验证）**：仅改造 `WebRtcCastManager` 与 `webrtc.ts` 的 `Two-Stage Negotiation` 信令状态机，在真实 NioBrowser 上验证 `60000–60050` UDP Pre-roll 命中率 ≥ 99% 且 `ontrack` 100% 稳定触发。
3. **Phase M2（Android 跨进程视频通道 + 音频 3A 关闭接入）**：落地 Binder 跨进程 `Surface`（或透传 `EncodedImage` 备选）与无 3A 128kbps 立体声 `AudioDeviceModule`。
4. **Phase M3（车机 `<video>` 渲染迁移与长期稳定压测）**：替换 `DisplaySlot`、`inputController` 尺寸源与 `RTCRtpReceiver.playoutDelayHint`，完成高德导航 + 抖音 + 三分屏连续 2 小时以上弱网与功耗回归验收后切换默认通道。
