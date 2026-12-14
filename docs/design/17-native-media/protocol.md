# 会话、媒体协商与单槽切换协议 v1

[开发入口](README.md) · [Android 生命周期](android.md) · [Web 呈现和输入](web.md) · [音频](audio.md) · [测试向量](vectors.json)

以下字段、时间和状态是待实现合同。A 指 Android，W 指 Web。保留 [共享协议](../../../shared/src/protocol.ts) 与 [Kotlin 镜像](../../../android/app/src/main/java/org/castman/protocol/CastmanProtocol.kt)，分别新增 `mediaProtocol.ts` 与 `MediaProtocol.kt`，提供有运行时校验的编解码器。现有房间、鉴权、Worker 消息不变。拒绝经 WS 或外层 `session.lanSignal` 传来的媒体扩展命令。

## 1. 分开管理四类状态

| 状态持有者 | 标识及状态 | 不变量 |
|---|---|---|
| 原有配对与会话服务 | 房间、pairEpoch、当前受权 Web | 保存的配对不自动授权所有设备操作。撤销、接管、停止先取消输入和输出，再清对象 |
| TransportSession | A 每个 PC 生成随机 UUID `sessionId`。NEW → CONNECTING → READY → RECOVERING / CLOSED | 同 PC 的 ICE restart 不换 sessionId。重建 PC 必换。旧回调即使与新对象同名也无效 |
| NegotiationCoordinator | `purpose = bootstrap / media / restart`，一次一个事务。现有 negotiationId 用于首连及 restart。媒体升级独占 `txId` UUID | A 唯一 offerer。全部创建/应用描述、增轨、轨道绑定、候选、回滚串行排队。回调验 PC 引用、代次和当前事务 |
| StageController × 3 | `stageId` 固定为 stage-0、stage-1、stage-2。CLOSED → OPENING → SWITCHING → LIVE ↔ HIDDEN，失败进 ERROR | PC 已连、媒体已协商、具体窗口能看能点，分别判定。单槽失败不能调用全局 close |

A 是槽状态唯一写入方。W 发已有 `surface.*` 意图，A 串行分配以下正整数，均从 1 开始，uint32，禁止回绕复用。耗尽前结束本 PC。建议 Kotlin 用 Long，TS 不做有符号位移。

- `generation` 在开新内容、重开、重启应用或重建虚拟屏时递增。关槽时立即废弃当前代，计数器不清零。
- `layoutRevision` 在该槽坐标系、显示方向或有效映射变化时递增。纯 CSS 移动未改变映射时只需取消手势和重算 DOM 矩形。涉及设备几何变化的布局也走切换事务。
- `routeEpoch` 每次需要隔离媒体时递增，包括同路径换应用、尺寸切换、遮挡后重绑、失败重试及回退。每槽在整个 PC 内单调，换内容也不归零。W 以完整五元组 `sessionId + stageId + generation + layoutRevision + routeEpoch` 关联帧、超时、输入及 ACK。别复用房间号、MID、浏览器列序或 daemon displayId 作代次。
- 每个槽同时仅一个切换。高优先级顺序为终止/撤权、关闭、内容变更、布局变更、质量调整。布局合并到最新一次，失效任务只可释放自己拥有的资源。关槽无新媒体时 A 发 `closed`，带被废弃的五元组。W 本地关闭立即清画面且记录 tombstone，同代迟到的 commit 无效。

## 2. 初始连接与旧端互通

