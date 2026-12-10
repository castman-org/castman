# 国内公网穿透与中继方案调研报告（Item 13 / R4）

> **调研对象**：`android-screen-cast`（NIO Cast）公网车机投屏系统的中国大陆公网穿透、媒体中继与信令加速方案  
> **受众**：项目核心开发者（架构演进与部署决策参考）  
> **调研时间**：2026 年 12 月（外部云厂商定价与免费额度口径以官网实时页面为准）

---

## 1. 核心结论（TL;DR）

**一句话结论**：当前 `android-screen-cast` 在中国大陆公网环境下（车机热点 AP 隔离或双端 4G/5G 对称 NAT 触发 `relay` 中继）的性能瓶颈**核心在跨海媒体中继面（Cloudflare Realtime TURN），而非信令/页面控制面**。更重要的是，项目后端 `worker/src/turn.ts` **已经原生实现了多 URL 逗号分隔的 `CUSTOM_TURN_URL` + coturn HMAC-SHA1 动态凭据（`CUSTOM_TURN_SECRET`）与 `hybrid-turn` 优先调度机制**——因此，当前最高性价比且立即可落地的最优解是：

> **保留现有 Cloudflare Workers / Durable Objects 控制面 + 在中国大陆 BGP 云主机自建 `coturn` 承接媒体中继（启用 `hybrid-turn`，自动以 Cloudflare Realtime TURN 为故障与 443 防火墙兜底）**。

该方案**无需修改任何业务代码**（仅需配置 `coturn` 并执行 2 条 `wrangler secret put`），即可将公网 TURN 往返延迟（RTT）从跨境典型 80–250 ms+ 降至国内 BGP 典型 15–45 ms，显著规避本项目低容错视频管线在晚高峰跨境丢包下触发的 1.2–2.0 秒画面定格；同时国内云公网流量**仅计出方向**，2.0 Mbps 投屏每小时仅消耗 `0.90 GB`，搭配阿里云/腾讯云 200M 峰值不限流量轻量服务器可将个人月成本压至 **¥3–45/月**。

相比之下，国内商业 RTC PaaS（TRTC / 声网 / 阿里云 ARTC / ZEGO）不单独售卖标准 RFC 5766/8656 TURN 且需要重写整套自定义 DataChannel + WebCodecs 多屏架构；国际托管 TURN（Twilio / Metered.ca / LiveKit Cloud）无中国大陆 PoP 且单价偏高；异地组网工具（Tailscale / EasyTier / ZeroTier）依赖 OS 级 TUN 虚拟网卡，与**「车机纯内置浏览器免装客户端」**硬约束互斥；FRP / SakuraFrp 无法代理 WebRTC 动态 UDP 端口分配，性价比与延迟均劣于同规格 VPS 直接部署 `coturn`。

### 速查选型决策表

| 使用规模与场景 | 推荐架构组合 | 预估月成本 | 代码改造量 | 预期公网 TURN RTT（工程估算） | ICP 备案要求 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **个人自用**（1–3 辆车，40–100 GB/月） | **Cloudflare Workers/DO（控制面）+ 国内阿里云/腾讯云 200M 轻量云自建 `coturn`（媒体面，`hybrid-turn`）** | **¥3–45 / 月**（新客年付低至 ¥38–68/年） | **零代码改动**（仅部署 `coturn` + 配置 Worker Secrets） | **15–45 ms**（较跨境 80–250 ms+ 大幅下降） | **无需备案**（仅开 `3478/udp,tcp` + `5349/tcp`，443 兜底交由 CF TURN） |
| **个人零运维极限省钱** | 沿用现有 **Cloudflare Realtime TURN**（1,000 GB/月免费）+ `ACCESS_PASSCODE` | **¥0 / 月** | **零改动** | 80–250 ms+（晚高峰易丢包定格） | 无需备案 |
| **车友群 / 小规模内测**（10–100 人，5–20 并发，0.5–2 TB/月） | **华东 + 华南（+ 华北）2–3 台 BGP ECS/轻量 `coturn` + GeoDNS（或 Worker 按区路由）+ EdgeOne / ESA 加速前端与信令** | **¥300–1,500 / 月**（按量共享流量包 ~¥0.74/GB 或多台不限流节点） | **低–中**（可选 Worker 地域调度 + 释放 ABR `relay` 1.8 Mbps 封顶） | **15–35 ms**（三网就近接入 + 首屏/信令毫秒级） | **需要 ICP 备案**（使用国内 EdgeOne / ESA / 443 端口时） |
| **大规模商业化**（1,000+ 并发） | **路径 A（保架构）**：多云 BGP ECS + 95 计费共享带宽自建多活 `coturn` 集群 + 国内信令集群；<br>**路径 B（极致弱网对抗）**：全链路重构接入 TRTC / Agora / ARTC / ZEGO（谈 3–5 折阶梯价） | 万级–十万级 / 月（视并发与阶梯折扣） | **高**（集群运维监控 或 Android+Web SDK 全量重构） | **10–30 ms**（含多线容灾 / 商业抗 30%+ 丢包） | **必须 ICP 备案**（商用主体还需对应资质） |

---

## 2. 基于本项目代码的现状基线

### 2.1 双平面解耦拓扑（控制面 vs. 媒体面）

`android-screen-cast` 的网络通信天然划分为**控制面 / 静态托管平面**与**媒体面（WebRTC 数据传输平面）**，二者在代码中已做强解耦：

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│  控制面 & 静态托管平面（流量极小：< 2 MB/会话，已由 sw.js + IceCache 强缓存）      │
│                                                                             │
│  [车机内置浏览器 SPA] ──HTTPS/WSS──► Cloudflare Workers (nio-cast.wnli.cc)   │
│    • web/public/sw.js (App-Shell 缓存)  • ASSETS 托管 SPA / KV 分发 APK      │
│    • web/src/core/iceCache.ts (4h缓存)  • SIGNALING_ROOM DO (locationHint:  │
│  [Android 手机端]    ──HTTPS/WSS──►       "apac", WebSocket Hibernation)    │
│    • EdgeSignalingClient.kt (4h缓存)    • PAIRING_GRANT DO (6位配对码)       │
│                                         • /api/ice-servers (worker/src/turn) │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                  仅交换 SDP / ICE 候选与 TURN 临时凭据（建连后可容忍信令瞬断）
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  媒体面（占 >99% 公网流量，直接决定延迟、码率上限与画面是否定格）                 │
│                                                                             │
│  优先级 1 [host]  手机 ◄─────── LAN UDP 直连 (<5ms, Auto 4.0Mbps) ──────► 车机│
│  优先级 2 [srflx] 手机 ◄── 国内 STUN 打洞 (miwifi/bilibili/qq, 2.6Mbps) ─► 车机│
│  优先级 3 [relay] 手机 ◄── TURN 中继（热点 AP 隔离 / 蜂窝对称 NAT 必走） ──► 车机│
│                            ├─ ① 优先：CUSTOM_TURN_URL (国内自建 coturn)       │
│                            └─ ② 兜底：Cloudflare Realtime TURN (跨境)         │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 精确代码基线清单

以下基线均直接核对自仓库当前源码：

