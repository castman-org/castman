# 音频路由、外部 PCM 与音画同步

[开发入口](README.md) · [媒体协议](protocol.md) · [验收 M4](acceptance.md)

目标是保留手机/蓝牙与车机网页一键切换，一份系统混音只送到一个已授权接收端。能独立交付原生视频。M4 原生音频实验失败时仍须保留可用的旧音频，禁止以打开麦克风代替系统内录。

## 1. 先保持可用，再单独试验

| 阶段 | 手机端 | 网页端 |
|---|---|---|
| M0–M3 | [AudioCaptureSession](../../../android/app/src/main/java/org/castman/daemon/AudioCaptureSession.kt) 保留 REMOTE_SUBMIX、Opus、静音检测、单调时间。M2a 后按 [本机桥](android.md) 送 NC 帧 | [webrtc.ts](../../../web/src/core/webrtc.ts) 继续接收 NA1，[audioPlayer.ts](../../../web/src/core/audioPlayer.ts) 保留播放、缓冲、漂移控制和静音 |
| M4 设备播放 | 缺省 `device`，不启动内录、停外部 PCM、无本地麦克风 | 停止网页音频输出和消费，保持 [mediaKey.ts](../../../web/src/core/mediaKey.ts) 的按键焦点行为 |
| M4 网页播放 | `car` 且试验允许时，单一路 REMOTE_SUBMIX → 专用 PCM 管道 → App 外部 ADM → 一路 Opus sender | 全局一个 audio 元素，视频永远 muted。媒体故障且已有可用 DC 播放器时回 DC Opus，权限或播放策略拒绝则恢复 device |

新增 Android `AudioRouteCoordinator` 取代 [CastmanSessionService.setAudioRoute](../../../android/app/src/main/java/org/castman/service/CastmanSessionService.kt) 的先改状态再通知。统一接收网页 `audio.output`、手机、通知和快捷磁贴意图。区分 desired / applied / pending / failed。只有已应用的设备状态驱动网页、手机与磁贴。切焦点、全屏、换应用、单槽回退都不得启动第二份内录。关闭最后一槽、失去控制权、租约终止释放资源。保留原显式静音偏好，静音与切路由分开。

## 2. M4a 先证明无麦克风输入