1. 首次协商走原 WS。沿用 Unified Plan、MAXBUNDLE、RTCP mux、热点 host 过滤、ICE-TCP 兜底和原有五条 DC。**不提前建收发器**。五条 DC 仍共享一个 `m=application`。保留 [webrtc.ts](../../../web/src/core/webrtc.ts) 的蔚来预筛和获胜 PC，非蔚来不预筛。初期两类浏览器统一两阶段，等基础路径可靠后再评估普通浏览器一次协商。
2. 首次 READY 保留 `checkChannelsReady` 及现有 LAN 能力通知，条件含 control 与 video.0 打开。新代码拆 `transportAlive`（有效 PC、ICE 和 control）、`fallbackAvailable(stage)`（本槽 DC 打开且可解码）及 `renderReady(stage)`。升轨期间不清 `answerSent`、已有窗口、遥测或配对。已升级后 video.0 意外关闭只使对应回退不可用，其他健康轨继续。M1 前后都有回归测试。
3. A 仅在实验允许时从 `nc.control` 发 hello。W 初始化 PC 时即安装 track、mute/unmute、ended 处理，确认实际 PC 仍为当前对象后回 caps。能力等待上限 1500 ms，超时、旧端、强制 dc、版本不交集、无回退能力均保持原 DC，迟到不自动开启。既有应用列表和开槽无需等待。未升级时保持 NV1 / NA1。
4. 新协议仅由 A 在新 PC 上发起。旧 APK 不发 hello，新 Web 绝不主动发送新增命令，避免旧服务 `else -> forwardControlToDaemon`。新 APK 在 `CastmanSessionService.onControlMessage` 明确消费、校验该命令，未知或非法命令不得透传 shell。所有旧端路径也受本地授权约束。

### 公共信封

可靠有序 `nc.control`，一条 UTF-8 JSON 对象一条消息，平铺字段。下面示例表示新 App 允许实验、Web 请求单槽的交集。响应中的 sessionId 必须匹配。

```json
{"cmd":"session.media","v":1,"op":"hello","sessionId":"f3f6b678-30c0-44e0-a894-9721f79ed511","videoSlots":1,"nativeAudio":false,"unreliableMove":false,"nv2":true}
```

```json
{"cmd":"session.media","v":1,"op":"caps","sessionId":"f3f6b678-30c0-44e0-a894-9721f79ed511","preference":"native","videoSlots":1,"nativeAudio":false,"unreliableMove":false,"nv2":true,"markerV1":true,"rvfc":true,"h264":["42e01f","640c1f"]}
```

- 必选公共字段 `cmd, v, op, sessionId`。版本仅 1。所有布尔值严格布尔，视频槽位数 0..3，`preference` 为 dc/native/auto。h264 是接收端可报告的 profile-level-id 列表，最多 32 项，未知传 []，只作提示。最终以 SDP、真机出图为准。实验要求 NV2、markerV1 均可用。M1/M2 仅 stage-0，M3 扩至交集槽数。M4 的 nativeAudio 同时声明音频路由事务与 NA2 能力，另需手机单独授权与可用 ADM。
- 本节 session.media 单消息 UTF-8 最大 32 KiB，同时服从更小的实际 SCTP 限制。超限则放弃该次升级，禁止拆开应用半份 SDP。sdp 最多 24 KiB、mid 最多 32 个可见 ASCII 字符，枚举严格校验，丢弃未知 op；可忽略同版本无关可选字段。解析前限长，日志只存枚举、长度和截短的本地关联标识。可靠发送检查返回值及异常，避免图标/通知大包阻塞握手，积压时暂停非关键批量发送。失败走对应事务超时/终止路径。
- 从 Web 进入 Android 的键、触控、布局、音频及通知命令单独做类型、范围、权限与当前会话校验。旧版只能走旧状态机，不能通过伪造扩展字段越过媒体事务。
- 路由生效后 `input.*`、`slot.visibility`、`stream.quality` 的逐槽指令及 `surface.*` 修改必须引用当前五元组。首次没有键的 `surface.open` 只允许空槽；已打开槽的换应用、布局和关闭携原键，由 A 决定新键。A 对已分配的事务使用 prepare 的新键，准备期间只接收新键的关闭/撤销和可见性，W 合并其他变更待 commit 再发。纯旧槽的无键请求不能落入已切换的槽。开槽失败且未分配路径前由原错误通道报告，分配键后失败返回 failed 或 closed。
- 示例时间线见向量。W 在 commit 后方可发新键输入，A 对发起新 prepare 前已经在途的旧输入也必须重新验键，不允许把旧输入自动翻译成新键。