1. **已原生预埋 `hybrid-turn` 与 coturn HMAC-SHA1 接口（零代码接入国内 TURN 的核心依据）**：
   - **关键常量**：`worker/src/turn.ts:8-9` 定义 `DEFAULT_TURN_TTL_SECONDS = 21_600`（6 小时）和 `CLOUDFLARE_TURN_TIMEOUT_MS = 6_000`（上游 Cloudflare TURN API 请求超时 6 秒）。
   - **多 URL 逗号解析**：`parseUrlList()`（`worker/src/turn.ts:38-44`）按逗号 `,` 分割 `CUSTOM_TURN_URL` 和 `CUSTOM_STUN_URLS`，因此 **`CUSTOM_TURN_URL` 已原生支持逗号分隔下发多协议/多节点 URL**（如 `turn:...:3478?transport=udp,turn:...:3478?transport=tcp,turns:...:5349?transport=tcp`）。`mergeStunAndTurnEntries()`（`worker/src/turn.ts:107-135`）会将 `stun:`/`stuns:` 归并去重放入 `iceServers[0]`，并将非 STUN 的 `turn:`/`turns:` 原样按优先级保留在后续条目中。单元测试 `worker/test/turn.test.ts:74-110, 144-154` 已覆盖 `turn:` + `turns:` 混写及 `hybrid-turn` 排序断言。
   - **coturn 兼容 HMAC-SHA1 动态凭据**：`generateHmacTurnCredentials()`（`worker/src/turn.ts:75-99`）构造 `username = "${expiryEpoch}:${safeId}"`（清理非法字符并截断至 48 字符）及 `credential = base64(HMAC-SHA1(secret, username))`，与 `coturn` 的 `use-auth-secret` + `static-auth-secret` 完全一致（测试见 `worker/test/turn.test.ts:112-128`）。未设 `CUSTOM_TURN_SECRET` 时则回退至静态 `CUSTOM_TURN_USERNAME` / `CUSTOM_TURN_CREDENTIAL`（`worker/src/turn.ts:239-249`）。
   - **`hybrid-turn` 优先排序与自动降级**：`resolveIceServers()`（`worker/src/turn.ts:208-299`）按如下四级返回：
     1. 同时配置 `CUSTOM_TURN_URL` 与 Cloudflare TURN（`TURN_KEY_ID` + `TURN_KEY_API_TOKEN`）→ 返回 `provider: "hybrid-turn"`，**`customTurnEntry` 排在 `cfEntries` 之前**（`worker/src/turn.ts:264-274`），客户端 ICE 并行收集两端 relay 候选并自动择优最低 RTT 路径，Cloudflare TURN 自动充当宕机或严格 443 防火墙时的兜底；
     2. 仅配置 `CUSTOM_TURN_URL` → `provider: "custom-turn"`（`:276-283`）；
     3. 仅配置 Cloudflare TURN → `provider: "cloudflare-turn"`（`:285-292`）；
     4. 均未配置或均异常 → `provider: "stun-only"`，回退国内 STUN + Cloudflare STUN（`:294-298`）。
   - **防盗刷口令鉴权**：`verifyPasscode()`（`worker/src/turn.ts:14-36`）使用 Web Crypto `SHA-256` + 常量时间异或校验 `ACCESS_PASSCODE`，在 `worker/src/index.ts:100-112` 统一保护所有 `/api/*` 与 `/ws/*` 路由（`/api/health`、`/api/app/latest`、`/download/*.apk` 除外）。环境变量完整定义见 `worker/src/env.ts:9-16` 与 `worker/.dev.vars.example:4-20`。
   - **细节提示**：在 `hybrid-turn` 模式下，`resolveIceServers()` 仍会 `await fetchCloudflareTurnEntries()`（`worker/src/turn.ts:254-262`），由于 Worker 运行在 Cloudflare 边缘内部，正常开销极低；即便上游偶发超时（上限 6 s），两端 `IceServerCache` 均在进房时后台预取，不会阻塞用户点击「开始投屏」。

2. **边缘信令、静态托管与国内可达 STUN 基线**：
   - **Worker & Durable Objects**：`worker/wrangler.jsonc:6-47` 绑定自定义域名 `nio-cast.wnli.cc`，单 Worker 同时托管静态 SPA（`env.ASSETS`，`run_worker_first: ["/api/*", "/ws/*", "/download/*"]`）、APK KV 分发（`APK_RELEASES`）以及两个 SQLite DO（`SIGNALING_ROOM`、`PAIRING_GRANT`）。`worker/src/index.ts:14, 152, 193, 239, 253, 282` 统一传入 `DO_LOCATION_HINT = { locationHint: "apac" }` 将状态尽量调度到亚太节点。`SignalingRoom`（`worker/src/signaling-room.ts:103-235`）使用 WebSocket Hibernation API（`acceptWebSocket` / `serializeAttachment`，`:149-150`）透传 `signal` 与 `cmd`。
   - **国内优先 STUN（已剔除国内不可达的 Google STUN）**：`shared/src/protocol.ts:68-73` 与 `android/app/src/main/java/com/niocast/webrtc/WebRtcSessionPolicy.kt:25-30` 一致配置：
     1. `stun:stun.miwifi.com:3478`
     2. `stun:stun.chat.bilibili.com:3478`
     3. `stun:stun.qq.com:3478`
     4. `stun:stun.cloudflare.com:3478`
     并支持通过 `CUSTOM_STUN_URLS` 在最前端追加自建 STUN（`worker/src/turn.ts:51-61`）。

3. **抗跨境抖动的控制面缓存与数据面保活**：
   - **PWA App-Shell 缓存**：`web/public/sw.js:6-158` 对 `/` 导航采用 Stale-While-Revalidate（`:117-136`）、对 `/assets/*` 哈希包采用 Cache-First（`:101-114`），绕过 `/api/*`、`/ws/*`、`/download/*`（`:21-28`）。车机浏览器首次访问后，后续冷启动几乎不受跨境静态资源下载慢影响。
   - **双端 ICE 预取与宽限缓存**：Web 端 `IceServerCache`（`web/src/core/iceCache.ts:4-10, 41-181`）与 Android 端 `EdgeSignalingClient`（`android/app/src/main/java/com/niocast/signaling/EdgeSignalingClient.kt:133-209`）+ `WebRtcSessionPolicy.computeIceCacheWindow()`（`WebRtcSessionPolicy.kt:15-19, 39-67`）均在进房时后台预取 `/api/ice-servers`，缓存有效窗口 `min(0.75 * serverTtl, 4h)`、`0.6 * usableTtl` 软刷新、跨境故障时保留 `0.95 * serverTtl` 应急宽限，超时（Web 5 s `web/src/core/webrtc.ts:574`、Android 6 s `EdgeSignalingClient.kt:159`）快速降级国内 STUN（20 s 短缓存）。
   - **信令超时与重连策略**：Web 端 `web/src/core/signaling.ts:57-60` 设置 API 超时 7 s、WS 建连 10 s、心跳 15 s、pong 超时 12 s；Android 端 `EdgeSignalingClient.kt:52-64, 394` 设置 OkHttp WS 15 s RFC 6455 Ping、建连 10 s、退避重连 `[1, 2, 4, 8]s`，REST 客户端 `connect/read/write = 8s`、`callTimeout = 10s`。
   - **数据面与信令面故障隔离**：`shouldIgnoreSignalingPeerLeft()`（`web/src/core/connectionPolicy.ts:25-30`、`WebRtcSessionPolicy.kt:123-131`）确保 WebRTC 通道建连后，跨境信令 WebSocket 瞬断**绝不**断开投屏；Web 端 `evaluateDataPlaneRecovery()`（`connectionPolicy.ts:3-9, 41-82`）与 Android 端 `computeFailureWatchdogDelayMs()`（`WebRtcSessionPolicy.kt:10-12, 141-155`）分别对 `DISCONNECTED`/`FAILED` 实施差异化宽限窗口。
   - **ICE 全候选收集与 mDNS 解掩码**：两端均配置 `iceTransportPolicy = "all"`、`bundlePolicy = "max-bundle"`、`rtcpMuxPolicy = "require"`（`web/src/core/webrtc.ts:578-584`、`android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:177-184`）。Web 端 `unmaskLocalIpCandidates()`（`webrtc.ts:667-732`）尝试用短超时 `getUserMedia({ audio: true })` 解除 `*.local` mDNS 掩码以争取 LAN 直连；但在车机热点开启 AP 隔离、拒绝麦克风权限或蜂窝网络对称 NAT 场景下，必然回落至 `relay`（TURN）。

