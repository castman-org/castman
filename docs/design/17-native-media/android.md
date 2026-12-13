# Android 采集、授权与按槽切换

本文以 `a1b54d8` 为基线，描述待实现的接口和故障分支。M0 记录现网，M1 验证连接，M2a 在受控测试版本先替换本机通信并跑通原有五条 DC，M2b 再接单屏原生视频。M3 验证三屏与反控，M4 接原生音频，M5 评估是否允许放量。配合[主设计](README.md)、[协议](protocol.md)、[网页实现](web.md)、[音频](audio.md)和[验收](acceptance.md)使用。

## 1. M2a 先收紧本机授权

普通 App 的前台服务持有会话、网络、WebRTC、EGL 和原生轨硬编。UID 2000 的守护进程创建虚拟屏、启动目标应用、执行受限反控、管理面板并保留 `dc` 编码器。它不解析远端 SDP 或直接接收网页命令。App 先验证当前配对、控制权与操作范围，再调用本机接口。

### 文件与职责

下表 Kotlin 路径相对 [android/app/src/main/java/com/niocast](../../../android/app/src/main/java/com/niocast)。在 [build.gradle.kts](../../../android/app/build.gradle.kts) 打开 `buildFeatures.aidl`，接口放入 `android/app/src/main/aidl/com/niocast/ipc/`。

| 修改点 | 实现边界 |
|---|---|
| [privilege/PrivilegeManager.kt](../../../android/app/src/main/java/com/niocast/privilege/PrivilegeManager.kt)、新增 `ipc/DaemonBootstrapProvider.kt` | 管理激活、版本握手和唯一守护进程。更新无线、USB 激活及退出检查。 |
| [service/NioCastSessionService.kt](../../../android/app/src/main/java/com/niocast/service/NioCastSessionService.kt)、新增 `ipc/DisplayHostClient.kt` | 每个 PC 打开一份本机租约，持有回调 Binder、超时和死亡通知。 |
| [daemon/DisplayHostDaemon.kt](../../../android/app/src/main/java/com/niocast/daemon/DisplayHostDaemon.kt)、[daemon/VirtualDisplaySession.kt](../../../android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt) | 将屏幕、任务与输出端分离。每槽独占一个输出端，允许在占位面、守护进程编码面和 App 采集面之间切换。 |
| [webrtc/WebRtcCastManager.kt](../../../android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt)、新增 `webrtc/StageRouteController.kt`、`webrtc/StageTextureSource.kt`、`webrtc/TrackingEncoderFactory.kt` | 分别管理 PC、路径事务、纹理采集、实际硬编占用与释放。 |

### 激活与授权顺序