先做独立 Android 测试构建。项目 [1.3.8 源码](https://repo.maven.apache.org/maven2/io/getstream/stream-webrtc-android/1.3.8/stream-webrtc-android-1.3.8-sources.jar) 中 `AudioDeviceModule` 要返回有效 native 指针。JavaAudioDeviceModule 的 AudioRecordDataCallback 在内部 AudioRecord 读取之后调用，不能直接作为独立外部 PCM 源。禁止用普通录音权限启动静音麦克风作为时钟。

1. 首选同一版本源码、同一 native WebRTC 构建内实现外部录音 ADM，导出匹配 JNI 并由 Java 封装持有，构造 PC factory 前 `setAudioDeviceModule`。实现原生接口要求的启动、停止、状态查询、回调注册、销毁与引用计数；不需要本地播放时禁用播放设备，禁止默认回退到系统录音。仅验证编译与链接成功、符号与 ABI 一致、签名 APK 在目标架构加载成功后，方可进入应用。不能将另一份独立构建的 libwebrtc 指针交给现有 AAR。
2. 锁定源码 revision、补丁、工具链、CPU ABI、构建命令、依赖校验与许可证，CI 必须能重建。没有可复现来源、二进制不兼容、音频处理无法关闭或需要额外录音权限，M4 停在 DC，不阻塞 M2/M3。普通发布构建保留现有可用 AAR，不能令未启用实验的用户也必须加载未验证的 so。
3. 用本地测试音源产生左/右交替信号、静音和短脉冲，验证采样率、有效声道、停止时不再回调。结合系统录音状态与声音内容证实没有麦克风输入，确认没有额外扬声器回放。禁用硬件和软件语音处理路径，核对增益、频响和低音，不仅核对 builder 选项。试验版 factory 在生成首个 PC 前就选好，运行中不得为了切声音重建 PC。

## 3. M4b 系统内录与时钟

守护进程抽出 `SubmixSource`，保留现有多 ROM 构造尝试、错误诊断与 `AudioTimestamp.TIMEBASE_MONOTONIC`。按设备能力检查实际格式。新 `IStageSink.setAudio(audioEpoch, mode, fd?)` 仅允许 `off / opus / pcm`，校验租约与单增代号，按次回调实际模式、格式和结果。切换时先停旧消费者并等回调退出，再连接新消费者。同一时刻只允许一路生产。录音失败返回具体原因，禁止静默假成功。

**数据格式**。新建 [ParcelFileDescriptor.createSocketPair](https://developer.android.com/reference/android/os/ParcelFileDescriptor#createSocketPair())，每个音频代独立，App 读取，守护进程写入。旧 Opus 仍用已有 NC 帧。PCM 用以下专用记录，禁止混入 DC 音视频队列。

| 偏移 | 长度 | 含义 |
|---|---:|---|
| 0 | 2 | ASCII NP |
| 2 | 1 | 版本 1 |
| 3 | 1 | bit0 表示重新起算，其余置 0 |
| 4 | 4 | uint32 BE audioEpoch |
| 8 | 4 | uint32 BE seq，每块递增，可回绕 |
| 12 | 8 | int64 BE 首个样本对应的单调时间 ptsUs |
| 20 | 1920 | 480 对左右交错有符号 16 位小端样本，48 kHz，10 ms |

- 处理部分读写。保留未满块的采样，校验格式、魔数、版本、长度、代号。损坏或 EOF 作废整条管道，不能在音频字节里盲找魔数。对端断开必须解除阻塞。192000 B/s 为纯 PCM 载荷，另有头部与唤醒开销。
- 采集线程不等 socket。写线程使用有界队列，初值 4 块，满时只丢完整最老待写块，标记间断；卡在半条记录不可跳到下一条，超过 100 ms 关闭本代。读线程送进带时间戳的有界环形区，初始容量 6 块、预缓冲 2 块。以音频回调节拍每 10 ms 消费，禁止阻塞、分配或直接操作 Binder。欠载补零，过载丢旧块并平滑接续，记录 underrun、overrun、队龄和 discontinuity。若持续漂移，以样本时钟差作小幅重采样，禁止持续扩容。
- 读写都用采样计数和同一单调时基校验漂移，缺时间戳时以读完时刻减去本块时长估算并标记。失去时间连续性则清队列、重建锚点。ADM 能传入采集时间的版本使用真实 PTS，不能传则记录送入延迟，用外部同步片复核。在 native 路径连续提供静音块保持时钟，先量功耗和 DTX 效果；不复制旧的 300 ms 后停止向编码器供样策略。

## 4. M4c 协商与路由提交

只有双端 `nativeAudio=true` 且实际协商出可接收的音频 mid 才进入此扩展。阶段二预留 sendonly sender，选 Opus，确认同一 BUNDLE。初始不挂采集轨。浏览器预建全局 audio，`ontrack` 绑定唯一接收轨，等用户选择网页出声。Opus 目标 48 kHz、双声道、约 128 kbps。验证接收方 stereo、实际传输声道、包长和有效码率；`maxaveragebitrate` 是上限，`sprop-stereo` 不保证接收端选择立体声，FEC 与 DTX 以实际启用情况为准。参见 [RFC 7587 §7.1](https://www.rfc-editor.org/rfc/rfc7587.html#section-7.1)。不伪造两端协商结果。

仍用 `audio.output` 表达用户希望的 device/car。扩展双方在 negotiated 含音频 mid 后切入以下 [session.media](protocol.md) 事务，无 audio mid 时完全沿用原协议。所有消息带公共信封和 `audioEpoch`（每 PC 从 1 递增的 uint32），不带视频五元组。若已有 car 正在通过 NA1 播放，保持到下一次明确切换，再进入扩展。显式改为 device 可立即打断任何一步。

| op | 方向 | 行为 |
|---|---|---|
| audioPrepare | A→W | 另带 route = car/device 和 path = native/dc/off。W 静音并断开旧管线，清环形区和异步回调 |
| audioReady | W→A | 目标接收器就绪，按用户手势预先解锁播放器。无法准备回 audioFailed |
| audioBound | A→W | 旧管线已停，目标内录及轨道/管道已就绪，带同一 route 和 path。car 以内录取得首批 PCM 为准，允许全零静音。device/off 只等本机资源释放，不等任何样本 |
| audioPlaying | W→A | 目标播放器已启动并确认播放策略可用。按用户原静音状态输出，禁止同时启用另一管线。device 仅确认网页已静默 |
| audioCommit | A→W | 回传实际 route 和 path，更新界面与快捷开关 |
| audioFailed | 双向 | 带 reason，清旧代资源；A 负责改路由。权限或 autoplay 拒绝优先恢复 device，并提示需要手势 |

事务总限 3 秒，旧代消息丢弃，同代重复无副作用。按钮用户手势内先尝试解锁，处理 [play() 的 Promise](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play)；不可把 inactive 轨的未完成 Promise 作为开始发送的前置条件。请求 device 时 A 无条件先停采集，网页断连时也不能等待 ACK 才恢复设备。仅 native 媒体故障且 nc.audio 打开、DC 可解码播放时用新代试一次 DC。权限/播放策略拒绝、没有可用 DC 或重试失败直接 device。已进入扩展的 DC 回退使用 NA2，在 [NA1](../../../shared/src/framing.ts) 的 12 字节头后附 uint32 BE audioEpoch，高半字节版本为 2，载荷从偏移 16 开始。两端从本 PC 首次 audioPrepare 起清除旧代队列，只在目标 path=dc 接收本代 NA2。拒绝旧 NA1、过期 NA2 和迟到 Promise，不得把 v2 发给旧端。

**回归序列**。已播 NA1 → negotiated 含 audio mid（继续原输出）→ 用户切 device，代 1 off（无 PCM 也完成）→ 切 car，代 2 native，注入编码失败 → 代 3 dc 成功 → 插入代 2 audioPlaying、迟到的播放 Promise、NA1 和代 1 NA2，均不得改变代 3。另测浏览器拒绝 play 后直接恢复设备出声。用例同时检查内录实例、扬声器实际输出和网页显示路由。

## 5. 音画同步的可验证边界

- M2/M3 原生视频配 DC 音频时，停止读取已关闭 Canvas 解码器的缓冲深度。焦点为原生视频时用最近有效的 `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`（秒换算为 ms）作为缓冲估计，叠加实测的解码/呈现校正，平滑后裁剪到播放器支持范围。分母为零、统计缺失时使用 M0 标定值。该估计本身不等于端到端延迟。
- M4 选定一个需要同步的主视频，在 SDP 协商时给它与 audio 使用同一 stream ID，其他视频各用独立 ID。核对实际 msid、RTCP 时钟映射与浏览器表现。音源是系统混音，无法保证一个音频同时与三部影片对齐；触控焦点不自动等于发声源。焦点变化不引发 SDP 风暴。M4 初期只在单主视频场景开放原生音频实验，多视频、主视频回 DC 或音画不达标时使用 DC 音频并重新测量。
- 统计真实同步偏差与长时漂移，不能将设置 jitterBufferTarget 当作证据。实际网页播放、路由切换、短提示音与音画验收见 [M4-01、M4-02](acceptance.md)。