### 2.3 为什么跨境 RTT 与丢包在本项目中尤为致命？（代码级因果链 + 隐藏限制）

`android-screen-cast` 为追求极低操作延迟，在媒体面采用了**「无重传 UDP-like DataChannel + 零抖动缓冲 + 丢片即停待 IDR」**设计，这使得跨境晚高峰链路的小幅丢包与抖动会被成倍放大为肉眼可见的连续卡顿：

1. **分片与零重传机制**：Android 端 `videoChannel` 配置为 `ordered = false, maxRetransmits = 0`（`WebRtcCastManager.kt:278-282`），每个视频帧经 `PacketProtocol.fragmentFrame()` 按 `MAX_FRAG_BYTES = 8_192`（`:56, :347`）切分为 `0xFB` 分片（每个 8 KB 分片在底层 usrsctp/DTLS/UDP 还会继续拆成 ~6–7 个 MTU 报文）。同时发送端设置 `MAX_VIDEO_BUFFERED_BYTES = 128 * 1024L`（`:55, :338-343`），一旦跨境链路拥塞导致 SCTP 缓冲超过 128 KB 即主动丢弃非 IDR 帧。
2. **单包丢失/乱序 → 1.2–2.0 秒画面定格**：Web 端 `FrameReassembler.deliver()`（`shared/src/framing.ts:231-336`，核心在 `:308-322`）只要发现 `frameId !== (lastDeliveredId + 1) & 0xffff`（任意一个 UDP 分片丢失，甚至仅仅是跨境多路径路由导致的轻微乱序），即返回 `gap = true`。随后 `SlotVideoDecoder.feed()`（`web/src/core/videoDecoder.ts:202-212`）在 `hasGap && !isIdr` 时立即置 `hasKeyFrame = false`，**丢弃后续全部 P 帧**，调用 `requestKeyFrameThrottled()`（节流冷却 **1,200 ms**，`:304-310`）经控制通道向手机请求 IDR；若 IDR 触发或回传再受高 RTT 拖累，则需等到下一个周期性 IDR（`KEY_I_FRAME_INTERVAL = 2` 秒，`android/app/src/main/java/com/niocast/daemon/VirtualDisplaySession.kt:260`）到来前**画面完全静止 1.2–2.0 秒**。
3. **ABR 高 RTT 降档与「国内低延迟 TURN 隐藏封顶」**：
   Web 端每 3 秒通过 `pollStatsAndAdapt()`（`web/src/core/webrtc.ts:887-999`）调用 `computeAdaptiveBitrate()`（`web/src/core/videoDecoder.ts:70-112`）：
   - `auto` 模式下按路径预设初始上限：`host = 4.0 Mbps / 45fps`、`srflx|prflx = 2.6 Mbps / 30fps`、**`relay = 1.8 Mbps / 30fps`**（源码 `:94` 明确注释 `// Cloudflare TURN relay default`）。
   - RTT 阶梯降档：`rttMs > 240 || droppedFramesRecent > 18` → 封顶 `1.2 Mbps / 24fps`；`rttMs > 140 || droppedFramesRecent > 8` → 封顶 `2.0 Mbps / 30fps`；`rttMs > 80` → 封顶 `3.0 Mbps / 45fps`（`:98-107`）。
   - **关键代码发现（隐藏制约 + 小瑕疵）**：
     1. **硬编码 1.8 Mbps 封顶**：即便接入延迟仅 20–40 ms 的国内 BGP 自建 TURN，当前 `auto` 模式对所有 `transportPath === "relay"` 仍硬编码限制在 **1.8 Mbps**，无法自动享受到国内大带宽节点的高清画质（需用户手动切换「均衡 2.5 Mbps / 高清 5.0 Mbps」，或按第 4 节 Phase 2 优化 ABR）。
     2. **`80 < rttMs <= 140` 分支 `maxFps` 倒挂小瑕疵**：在 `videoDecoder.ts:104-107` 中，当 `transportPath === "relay"` 且 `rttMs` 落在 `81–140 ms` 时，`maxFps` 会被赋值为 `45`（高于低延迟时的 `30`）——虽然活跃中的 `VirtualDisplaySession` 不会动态修改 `maxFps`（`VirtualDisplaySession.kt:29, 216-225`），但新打开的分屏槽位会继承 `CastDaemon.currentMaxFps`（`CastDaemon.kt:237, 289`），建议在 Phase 2 一并改为 `Math.min(maxFps, ...)`。

---

## 3. 深度分析与五大国内公网穿透方案对比

### 3.1 总览对比矩阵

| 方案类别 | 代表产品/实现 | 车机免装客户端 | 国内典型 RTT（估算） | 单路成本 / 计费口径 | ICP 备案要求 | 仓库代码改造量 | 综合推荐度 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **方案 1：现状基线（Cloudflare 全托管）** | CF Workers/DO (`apac`) + CF Realtime TURN | 是 | 80–250 ms+（晚高峰易抖动/丢包） | 前 1,000 GB/月免费；超出 $0.05/GB（≈¥0.36/GB，仅出方向） | 无需 | 零改动 | ★★★☆☆（个人零成本备选，晚高峰体验弱） |
| **方案 2：国内 BGP 云主机自建 coturn** | 阿里云轻量 200M / 腾讯云锐驰 200M / 阿里云 ECS+CDT / 腾讯&火山 BGP | **是** | **15–45 ms**（三网 BGP 直连） | 轻量包月 ¥3–45/月（不限流）；按量 BGP ¥0.80/GB（仅出方向，2Mbps≈¥0.72/h） | **无需**（用 3478/5349；仅绑国内 443 时需备案） | **零代码改动**（直接对接 `hybrid-turn`） | **★★★★★（当前架构绝对首选）** |
| **方案 3：商业 RTC PaaS / 国际托管 TURN** | TRTC / Agora / ARTC / ZEGO；Twilio NTS / Metered.ca / LiveKit Cloud | 是（但需重写 Web SDK） | 国内 RTC：15–35 ms；国际 TURN：80–250 ms+ | 国内 RTC 720P ¥24–28/千分钟（≈¥1.44–1.68/h，多屏翻倍）；国际 TURN $0.20–$0.60/GB | 商业 RTC 域名/小程序生态多需备案 | **极高**（国内 RTC 无标准 TURN，需重写音视频+多屏层） | ★★☆☆☆（仅千人以上重商业团队考虑） |
| **方案 4：国内边缘 / 信令与前端加速** | 腾讯云 EdgeOne / 阿里云 ESA / CF China Network / 自建 OSS+ECS | 是 | 控制面 10–30 ms（**不解决媒体中继**） | EdgeOne/ESA 低至数十元/月；CF China Network 为 Enterprise 级（数万美元/年起） | **强制需要 ICP 备案** | 低（静态/反代）至中（DO 迁移 Node/Redis） | ★★★★☆（作为方案 2 的 Phase 3 配套增强） |
| **方案 5：P2P 异地组网 / 内网穿透工具** | Tailscale / Headscale+DERP / EasyTier / ZeroTier / FRP / 花生壳 / 樱花 FRP | **否**（VPN 类需装 TUN 客户端；FRP 需手机常驻且不支持 WebRTC 动态 UDP） | 取决于自建中继节点（同自建 VPS） | 仍需购买国内公网 VPS 带宽，或商业穿透高额限速套餐 | 域名 HTTPS 隧道国内同样受备案约束 | 不兼容或需放弃 WebRTC 重写为 TCP/WSS | ★☆☆☆☆（**不推荐**，违背纯车机浏览器前提） |