1. 升级时先结束旧会话、恢复面板，由现有 ADB 激活通道核对旧守护进程的 UID、入口和 APK 路径，要求它正常退出。确认旧实例已退且旧端口已关闭，再启动新版。若身份不明、旧实例未退或 ADB 不可用，停止并提示重新激活。删除 `ensureDaemonAndConnect` 中允许以旧 Socket 代替新版本握手的逻辑。新版不监听 `127.0.0.1:39481`，不以端口可连判定激活成功。
2. 在 [AndroidManifest.xml](../../../android/app/src/main/AndroidManifest.xml) 单独注册 `${applicationId}.daemon.bootstrap`。此跨 UID Provider 只导出登记用 `call`，关闭 URI 授权，拒绝其余方法。App 在已授权激活或恢复时打开一次性限时登记窗口。守护进程用 [HiddenApi.getShellContext](../../../android/app/src/main/java/com/niocast/daemon/HiddenApi.kt) 请求登记，经 [Bundle.putBinder](https://developer.android.com/reference/android/os/Bundle#putBinder(java.lang.String,%20android.os.IBinder)) 提交 `IDisplayHost`。Provider 在 Binder 入口先查 [Binder.getCallingUid()](https://developer.android.com/reference/android/os/Binder#getCallingUid()) 为 2000，再消费登记窗口，核对版本、安装路径与接口版，拒绝并发替换。把 shell 视为已获信任的激活主体，UID 无法区分同属 shell 的进程。
3. 守护进程按目标 Android 用户解析 Provider 归属包、完整 UID、安装源 APK 路径和签名摘要，须与启动它的受信 APK 一致。只接受该 UID 发起的 `openSession(sessionId, callback)`，返回仅本 PC 有效的 `IStageSink` Binder。每次事务在切线程前复核调用 UID 和租约，App 回调同样校验 shell UID 与租约。双方用 [linkToDeath](https://developer.android.com/reference/android/os/IBinder#linkToDeath(android.os.IBinder.DeathRecipient,%20int)) 监控对端。激活缓存只作提示，进程更换后重新握手。
4. 经 Binder 交付 [ParcelFileDescriptor.createSocketPair()](https://developer.android.com/reference/android/os/ParcelFileDescriptor#createSocketPair()) 的写端。每次进入 `dc` 新建该槽专用视频管道，会话级音频和遥测另走独立管道。复用原 NC 帧解析，限制包长，拒绝槽位与类型不符的包。守护进程只写，App 只读，双方立即关闭多余副本。旧队列、读循环及异步发送任务捕获创建时的代号，切换即作废。控制、退出、输入与电源均走类型化 Binder，移除旧 TCP 命令分发入口。

桥接失败时禁止回到旧端口。线上开关只能让新桥运行 `dc`。如必须退回旧发行版，先撤销租约、关闭管道并退出新守护进程，再按签名和版本策略成套恢复兼容 APK 与守护进程，重新激活。两版禁止并存。

### 本机契约

`StageKey` 含每个 PC 的 `sessionId`、`stageId`（`stage-0` 至 `stage-2`）、内容代 `generation`、布局版 `layoutRevision`、路径代 `routeEpoch`。Android 分配，回调原样返回。接口草案中的 `key` 均为该结构。

| IStageSink 操作 | 约束与完成条件 |
|---|---|
| `openStage(key, requestId, target, geometry)` | 新建时校验目标属于已授权可启动应用或明确镜像，使用持续排空的占位面创建虚拟屏，启动任务并核对显示归属，成功进入已停放态。首次绑定无需再 park。失败清理本轮显示。 |
| `park(key, requestId)` | 校验合法下一代，取消旧手势，将原屏挂到占位面。回调报告实际 displayId 与旧输出摘除结果。 |
| `bindNative(key, requestId, in Surface, width, height, dpi)` | 只接受本代已停放状态下的有效面。核对尺寸范围、应用归属和显示句柄，返回实测几何。 |
| `bindDc(key, requestId, in ParcelFileDescriptor, config)` | 硬编名额已归还才创建 MediaCodec 并挂面，返回配置与就绪结果。 |
| `applyLayout(key, geometry)`、`setVisible(key, visible)`、`setDcQuality(key, caps)` | 几何变化在已停放态执行并回报实际尺寸和方向。可见性服从当前代。拒绝向 native 发送旧的编码参数。 |
| `setPanelPower(requestId, on)`、`setAudio(audioEpoch, mode, fd?)` | 会话级单写。按请求关联结果，仅在有权有效租约下修改，恢复面板和 off 始终允许本机释放。 |
| `commitStage(key)`、`cancel(key, requestId)` | App 收齐呈现确认后提交本机代号，成功才向 Web 发 `commit`。取消先撤销发布资格，随后回收本次分配。 |
| `input(key, event)`、`closeStage(key)`、`closeSession()` | 输入只对已提交代有效，由守护进程查真实 displayId。独立屏创建失败禁止向显示 0 注入。重复关闭幂等。 |

显式为旧 Web 与尚未切换的 DC 槽在 App 内部分配 StageKey。解析旧请求时由当前授权会话补齐，仅旧协议使用，实验槽绝不接受缺少版本的写入。旧渲染器无 presented ACK，旧路径按原有可用状态提交，不能借此满足原生验收。

Binder 线程只验参和入队，屏幕线程串行执行，异步回调携带 `requestId`、完整键和错误码。重复请求复用结果，冲突或过期请求释放随附句柄。超时后迟到的成功也要拆除其资源，禁止覆盖更新代。不得持槽锁跨进程等待。

主屏镜像必须显式选择。独立屏换应用时，守护进程先隔离旧输出，按目标 displayId 核对前台任务与启动结果，再授予新采集面。若 ROM 不能可靠查询任务归属，关闭原虚拟屏并在新屏上单独启动目标，另起内容代。仍不能排除旧画面时保持遮罩并终止该槽。路径回退不得绕过内容归属检查。

## 2. M2b 原生采集与时间

以下 API 按项目锁定的 [stream-webrtc-android 1.3.8 源码包](https://repo.maven.apache.org/maven2/io/getstream/stream-webrtc-android/1.3.8/stream-webrtc-android-1.3.8-sources.jar) 核对。运行时行为仍须实测。

- PC 串行执行器创建共享 `EglBase`，验证上下文为 EGL14，再为 `PeerConnectionFactory` 注入包装后的 `HardwareVideoEncoderFactory(eglBase.eglBaseContext, false, enableHigh)`。按实际协商和设备能力筛选 AVC，检查硬编、纹理输入、输出 SPS 和解码结果。原生路径由 WebRTC 控制速率，原 DC 的码率指令只作用于 `dc`。记录纹理绘制与可能的格式回读开销。
- 每个新采集面使用独立 `SurfaceTextureHelper.create(name, eglBase.eglBaseContext, true)` 和 GL 线程。依次调用 `setTextureSize`、`startListening`，等相同 Handler 的排队任务完成后再交付 `Surface(helper.surfaceTexture)`。App 保留 helper 和本地面，守护进程持有自己的面引用。通过 [VirtualDisplay.setSurface](https://developer.android.com/reference/android/hardware/display/VirtualDisplay#setSurface(android.view.Surface)) 挂载，保持原 displayId 与任务。只支持旧镜像 token 且无法安全换面的设备维持 `dc`。
- 通过 `createVideoSource(true, false)`、`createVideoTrack`、`sender.setTrack(track, false)` 绑定本槽，App 负责销毁 track。检查布尔返回值。通过同一采集序列调用 `onCapturerStarted(true)`、`onFrameCaptured` 和 `onCapturerStopped()`。helper 已对齐 RTC 时钟，source 不再二次对齐。原始采集时间留作诊断，补帧使用 `TimestampAligner.getRtcTimeNanos()`，同槽送帧时间严格递增，避免同毫秒重复。
- helper 同时只允许一张纹理在途。回调同步借用时不手动释放原帧。跨线程先 `retain()`，仅留最新候选，替换、异常和送完均配对 `release()`。GL 线程禁止等待 Binder、网络或编码器退出。重设时间戳创建新 `VideoFrame` 时为新对象单独持有一个 buffer 引用。

## 3. 按槽切换和首帧恢复

1. Android 发 `session.media` v1 的 `prepare`，等 Web 遮罩、清空旧画面并冻结输入后回 `prepared`。从发起到发出 `bound` 共 3 秒。此时撤销旧输出权限，取消在途触控，停止旧帧入队。先给原虚拟屏挂可消费的临时 ImageReader，成功后再拆旧面。挂载失败且旧面仍有效时保留旧资源，按协议重新确认路径。禁止无条件置空面导致应用重启。
2. 退出 `dc` 时停止 drain、清旧队列、关闭该代管道并释放 MediaCodec。退出 `native` 时停止监听，停止采集，停发并解绑 sender，释放 track、source、双方各自的 [Surface](https://developer.android.com/reference/android/view/Surface#release()) 引用及 helper。共享 EGL 最后释放。每槽同一时刻最多占一份硬编，切换期间暂不启动另一槽的新编码器。
3. `setTrack(null, false)` 成功不能证明硬编已释放。工厂包装器仅转发原始帧及编码回调，记录实例的 `initEncode`、`release` 结果。以共享 EGL 下首个输入纹理 ID 和登记代号核对槽位（业务和标记 helper 均登记，处理纹理 ID 复用与未收到首帧就销毁的实例），禁止凭工厂创建顺序猜测。无法确认归属、释放超时或返回非 OK 时隔离该名额，停止该槽并报告故障。若 SDK 常驻硬编使单槽回退无法成立，M2 不通过。
4. 挂好目标面、确认任务与几何、就绪后释放占位面并发 `bound`。从此至收到同代 `presented` 共 3 秒。新 `dc` 只接本代专用管道，按协议发送带 `routeEpoch` 的 NV v2 配置和 IDR。新 `native` 在 `bound` 携带 16 位小写十六进制 `frameToken`。临时 EGL 绘制器每 100 ms 向独立 helper 提交[标记图](web.md)，与业务帧使用同一 VideoSource、同尺寸 OES 纹理。等同代 `markerSeen` 后停止标记，清空待送标记，再放行新采集面上的有效业务帧。
5. 本代已见真实纹理且画面静止时，在 markerSeen 后按新时间线放第一帧，再隔 100 ms 用 `forceFrame()` 补交，未确认时最多再补两次，确保网页有机会连续呈现两张业务帧。未收到首个真实纹理、任务未确认、旧应用或旧布局缓存均不得补交。只有同代 `presented` 才能发 `commit` 并解禁输入。已知失败立即处理，原生失败一次用新路径代重走 `dc`，同槽本 PC 不自动重试。若控制失联或旧硬编未释放，保持遮罩并明确报错。

新面等待标记期间正常消费并释放采集回调，保存本代是否已有有效纹理的状态，不能一直 retain 阻塞后续更新。若首帧仅产生一次，用当前 helper 重新提交该代纹理。标记与业务 helper 各有 GL 线程，必须汇入同一串行采集队列，在最终交付点检查代次与标记阶段并安排时戳，避免交错送帧。

运行期静态不按固定空闲时间关轨。收到刷新请求时只补交当前有效纹理，单列真实帧与重复帧计数。收到触控后分别检查目标应用、真实采集、编码输出、发送和呈现。补帧不能用来证明冻结的应用已恢复。

## 4. 电源与交付检查

保持服务电源事件、守护进程面板状态和目标应用运行状态分离。物理熄屏沿用已获授权的偏好，确认设备处于交互态，取得有期限的唤醒锁后执行，只有成功应答才标记生效。它不提供锁屏保护。真锁屏尊重用户电源键，不主动解锁。部分面板失败立即回滚并禁用该能力。本机租约初值 15 秒，由持有活动控制权的前台服务每 5 秒调用一次 renew，计时使用 elapsedRealtime。租约不依赖公网；超时或 Binder 死亡立即终止。接管、末槽关闭、租约失效或 App 死亡时取消输入，恢复本会话关闭的面板，释放锁、屏幕和临时资源，保留既有省电设定。守护进程被强杀时无法依赖 shutdown hook，App 检测死亡后尝试重新激活并恢复，失败提示用物理键恢复，禁止继续自动熄屏。

单测覆盖非授权 UID、重复登记、过期回调、乱序切换、计时边界、引用归零和重复关闭。M2a 在真机分别拒绝错误用户、旧守护进程和失效租约，验证 socketPair EOF 与对端死亡。M2b 至 M3 按 ROM、系统构建号和 SDK 版本记录跨 UID 挂面、EGL、首帧标记、静态恢复、硬编归还及三屏上限，升级后重测。用 `dumpsys display`、`media.codec`、`power` 与实际画面交叉核验。权限桥失败停止本地服务，媒体能力失败仅降级受影响槽，面板能力失败保持亮屏。未取得证据的能力不得计入 M5 白名单。