## 3. 媒体升级事务

```mermaid
sequenceDiagram
    participant A as Android
    participant W as Web
    A->>W: hello
    W->>A: caps
    Note over A,W: DC 仍在服务，只有一份未完成的 SDP
    A->>A: addTransceiver / createOffer / setLocalDescription
    A->>W: offer + txId + bindings
    W->>W: setRemoteDescription / createAnswer / setLocalDescription
    W->>A: answer + txId
    A->>A: setRemoteDescription / validate
    A->>W: negotiated + accepted bindings
    Note over A,W: 到此还未切换任何业务画面
```

所有 op 仍用上述信封。offer/answer 直接带非空 `sdp` 字符串，类型由 op 决定。媒体升级禁止调用 `startOffer(false)`（会关 PC）、`requestNegotiation(false)`、原 `handleSignal` 的首轮去重分支或 `LAN_SIGNAL` 的 ICE restart 处理。保留这些入口的现有用途，仅让它们同样排队。跨端 API 对照见 [1.3.8 源码包](https://repo.maven.apache.org/maven2/io/getstream/stream-webrtc-android/1.3.8/stream-webrtc-android-1.3.8-sources.jar)、[JSEP](https://www.rfc-editor.org/rfc/rfc9429.html) 和 [WebRTC 信令状态](https://www.w3.org/TR/webrtc/#rtcsignalingstate)。

| op | 方向 | 除公共字段外 | 行为 |
|---|---|---|---|
| offer | A→W | txId, sdp, bindings, unreliableMove | 仅 stable 且 caps 通过。bindings 为映射数组，最多 3 video + 1 audio。unreliableMove 仅在两端已同意时为 true |
| answer | W→A | txId, sdp | 已设本地 answer 才发送，不能提前回成功 |
| negotiated | A→W | txId, bindings, unreliableMove | 仅包含实际被接受的映射子集。空数组则不切换 |
| abort | 双向 | txId, reason | 本事务终止。失败方与对端分别核对信令状态，保留可用 DC |
| failed | 双向 | 五元组, reason | 槽级错误，不影响其他槽。A 决定下一步 |

```json
[
  {"kind":"video","stageId":"stage-0","mid":"1"},
  {"kind":"video","stageId":"stage-1","mid":"2"},
  {"kind":"video","stageId":"stage-2","mid":"3"},
  {"kind":"audio","mid":"4"}
]
```

**附加 DC**。unreliableMove 不影响带五元组的可靠输入。M2 起凡已执行 prepare 的业务槽都使用版本化输入。M3 在 hello、caps、offer、negotiated 增加独立布尔 telemetryDc；缺省 false。unreliableMove 与 telemetryDc 各自取双方交集。A 发送 negotiated 后通过现有 SCTP 新建对应的 nc.input、nc.telemetry（in-band DCEP，ordered=false，maxRetransmits=0）。DCEP 与 control 跨流无顺序保证。W 先隔离早到通道，获 negotiated 且通道 open 后才读写，仅接受已协商且唯一的对应标签；未打开、关闭或创建失败均继续 nc.control。禁止因可选 DC 关闭而断开 PC。

**产生映射**。在 [WebRtcCastManager.kt](../../../android/app/src/main/java/org/castman/webrtc/WebRtcCastManager.kt) 的 factory 初始化时安装硬编工厂。A 按阶段、能力和资源上限，对每个槽用 `addTransceiver(MediaType.MEDIA_TYPE_VIDEO, RtpTransceiverInit(SEND_ONLY, streamIds))` 先建无采集源 sender。M4 可同轮加入音频。不要靠 `addTrack` 自动选槽。取 SDK sender capabilities 与已验证的硬编 H.264 交集设置 codec preferences，保留兼容 RTX 等反馈能力，验证实际协商的 packetization-mode、profile、level 和编码输出。不要伪造 SDP。空 sender 在目标版本不能工作时，M1 验证无采集的真实 VideoTrack 变体，不可用则 DC。

**应用映射**。A 不请求 iceRestart，setLocal 成功后按真实 `getMid()` 绑定，检查无 null、冲突、重复 stage、错类型、application 被替换或 ICE 凭据变化。W 先存待定映射，再 setRemote，`ontrack` 只缓存。用 `getTransceivers()` 按 mid 补齐，不能用事件顺序、streams[0]、track.id 或 m 行下标猜槽。校验当前方向允许 W 接收、媒体段未拒绝、BUNDLE 含对应 mid 且已有 application 可用。A setRemote 成功后再次校验，只有双方映射都接受才进入可绑定态。未接受的槽保持 DC。后续在已协商的 sender 上 setTrack；改变已协商范围或切换 codec 不能靠 setTrack 强行绕过，超出时回 DC。1.3.8 中 getTransceivers() / getSenders() 会 dispose 前一次各自返回的对象。PC 操作集中在同一队列，持久映射只存 MID 等值，每次刷新统一更新引用，禁止 UI 或遥测独立查询并使业务对象失效。

**ICE 与竞争**。保留原 host 过滤，包括 SDP 内候选。媒体升级在原 BUNDLE 传输上进行，禁止重建 PC、重置既有候选队列或重新预筛。连续收集沿用已有 ICE generation 和候选通道，按 ufrag、MID 和原 negotiationId 排队，不能把媒体 txId 当作 ICE 代次。候选属于尚未安装的 MID 时有界暂存，过期丢弃。比较升轨前后两端实际选中 candidate pair 的协议、端口、ICE generation，凭据只做内存比较。切网时优先恢复连接，取消未提交的切换，等 SDP 回 stable 后再执行已合并的 restart。已升轨 PC 做真实 restart 时允许带既有媒体段，仍与带内升级区分。新 PC 从纯 DC 重新开始。

**事务失败**。每 PC 首选仅一轮媒体升级，5 秒总期限，协商成功后不再为开关窗口增删 m 行。相同 txId 相同内容重复 offer 回缓存 answer，重复 answer/negotiated 不重复应用，同 ID 不同内容拒绝。错误或超时停止绑定，撤销实验意图，丢弃迟到回调。尚未应用 SDP 时可直接结束，`have-local-offer` 或 `have-remote-offer` 仅在 SDK/浏览器验证支持时对相应 pending 描述 rollback。若一端已 stable 应优先重送已缓存的同一 answer 完成一致收敛，不可假定两端都能撤销。缺乏收敛证据时保留健康的旧 DC，标记禁止再协商；若随后必须重连，按原信令能力明确重建纯 DC。离线无法重建时提示恢复信令。禁止循环重试或自动切公网中继。

## 4. 单槽切换事务

`negotiated` 只是赋予按槽升级的资格。M1 在专用测试接收器执行合成源事务。probe=true 创建一份独立状态机，后续消息通过该 PC 独占的测试 stageId + routeEpoch 关联。M1 仅合成轨参与本协议，实际 DC 始终走旧协议。下表中冻结、清屏、绑定、提交、关闭和故障回退均只作用于该测试对象，绝不修改业务 DC 或真实输入。M2 及以后拒绝 probe=true。M2 起每槽首次 prepare 前继续服务现有 DC，进入事务后两端始终执行代次协议，包括后续回退。未参与槽保持原有 NV1。所有下列消息带五元组，附加字段如下。

| op | 方向 | 附加字段 | 发送前条件 |
|---|---|---|---|
| prepare | A→W | path = native / dc，probe 布尔 | 目标可用，A 停收本槽旧输入，预留新 routeEpoch。probe 仅 M1 测试允许 |
| prepared | W→A | 无 | W 已取消手势、隔离旧回调、清旧画面、遮住目标并准备离屏渲染 |
| bound | A→W | path, width, height，native 另带 mid, frameToken | 旧输出释放，目标 Surface 和新源就绪。宽高为正整数、协商范围内的显示像素；先发 bound，后送画面 |
| markerSeen | W→A | frameToken | native 首个合格标记与本次 token 一致。A 复核后停止标记，允许放行新代业务帧 |
| presented | W→A | path | 已满足 [Web 首帧判据](web.md)，帧已在遮罩下提交渲染，仍禁止输入 |
| commit | A→W | path | A 核对完整代次、路径与状态，提交。W 收到后才显示、恢复输入与自动息屏资格 |
| closed | A→W | 无 | A 关闭本槽，W 清理本代渲染与事件，无需 SDP |

- A 每次 native bound 新生成 16 位小写十六进制 frameToken。该标记是用于验证同 MID 旧帧隔离的**实验假设**，须先通过 M1，不提供身份认证。合成标记与旧代像素一律不得展示或落盘。没有可靠识别能力则不切 native。W 只有同时支持 markerV1 与 rvfc 才能接受 native 视频。标记之后旧纹理仍可能来自 Android 侧，必须同时满足 [新源约束](android.md)。首次静止有效帧按 [Web 规定](web.md) 以递增采集时间再次提交，等不到新代源时不可复用旧代图。
- A 单调计时，prepare 发出到 bound 发出最多 3 秒，bound 发出到收到 presented 再给 3 秒，marker 包含在内。初次应用启动可先单独进入 OPENING，记录用户端总时长，不把启动慢伪装成媒体达标。W 收到 prepare 后 7 秒仍未 commit 时保持遮罩、报告 failed，不擅自解锁。重发消息不重置计时。早于 bound 的数据丢弃，DC 请求新 IDR，native 重复标记。失效的回调必须先验五元组及对象引用。
- 仅接受当前预期 op。重复 prepare/bound/presented 在状态允许时重放已缓存 ACK 或 commit，不重建资源。更高代 prepare 抢占旧事务，低代、错槽、错 token、未协商 mid 无效。任一可靠发送失败即记失败。一次 native 失败熔断本槽本 PC，能安全释放旧资源时 A 用更高 routeEpoch 发 prepare(dc)；没有可用 DC、回退失败或资源仍被占用，停本槽、报原因，保留其他槽。无需等待故障超时才可响应明确错误。
- 只要本槽已进入 prepare，回退时就在 `nc.video.N` 用 NV2。沿用 [NV1 布局](../../../shared/src/framing.ts)，仅版本高半字节改为 2，在偏移 16 增加 uint32 BE routeEpoch，载荷从偏移 20 开始。每片必带，先校验 channel 对应 slot、版本、代次，再重组。换代清 assembler、decoder、SPS 与渲染队列，等本代完整配置和 IDR。扩展解析与编码不改全局 WIRE_VERSION，不影响 NA1。旧端或未参与槽绝不能收到 NV2。音频扩展另见 [M4](audio.md)。
- 失败码统一枚举 `unsupported, timeout, bad_state, bad_mapping, sdp_rejected, transport_changed, capture_failed, encoder_busy, decoder_failed, marker_failed, play_blocked, permission_denied, channel_closed`。记录阶段和资源归属，未知码按 unsupported，禁止日志回显输入文本。没有用户操作的自然静止不触发超时恢复。

### 实现前先写测试

[向量文件](vectors.json) 用于双端 golden tests。对每条消息做严格解析再序列化，比较 JSON 语义。每个 cases[] 独立重置，从已协商、可切换开始。事件格式为 [虚拟毫秒, 发送方, 字段, 接收方预期动作]。先填公共信封与顶层 sessionId，再合并 case.key，最后用事件字段覆盖。clock 只推进假时钟，不上网。时间恰好到期限先执行超时。测试桩在预期 ACK 前模拟底层释放、呈现等事件。nv2 的 payloadHex 仅测试字节封装，不是可播放测试片。另覆盖媒体 Answer 与 restart 竞争，pending rollback 失败、候选晚到、拒绝单个 m 段、通道关闭、切应用与同尺寸旧帧、重复 commit、NV2 残片跨代、旧版 NV1/NA1 字节一致。模拟只能验证状态机，目标环境测试见 [验收表](acceptance.md)。