---

### 3.2 方案一：现状基线 — Cloudflare Workers/DO (`apac`) + Cloudflare Realtime TURN

- **官方计费与额度**：根据 Cloudflare Realtime 官方文档，Realtime TURN 与 SFU 共享每月 **1,000 GB（1 TB）** 免费额度；超出部分仅按**出方向（egress）**计费 **$0.05/GB**（约 ¥0.36/GB），入方向（ingress）免费；`stun.cloudflare.com` 完全免费。
- **中国大陆真实网络表现**：Cloudflare 标准全球 Anycast 节点不包含中国大陆（大陆节点仅对 Enterprise 级 Cloudflare China Network 开放）。国内电信（163 骨干网）、联通、移动用户的 TURN 流量必须跨越国际出口，常见路由指向香港、新加坡、东京，晚高峰（20:00–23:30）电信 163 拥塞时甚至绕行美西。
- **优势与瓶颈评估**：
  - **优势**：零维护、零固定月费、1 TB/月个人几乎用不完、自带 `443/tcp` TURNS 抗防火墙能力。
  - **瓶颈**：中国大陆晚高峰跨海 RTT 飙升（150–300 ms+）及 1%–5% 偶发 UDP 丢包/运营商 UDP QoS 限速，与本项目 `maxRetransmits=0` + `gap → IDR` 机制叠加，造成频繁 1.2–2.0 秒定格及 ABR 跌至 1.2 Mbps。
  - **定位**：**不应弃用，而应通过 `hybrid-turn` 降格为「免费故障兜底 + 443 穿透备份」**。

---

### 3.3 方案二：国内 BGP 云主机自建 `coturn`（强烈推荐，直接对接 `hybrid-turn`）

由于 `worker/src/turn.ts` 已完整实现 `CUSTOM_TURN_URL` + `CUSTOM_TURN_SECRET`（HMAC-SHA1）并优先于 Cloudflare TURN 下发，只需在华东（如上海/杭州）或华南（广州/深圳）或华北（北京）采购一台三网 BGP 云主机部署开源 `coturn`，即可零代码改造获得国内直连中继能力。

#### A. 国内主流云主机 BGP 套餐与流量计费核实对比

| 云产品 | 网络与带宽特性 | 公网流量计费规则 | 参考价格（以官网实时价为准） | 适用场景与关键注意事项 |
| :--- | :--- | :--- | :--- | :--- |
| **阿里云轻量应用服务器（SWAS，中国内地）** | 主流套餐标配 **200 Mbps 峰值带宽**（上下行对等、共享资源池） | 升级版内地通用型**不限公网流量**（常规流量包款超额另计） | 2核2G 新客秒杀约 **¥38/年**、常规新客 **¥68/年**；老客/续费约 ¥35–60/月档位 | **个人自用性价比冠军**。注意 200M 为**峰值共享带宽**非独享 SLA，单路持续满载或多并发高峰期可能遇资源池争抢波动。 |
| **腾讯云轻量应用服务器 Lighthouse（锐驰型 / 常规型）** | 锐驰型标配 **200 Mbps 峰值带宽**（资源池优化调度）；常规型固定小带宽+月流量包 | 锐驰型**不限流量**；常规型仅计**出方向流量**，超额 **¥0.80/GB** | 锐驰型内地 2核1G 约 ¥35–40/月、2核2G 约 **¥40–45/月**、2核4G 约 ¥60–72/月 | 老客购买门槛低、月付灵活。注意腾讯云通用「共享流量包」**仅适用于 CVM/EIP/CLB，不可抵扣**轻量服务器超额流量。 |
| **阿里云 ECS / EIP + 云数据传输 CDT** | 标准多线 BGP（高 SLA 独享弹性上限） | **仅计出方向**；每账号每月免费 **220 GB = 中国内地 20 GB + 非中国内地 200 GB**；内地超额阶梯价：`(0–10 TB]` **¥0.80/GB**、`(10–50 TB]` ¥0.75/GB、`(50–150 TB]` ¥0.70/GB、`>150 TB` ¥0.65/GB | ECS 实例费（如 2核2G 经济型约 ¥99/年）+ CDT 按量出流量费 | **纠偏常见误区**：CDT 免费额度中**中国内地仅 20 GB/月**（另 200 GB 为香港/新加坡等非内地），约够个人 22 小时 2 Mbps 投屏；适合低频使用或追求稳定 BGP SLA 的中小并发场景。 |
| **腾讯云 CVM / EIP & 火山引擎 ECS / EIP** | 三网标准 BGP 多线（可选静态/动态 BGP） | **仅计出方向**；中国大陆标准按量目录价均约 **¥0.80/GB**；腾讯云大陆通用共享流量包参考 ~¥754/1TB（≈**¥0.74/GB**） | 实例费 + 流量费/流量包 | 适合车友群内测或商用扩容，带宽稳定无轻量共享池抖动风险。 |

#### B. 「仅计出方向」单路流量与成本精确推导

阿里云（ECS/EIP/SWAS）与腾讯云（CVM/Lighthouse）官方文档均明确：**公网入方向流量（Inbound）完全免费，仅统计出方向流量（Outbound）**。在 NIO Cast 的单向投屏场景（`手机上行 → TURN 入站 [免费] → TURN 出站 [计费] → 车机浏览器下行`）中，车机回传的触控/心跳指令不足 50 kbps（可忽略），因此**全程只产生 1 倍出方向计费流量**。

按云厂商标准十进制换算（$1\text{ GB} = 10^9\text{ B}$）：

$$\text{每小时出方向流量 (GB/h)} = \text{总线速率 (Mbps)} \times \frac{3600}{8000} = \text{Mbps} \times 0.45$$

| 画质档位 / 典型场景 | 视频码率 + 96 kbps Opus + ~7% 封装开销 | 每小时出方向流量 | 按量 BGP 单价（¥0.80/GB） | 个人通勤 45 h/月（1.5 h/天） | 轻量不限流套餐边际流量成本 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`saver` 省流**（1.2 Mbps） | ~1.4 Mbps | **0.63 GB/h** | ¥0.50 / 小时 | 28.4 GB（¥22.7/月） | **¥0**（含在套餐内） |
| **`auto` 默认 relay**（1.8 Mbps） | **~2.0 Mbps** | **0.90 GB/h**（≈0.84 GiB/h） | **¥0.72 / 小时** | **40.5 GB（¥32.4/月）** | **¥0**（含在套餐内） |
| **`balanced` 均衡**（2.5 Mbps） | **~2.8 Mbps** | **1.26 GB/h** | **¥1.01 / 小时** | 56.7 GB（¥45.4/月） | **¥0**（含在套餐内） |
| **高画质 / 双虚拟屏** | **~4.0 Mbps** | **1.80 GB/h**（≈1.68 GiB/h） | **¥1.44 / 小时** | 81.0 GB（¥64.8/月） | **¥0**（含在套餐内） |
| **`hd` 高清极限**（5.0 Mbps） | ~5.5 Mbps | **2.48 GB/h** | ¥1.98 / 小时 | 111.6 GB（¥89.3/月） | **¥0**（含在套餐内） |

> **关键带宽并发坑点（2× 占用）**：尽管**流量费**只计出方向，但云服务器网卡/轻量套餐的**峰值带宽上限**（尤其是阿里云轻量 200 Mbps 出入方向共享峰值）会同时承载 `入站(手机→TURN) + 出站(TURN→车机) = 2× 码率`。也就是说，单路 4.0 Mbps 投屏会占用 ~8 Mbps 共享峰值带宽；即便如此，200 Mbps 峰值仍可轻松支撑个人 1–3 路虚拟屏并发，仅在车友群（10–20 并发同时推流）时需改用多台节点或独享弹性 BGP 带宽。

#### C. ICP 备案合规与端口策略（3478 / 5349 vs. 443）

国内公网部署 `coturn` 必须厘清以下合规与防火墙边界：

1. **未备案域名严禁指向国内云主机 `80 / 443` 端口**：阿里云、腾讯云等国内云厂商通过 HTTP Host 检测与 TLS SNI 阻断机制，会对解析至国内 IP 的未备案域名强制拦截 `80 / 443` 端口连接（表现为空响应、阻断页或 `ERR_CONNECTION_CLOSED`）。
2. **`3478`（UDP/TCP）与 `5349`（TURNS TLS）无需网站 ICP 备案即可直接通信**：ICP 备案监管面向基于 HTTP/HTTPS 协议的互联网信息服务，标准 STUN/TURN 端口 `3478` 与 `5349` 不受未备案 80/443 SNI 拦截。即便未备案，仍可通过 DNS-01 方式用 Let's Encrypt 为域名签发有效 TLS 证书，绑定到 `5349` 端口供 `turns:turn.yourdomain.com:5349?transport=tcp` 使用。
3. **极端防火墙 `443/tcp` 穿透的优雅解法**：
   - **未备案用户**：不要把域名解析到国内主机的 `443` 端口；国内 `coturn` 仅暴露 `3478/udp`、`3478/tcp` 与 `5349/tcp`，同时开启 **`hybrid-turn`** 保留 Cloudflare Realtime TURN（其海外边缘天然自带 `443/tcp` TURNS），既免备案又能覆盖极端限制非标端口的企业/校园网络。
   - **已完成 ICP 备案用户**：可在国内 `coturn` 上额外开放 `443/tcp`（若无同机 HTTPS 服务）或通过 `haproxy`/`nginx stream` SNI 分流 `443` 端口，进一步提升严格网络下的国内直连率。
4. **VPC NAT 与防 SSRF 强制配置**：国内云主机均位于 VPC 内网 NAT 后，**`turnserver.conf` 必须配置 `external-ip=<公网IP>/<内网IP>`**，否则 `coturn` 分配出内网中继地址导致 ICE 建连必败；同时必须配置 `denied-peer-ip` 封禁私有网段与云元数据地址（`169.254.169.254`），并开启 Worker 的 `ACCESS_PASSCODE` 防止公网免费中继被爬虫盗刷。

---

### 3.4 方案三：国内商业 RTC PaaS 与国际托管 TURN SaaS

#### A. 国内商业 RTC PaaS（腾讯云 TRTC / 声网 Agora / 阿里云 ARTC / 即构 ZEGO）

- **主流目录价对比**（均按订阅端分辨率档位 + 时长计费，大客户/资源包通常 3–7 折）：
  - **腾讯云 TRTC**：音频 ~¥7/千分钟、480P ¥14/千分钟、**720P ¥28/千分钟**、1080P ¥63/千分钟（月赠 10,000 分钟免费）。
  - **声网 Agora**：音频 ¥7/千分钟、**720P ¥28/千分钟**、1080P ¥63/千分钟（月赠 10,000 分钟免费）。
  - **阿里云 ARTC**：音频 ¥6/千分钟、480P ¥12/千分钟、**720P ¥24/千分钟**、>720P ¥90/千分钟。
  - **即构 ZEGO**：720P 目录价约 **¥24–28/千分钟**（月赠 10,000 分钟免费）。
- **为什么不适合当前项目**：
  1. **无标准 RFC 5766/8656 TURN 接口**：上述四家均不单独对外售卖可填入 `RTCPeerConnection.iceServers` 的标准 TURN 服务，必须全量替换为各自的闭源 Android SDK 与 Web SDK（走厂商私有 SD-RTN / RTN 网络）。
  2. **破坏项目核心多屏低延迟架构**：NIO Cast 依赖 `CastDaemon` 产出的 3 路裸 Annex-B H.264 复用 `videoChannel`（`0xAA55` + `0xFB` 分片），搭配**独立 `audioChannel`（仅 `0xAA55` 封包、无 `0xFB`）**承载 96 kbps Opus，并直喂浏览器 WebCodecs 硬件解码渲染（`WebRtcCastManager.kt:278-289, 330-369`）。改接商业 RTC SDK 需要重写 Android 推流层、Web 渲染与反控同步层，且 3 路虚拟屏并发会按多路视频订阅叠加计费。
  3. **单位小时成本显著偏高**：720P 单路 ¥24–28/千分钟折合 **¥1.44–1.68/小时**（1080P 高达 **¥3.78–5.40/小时**），约为自建按量 BGP（¥0.72/h）的 **2–7.5 倍**，更是远高于轻量不限流套餐。
- **适用边界**：仅当项目走向大规模商业化（千人并发以上）、要求对抗高铁/跨三网极端 30%+ 丢包且拥有专职客户端与音视频团队重构架构时，商业 RTC 的全网智能路由 + 私有 FEC/NACK 才具备投入产出比。

#### B. 国际标准托管 TURN / 托管 SFU SaaS

- **Twilio Network Traversal Service (NTS)**：欧美 $0.40/GB、亚太（新加坡/东京/孟买）**$0.60/GB**（≈¥4.3/GB）、南美/大洋洲 $0.80/GB；**无中国大陆公开按量节点**（中国区需签大额企业承诺协议）。
- **Metered.ca TURN**：免费仅 500 MB/月；Growth $99/月含 150 GB（超额 $0.40/GB），Business $199/月含 500 GB（超额 $0.20/GB），且按 **ingress + egress 双向合计**计费（折合单向投屏出流量等效单价达 **$0.40–$0.80/GB**）；亚太覆盖新加坡/首尔/班加罗尔，**无中国大陆直连 PoP**。
- **LiveKit Cloud**：主要面向海外节点覆盖，**无中国大陆原生边缘节点**（国内使用 LiveKit 通常是在阿里云/火山引擎 ECS 上自建开源 LiveKit OSS）。
- **结论**：国际托管 TURN 既无中国大陆 PoP，单价（$0.20–$0.60/GB）又是 Cloudflare（$0.05/GB）的 4–12 倍、国内自建 BGP（¥0.80/GB ≈ $0.11/GB）的 2–5 倍，对本项目**完全不具备竞争力**。

---

### 3.5 方案四：国内边缘节点 / 信令与前端页面加速（控制面优化）

明确**双平面解耦**前提：任何 CDN / 边缘加速产品都**只加速 HTTP/HTTPS 静态页面与 WebSocket 信令（控制面）**，**不能**转发 WebRTC UDP 媒体流（仍需方案 2 的 `coturn` 承接媒体面）。在已有 `web/public/sw.js` 本地缓存和 `IceServerCache` 4 小时缓存的情况下，控制面加速的价值集中在**首次打开首屏秒开**、**扫码/6 位配对码即时响应**和**APK 快速下载**。

1. **腾讯云 EdgeOne (EO)**：支持全球及中国大陆边缘加速、边缘函数与原生 WebSocket（`ws://`/`wss://`）；**开启中国大陆加速节点要求域名已完成工信部 ICP 备案**（未备案仅能走海外节点）。有个人活动/渠道套餐与标准付费版，可作为国内反代前端 + 信令的轻量入口。
2. **阿里云 ESA（边缘安全加速）**：集成 CDN + WAF + 边缘函数，默认支持 WebSocket 回源，但**仅支持标准 80 / 443 端口**（不支持自定义端口），且选择包含“中国内地”加速区域时**强制要求域名完成 ICP 备案**（新备案建议等待约 8 小时同步后再绑定站点）。
3. **Cloudflare China Network（京东云运营合作）**：官方明确**仅面向 Cloudflare Enterprise 企业客户**（年费门槛通常数万美元级起），且**每个接入根域名必须持有有效中国大陆 ICP 备案**（Cloudflare/京东云不代办），还需通过京东云人工内容审核及签署自证声明，ICP 吊销时自动切回海外。对个人与中小团队**完全不可行**。
4. **国内云主机 + OSS/COS 全自托管方案**：已完成个人 ICP 备案后，可将前端 `web/dist` 放阿里云 OSS / 腾讯云 COS + CDN（或同机 Nginx），并将 `worker/src/signaling-room.ts` 与 `pairing-grant.ts` 移植为标准 Node.js/Deno 服务（内存或 Redis 存房间状态）与 `coturn` 共宿同一台国内 BGP 主机。代价是失去 Cloudflare Workers/DO 的零运维特性并需中等代码移植工作量，更适合 Phase 3 产品化阶段。

---

### 3.6 方案五：P2P 异地组网与传统内网穿透工具评估

评估此类工具必须严格锚定 NIO Cast 的**三大不可妥协硬约束**：
1. **车机端仅为封闭内置浏览器（如蔚来 NioBrowser / 特斯拉浏览器等）**：不可安装第三方 APK/VPN/守护进程，无 Root 或 TUN 权限；
2. **WebCodecs (`VideoDecoder`/`AudioDecoder`)、`getUserMedia` 与 WebUSB 强制要求 HTTPS Secure Context**（有效域名与受信任 TLS 证书）；
3. **浏览器沙箱仅允许通过标准 WebRTC（ICE/STUN/TURN）进行底层 UDP 媒体传输**，无法打开原始 UDP Socket 或接管操作系统三层路由表。

| 工具 / 方案 | 底层机制 | 车机是否需装客户端 | 能否用于 NIO Cast 纯车机浏览器 | 核心瓶颈与不可替代原因 |
| :--- | :--- | :--- | :--- | :--- |
| **Tailscale / Headscale（+ 自建国内 DERP）** | WireGuard + OS 级 **TUN 虚拟网卡**（L3 Mesh VPN），打洞失败走 DERP TCP/HTTPS 中继 | **是（双端必须装客户端并拉起 TUN）** | **不适用** | 封闭车机浏览器无法运行 Tailscale/WireGuard 虚拟网卡；官方 DERP 在海外，自建国内 DERP 仍需买国内公网 VPS——有这台 VPS 直接跑 `coturn` 零改代码且免客户端。仅适用于**已破解/可装 APK 的开放安卓车机**。 |
| **EasyTier** | Rust 去中心化 Mesh VPN，**TUN 虚拟网卡** + UDP/TCP/WSS/WG 组网 | **是（双端需装客户端/TUN）** | **不适用** | 同上，强依赖 OS 层 TUN 虚拟网卡，车机浏览器沙箱无法加入其虚拟子网。 |
| **ZeroTier** | 虚拟二层以太网交换机（**TAP/TUN**）+ Planet/Moon 中继 | **是（双端需装客户端/TUN）** | **不适用** | 同上，且官方 Planet 节点在海外、国内需自建 Moon 节点，依然无法服务纯浏览器终端。 |
| **FRP / NPS（自建反向代理）** | C/S 架构 L4/L7 静态端口转发隧道（`frpc` 连公网 `frps`） | 车机免装，但手机端需常驻 `frpc` | **不能替代 WebRTC TURN** | ① WebRTC TURN 需要在中继端动态分配海量临时 UDP 端口（49152–65535）并重写 `XOR-RELAYED-ADDRESS`，FRP 静态端口映射无法代理 coturn/ICE 的双向动态 UDP 协商；② 若改走「手机本地起 WS 服务 + frpc 映射公网 TCP/WSS 给浏览器拉流」，则退化为 **TCP 经公网 VPS 中转**——不仅丢失 LAN 直连优先、需大改 Android+Web 传输层，还会引入 TCP 队头阻塞放大弱网卡顿，且同样需要购买同规格国内 VPS（完全不如同台 VPS 直接跑 `coturn`）。 |
| **花生壳 / 樱花 FRP（SakuraFrp）等托管穿透** | 第三方商业/公益 FRP 隧道 | 车机免装（手机需常驻客户端） | **不适用（性能/协议/合规三重受限）** | ① 免费/低价档位带宽受限（通常 1–10 Mbps 共享带宽、严控流量与连接数），晚高峰拥堵严重；② 国内 HTTP/HTTPS 域名隧道同样受 ICP 备案与审查限制，难以稳定提供合规 HTTPS Secure Context；③ 无法承接浏览器原生 WebRTC UDP 打洞与 TURN 分配。 |

---

## 4. 可执行建议与零侵入落地路线图

### Phase 1（立即可做，零代码改动）：国内单节点 BGP 轻量云部署 `coturn` + 启用 `hybrid-turn`

#### 步骤 1：选购服务器与配置防火墙/安全组
- **个人首选**：阿里云轻量应用服务器（中国内地 200M 不限流量，优先选距离常驻城市最近的地域如华东上海/杭州、华南广州/深圳、华北北京）或腾讯云轻量锐驰型 200M。
- **安全组与系统防火墙放行清单**：
  - `3478/udp`（STUN + TURN UDP 主通道，性能最佳）
  - `3478/tcp`（TURN TCP 备用通道，对抗运营商 UDP QoS 限速）
  - `5349/tcp`（TURNS TLS 加密备用通道，绕过未备案 443 拦截）
  - `49152-65535/udp`（或缩窄为 `50000-55000/udp` 以减小暴露面，需与 `turnserver.conf` 一致）

#### 步骤 2：部署生产级 `coturn`（以 Ubuntu / Debian 为例）

```bash
sudo apt update && sudo apt install -y coturn
# 生成强随机共享密钥（记录此值，下一步写入 Cloudflare Worker Secret）
openssl rand -hex 32
```

编辑 `/etc/turnserver.conf`（将 `<PUBLIC_IP>`、`<PRIVATE_VPC_IP>`、`<YOUR_STRONG_SECRET>`、`<TURN_DOMAIN>` 替换为实际值；若暂不配 TLS 证书可先注释 `tls-listening-port` / `cert` / `pkey` 行）：

```ini
# /etc/turnserver.conf — NIO Cast 国内 BGP 生产模板
listening-port=3478
tls-listening-port=5349

# 关键：国内云 ECS/轻量位于 VPC NAT 后，必须配置 公网IP/内网IP 映射
external-ip=<PUBLIC_IP>/<PRIVATE_VPC_IP>
listening-ip=0.0.0.0
relay-ip=<PRIVATE_VPC_IP>

# 中继 UDP 端口段（与云安全组完全一致）
min-port=49152
max-port=65535

# 动态 HMAC-SHA1 短期凭据（与 worker/src/turn.ts generateHmacTurnCredentials 完全兼容）
# 注意：use-auth-secret 内部已启用长期凭据机制，切勿同时写 lt-cred-mech（否则触发 coturn CONFIGURATION ALERT）
use-auth-secret
static-auth-secret=<YOUR_STRONG_SECRET>
realm=<TURN_DOMAIN>
stale-nonce=600

# TLS 证书（TURNS 5349 端口；未备案域名可用 Let's Encrypt DNS-01 签发）
# 注意：Ubuntu/Debian 下 coturn 以非 root 的 turnserver 用户运行，无法直接读取 0700 root:root 的
# /etc/letsencrypt/live/ 目录，需将证书复制到 /etc/coturn/certs/ 并赋予 turnserver 属主权限（见下文命令）
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
no-tlsv1
no-tlsv1_1

# 安全加固：封禁私有网段与云元数据，防止 SSRF 与内网探测
fingerprint
no-multicast-peers
no-cli
no-loopback-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff

# 性能与连接数保护
# total-quota=100 对个人 1–3 车充裕；Phase 2 车友群 10–20+ 并发（计入 iceCandidatePoolSize 与 3 条 TURN URL）建议调高至 500+
total-quota=100
bps-capacity=0
simple-log
# 使用 syslog 交由 journald 统一收集（journalctl -u coturn 查看），避免 turnserver 用户在 root 属主的 /var/log/ 下创建文件报 Permission denied；
# 若确需落独立文件，请先 touch 并 chown turnserver:turnserver /var/log/turnserver.log
syslog
```

若启用 TURNS（`5349` 端口），先将 Let's Encrypt 证书以原子权限复制到 `turnserver` 可读目录，并配置 Certbot `--deploy-hook` 自动同步续期：
```bash
sudo install -d -o turnserver -g turnserver -m 750 /etc/coturn/certs
sudo install -o turnserver -g turnserver -m 644 /etc/letsencrypt/live/<TURN_DOMAIN>/fullchain.pem /etc/coturn/certs/fullchain.pem
sudo install -o turnserver -g turnserver -m 400 /etc/letsencrypt/live/<TURN_DOMAIN>/privkey.pem /etc/coturn/certs/privkey.pem

# 自动续期 deploy hook（certbot renew 成功换证后原子同步证书并热重载 coturn TLS 证书）
sudo tee /etc/letsencrypt/renewal-hooks/deploy/coturn.sh >/dev/null <<'EOF'
#!/bin/sh
set -eu
install -o turnserver -g turnserver -m 644 /etc/letsencrypt/live/<TURN_DOMAIN>/fullchain.pem /etc/coturn/certs/fullchain.pem
install -o turnserver -g turnserver -m 400 /etc/letsencrypt/live/<TURN_DOMAIN>/privkey.pem /etc/coturn/certs/privkey.pem
# 注：Debian/Ubuntu 默认 coturn.service 缺少 ExecReload=，systemctl reload 会直接报错；
# coturn 需通过 SIGUSR2 热重载 TLS 证书（SIGHUP 仅重开日志文件，不重载证书），信号失败时回退 restart
systemctl kill -s SIGUSR2 coturn.service || systemctl restart coturn
EOF
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/coturn.sh
```

启动并设置开机自启：
```bash
# 仅旧版 Debian/Ubuntu 需要开启此开关；Ubuntu 24.04 / Debian 12 已迁移至原生 systemd，可能无此文件
[ -f /etc/default/coturn ] && sudo sed -i 's/#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn
sudo systemctl enable --now coturn
sudo systemctl status coturn
```

#### 步骤 3：零代码接入 Cloudflare Worker（启用 `hybrid-turn`）

在 `worker/` 目录执行以下 `wrangler secret put` 命令（无需修改任何源码或重新提交代码，只需确保已有 `TURN_KEY_ID` / `TURN_KEY_API_TOKEN` 保留以激活 `hybrid-turn` 兜底）：

```bash
cd worker

# 1. 逗号分隔同时下发 UDP 3478 + TCP 3478 + TURNS 5349（未配证书时可先省略 turns 行）
npx wrangler secret put CUSTOM_TURN_URL
# 输入值示例：
# turn:turn.yourdomain.com:3478?transport=udp,turn:turn.yourdomain.com:3478?transport=tcp,turns:turn.yourdomain.com:5349?transport=tcp

# 2. 写入与 turnserver.conf 完全一致的 static-auth-secret
npx wrangler secret put CUSTOM_TURN_SECRET
# 输入值：<YOUR_STRONG_SECRET>

# 3. 强烈建议：开启公网访问口令，防止自建国内 TURN 流量被公网扫描盗刷
npx wrangler secret put ACCESS_PASSCODE
# 输入值：<你的私有访问口令>
```

#### 步骤 4：上线验收与实测对比清单
1. **协议连通性自检**：
   - **命令行自检（带 `use-auth-secret` 鉴权）**：在测试机执行 `turnutils_uclient -v -y -W "<YOUR_STRONG_SECRET>" -p 3478 <PUBLIC_IP>` 验证 UDP 3478（再附加 `-t` 参数复测 TCP 3478；不传 `-W` 会被 `use-auth-secret` 直接拒回 `401 Unauthorized`），确认 Allocate 成功且返回的分配中继地址为 `<PUBLIC_IP>`；
   - **浏览器 WebRTC Trickle ICE 自检**：使用 Worker 生成的临时 `username`/`credential` 测试，确认返回 `typ relay` 候选，且其**主 `<connection-address>` 字段（Trickle ICE 中的 Address 列，即 SDP 里 `typ relay` 之前的 IP）为国内服务器公网 `<PUBLIC_IP>`**（注：依据 RFC 5245 / 8445 / 8839，`raddr` 表示客户端自身的反射/关联地址，现代浏览器出于隐私保护通常会将其脱敏为 `0.0.0.0`，不应把 `raddr` 当作 TURN 服务器公网 IP）。
2. **Worker 接口核验**：请求 `https://nio-cast.wnli.cc/api/ice-servers?roomId=diag_test`（若启用口令需带 `X-Access-Passcode` 请求头），确认返回 JSON 中 `"provider": "hybrid-turn"`，且 `iceServers[1].urls` 为国内自建 TURN、`iceServers[2]` 为 Cloudflare TURN。
3. **车机 `#diag-modal` 实车验证**（对应 `web/index.html:186-208`）：
   - 手机连接车机热点（触发 AP 隔离走 `relay`），点击车机页面左侧「网络」打开诊断弹窗：
   - 确认 **TURN 服务提供方**（`#diag-turn-provider`）显示 `hybrid-turn`；
   - 确认 **当前 ICE 传输路径**（`#diag-ice-path`）为 `relay`，且 **本地 / 远端地址**（`#diag-ice-addrs`）指向国内自建服务器公网 IP；
   - 对比晚高峰（20:00–23:00）切换前后 **实时 RTT 延迟**（`#diag-rtt`）与滑动抖音/地图时的画面定格频次；如需进一步抓包，可在桌面 Chrome 访问 `chrome://webrtc-internals` 对比 `candidate-pair` 的 `currentRoundTripTime` 与 `packetsLost`。

---

### Phase 2（低成本小改，释放国内低延迟 TURN 真实上限）

1. **优化 `computeAdaptiveBitrate()` 的 `relay` 码率策略（`web/src/core/videoDecoder.ts:89-107`）**：
   - 当 `transportPath === "relay"` 且 `rttMs > 0 && rttMs < 60 && droppedFramesRecent === 0` 时，允许 `auto` 模式将基准码率从当前写死的 `1.8 Mbps` 提升至 `2.6–3.0 Mbps`，充分释放国内 BGP TURN 的画质潜力；
   - 修复 `:104-107` 中 `rttMs > 80` 分支将 `relay` 的 `maxFps` 从 `30` 反向抬高到 `45` 的小瑕疵（改为 `maxFps = Math.min(maxFps, 45)`）。
2. **多地域 `coturn` 就近接入（适用于车友群 10–100 人跨省场景）**：
   - 在华东、华南、华北分别部署共享同一 `static-auth-secret` 的 `coturn` 节点；
   - 最简方式是通过权威 DNS（如阿里云 DNS / DNSPod）对 `turn.yourdomain.com` 配置**按省份/运营商 GeoDNS 解析**（零代码）；或在 `worker/src/turn.ts` 中读取 Cloudflare 边缘传入的 `request.cf.region` / `request.cf.colo` 动态返回就近区域节点，避免浏览器同时向所有地域发起 TURN Allocate 浪费连接句柄。

---

### Phase 3（产品化 / 高并发演进）

1. 完成主域名的中国大陆 **ICP 备案**（个人备案免费，周期约 1–3 周，需国内云主机备案服务码）。
2. 备案后在前端与信令前接入 **腾讯云 EdgeOne** 或 **阿里云 ESA**（或自建国内 OSS/COS + Node/Redis 信令集群），消除跨境首屏下载与 6 位配对码/WS 建连延迟，并在 `coturn` 上视需要开放 `443/tcp` TURNS。
3. 当并发超过千路且面向商业客户时，评估多云 BGP 95 峰值计费共享带宽自建多活 `coturn` 集群，或立项重构接入商业 RTC PaaS。

---

## 5. 参考依据与局限说明

### 5.1 项目代码引用索引（均已直接核对源码）

| 文件路径与行号 | 关键符号 / 核查内容 |
| :--- | :--- |
| `worker/src/turn.ts:8-9, 14-36, 38-61, 75-99, 107-299` | `DEFAULT_TURN_TTL_SECONDS`、`CLOUDFLARE_TURN_TIMEOUT_MS`、`verifyPasscode`、`parseUrlList`、`resolveBaseStunUrls`、`generateHmacTurnCredentials`、`mergeStunAndTurnEntries`、`fetchCloudflareTurnEntries`、`resolveIceServers`（`hybrid-turn` 优先逻辑） |
| `worker/src/env.ts:9-16`、`worker/.dev.vars.example:4-20` | `TURN_KEY_ID`、`TURN_KEY_API_TOKEN`、`CUSTOM_STUN_URLS`、`CUSTOM_TURN_URL`、`CUSTOM_TURN_SECRET`、`ACCESS_PASSCODE` |
| `worker/test/turn.test.ts:74-160` | `hybrid-turn` 排序、多 URL 逗号解析、HMAC-SHA1 确定性凭据与降级单测 |
| `worker/wrangler.jsonc:6-47`、`worker/src/index.ts:14, 100-122, 152, 193, 239, 253, 282` | `nio-cast.wnli.cc`、`ASSETS`、`APK_RELEASES`、`DO_LOCATION_HINT = { locationHint: "apac" }`、口令鉴权与 `/api/ice-servers` 路由 |
| `worker/src/signaling-room.ts:103-235` | `SignalingRoom` WebSocket Hibernation、单 Web 独占/接管与 `signal`/`cmd` 透传 |
| `shared/src/protocol.ts:68-73`、`android/.../webrtc/WebRtcSessionPolicy.kt:25-30` | `DEFAULT_STUN_URLS`（小米/B站/QQ + Cloudflare STUN，剔除 Google STUN） |
| `shared/src/framing.ts:231-336` | `FrameReassembler`、`deliver()`（`:308-322` `gap` 检测） |
| `web/src/core/iceCache.ts:4-10, 41-181`、`android/.../signaling/EdgeSignalingClient.kt:52-64, 133-209, 394` | 双端 ICE 后台预取、4h 可用缓存 / 0.6 软刷新 / 0.95 跨境宽限、OkHttp Ping 与退避重连 |
| `web/src/core/connectionPolicy.ts:3-9, 25-82`、`android/.../webrtc/WebRtcSessionPolicy.kt:10-19, 39-67, 123-155` | `shouldIgnoreSignalingPeerLeft`、`evaluateDataPlaneRecovery`、`computeFailureWatchdogDelayMs` |
| `web/src/core/signaling.ts:57-60`、`web/public/sw.js:6-158` | Web 信令超时常量、PWA App-Shell 缓存（Stale-While-Revalidate + Cache-First） |
| `web/src/core/webrtc.ts:565-584, 667-732, 887-999`、`web/index.html:186-208` | `RTCPeerConnection` 配置、`unmaskLocalIpCandidates`、`pollStatsAndAdapt`、`#diag-modal` |
| `web/src/core/videoDecoder.ts:70-112, 202-212, 304-310` | `computeAdaptiveBitrate`（`relay` 1.8 Mbps 封顶与 `rttMs > 80` 分支）、`SlotVideoDecoder.feed()` `gap → IDR`、`requestKeyFrameThrottled()`（1,200 ms） |
| `android/.../webrtc/WebRtcCastManager.kt:55-56, 177-184, 278-289, 330-369`、`android/.../daemon/VirtualDisplaySession.kt:29, 260` | `MAX_VIDEO_BUFFERED_BYTES = 128 KB`、`MAX_FRAG_BYTES = 8_192`、`videoChannel`/`audioChannel`（`ordered=false, maxRetransmits=0`、`0xAA55+0xFB` 视频分片与 `0xAA55` 独立音频通道）、`KEY_I_FRAME_INTERVAL = 2` |

### 5.2 外部权威参考来源

- Cloudflare Realtime TURN 文档与计费说明：`https://developers.cloudflare.com/realtime/turn/`
- Cloudflare China Network（京东云合作）与 ICP 要求：`https://developers.cloudflare.com/china-network/`、`https://developers.cloudflare.com/china-network/get-started/`、`https://developers.cloudflare.com/china-network/concepts/icp/`
- 阿里云云数据传输 CDT（免费额度与公网出流量阶梯价）：`https://www.aliyun.com/product/cdt`
- 阿里云轻量应用服务器 SWAS（200M 峰值共享带宽产品页）：`https://www.aliyun.com/product/swas`
- 腾讯云轻量应用服务器 Lighthouse 官方文档与流量计费说明：`https://cloud.tencent.com/document/product/1207`、`https://cloud.tencent.com/document/product/1207/56823`
- 腾讯云 EdgeOne (EO) 与 WebSocket 文档：`https://cloud.tencent.com/document/product/1552`、`https://cloud.tencent.com/document/product/1552/107000`
- 阿里云边缘安全加速 ESA 产品与帮助文档：`https://www.aliyun.com/product/esa`、`https://help.aliyun.com/zh/edge-security-acceleration/esa`
- IETF TURN 协议规范 RFC 8656（更新 RFC 5766）与 Coturn 开源项目：`https://datatracker.ietf.org/doc/html/rfc8656`、`https://github.com/coturn/coturn`

### 5.3 调研局限与边界说明

1. **工程估算 vs. 实车三网基准**：本调研基于仓库源码静态分析与云厂商官方文档/公开定价核实，未在国内电信/联通/移动三网不同省份及晚高峰时段执行实车抓包对比测试；文中 RTT 区间（国内 BGP 15–45 ms vs. 跨境 80–250 ms+）属于国内公网典型工程估算区间，开发者落地 Phase 1 后应按第 4 节清单通过 `#diag-modal` 与 `chrome://webrtc-internals` 采集实车基准。
2. **定价、促销与政策时效性**：阿里云轻量新客价（¥38–68/年）、腾讯云锐驰型月价（¥40–45/月）、阿里云 CDT 内地 20 GB + 非内地 200 GB 免费政策、Cloudflare Realtime TURN 1,000 GB 免费额度以及各家商业 RTC 阶梯折扣均可能随商务政策调整，部署采购前请以官方实时控制台报价为准。
3. **轻量云共享峰值带宽边界**：阿里云轻量与腾讯云锐驰型的 200 Mbps 峰值带宽均属于**共享资源池**而非 SLA 独享带宽，个人单车使用极为充裕，但不适合高并发商业持续满载推流。
4. **运营商 UDP 策略差异**：部分省市宽带或 4G/5G 蜂窝网络对持续高码率 UDP 存在 QoS 限速或 NAT 映射快速老化，因此生产 `coturn` 必须同时开放 `3478/tcp` 与 `5349/tcp`（或备案后 `443/tcp`）并保留 `hybrid-turn` 兜底。
