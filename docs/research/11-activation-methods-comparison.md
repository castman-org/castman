# 激活方式深度对比调研：内置无线调试 vs Shizuku vs `adb tcpip 5555`

> **文档编号**：R3 / 第 11 项  
> **目标读者**：`android-screen-cast`（NIO Cast）项目核心开发者  
> **调研范围**：基于本仓库现网代码（`android/` + `web/`）与 Android 8–16 系统机制、Shizuku 官方规范及 ADB 协议标准，评估主流 UID `2000`（`shell`）提权激活方式的效果差异、安全边界与演进路线。

---

## 1. 核心结论（TL;DR）

1. **哪种激活方式综合效果最好？—— 结论取决于明确的用户前提条件：**
   - **面向 90%+ 主流车机投屏用户（Android 11–16 非 Root 机型）**：**项目现有的「内置无线调试（主方案）+ WebUSB/CLI `adb tcpip 5555`（兜底方案）」双模组合综合效果最好**，优于单独使用 `adb 5555`，也优于强制引入或以 Shizuku 为主方案。
     - **前提条件**：手机系统为 Android 11+，首次配对及重启后重激活时可临时接入任意 Wi-Fi（家中/公司/车机热点/副机热点）；激活完成后上车可在纯 4G/5G 离线 Wi-Fi 环境下持续使用。
     - **决定性原因**：零第三方 App 安装门槛、免电脑免线、激活后可立即关闭无线调试（消除 `0.0.0.0:5555` 局域网裸奔风险），且项目已完成 ~1,110 LOC 纯 Kotlin TLSv1.3/SPAKE2/mDNS 协议栈的沉没投入，无需把核心入口押注在更新趋缓且社区分支碎片化的外部 Shizuku 生态上。
   - **面向「本机已长期常驻 Shizuku 的极客用户」或「Root（Magisk/KernelSU/APatch）+ Sui 自动化用户」**：**Shizuku 体验最好**（前者可一键复用已有常驻守护进程免二次配对；后者是**唯一能实现重启后免 Wi-Fi、免电脑全自动无感恢复**的方案）。
   - **面向 Android 8–10 老设备、完全无 Wi-Fi 但手边有电脑的环境，或需要“纯 4G/5G 下 `CastDaemon` 被杀后离线自动重拉”的测试场景**：**`adb tcpip 5555` 仍具不可替代的兜底价值**，但因每次重启必须重新插线且持续监听 `0.0.0.0:5555`，绝不适合作为主力常态方案。

2. **是否值得接入 Shizuku `UserService` 作为第 3 激活后端？**
   - **明确结论：短期（P0 / P1）不接入；仅列为中长期（P2）无侵入可选后端。**
   - **ROI 判断**：对非 Root 普通车主，Shizuku 底层使用的也是**完全相同的 Android 11+ 无线调试配对与重启后需连 Wi-Fi 手动重启流程**，无法解决“车内纯 4G/5G 忘记激活”的痛点，反而引入下载/侧载/双 App 保活的高流失门槛；且 Android Binder 存在进程共享 **1 MB 事务缓冲上限**（`TransactionTooLargeException`），高码率 H.264 视频流仍必须走回环 TCP / Binder 传递的 `ParcelFileDescriptor` / `SharedMemory`，并不能通过切 Shizuku 白嫖媒体面性能。

3. **当前最高 ROI 的工程动作不是换激活渠道，而是修复现有自研链路已验证的 4 类高价值缺陷**：
   - **P0**：修复 `PrivilegeManager.probeActivation()`（`L85–107`）仅比对 `BOOT_COUNT` 而不探测 `127.0.0.1:27183` 存活导致的“首页误报已激活、一投屏就报错”假阳性（同时联动改造 `CastDaemon.handleClient()` 延迟初始化以避免空探活误触发内录与亮屏，并保留 `L100` 对 `5555` 的回落检查）；
   - **P0**：封堵 `CastDaemon`（`L58–74`）在 `127.0.0.1:27183` 上的**本地零鉴权提权漏洞**并修复同步单客户端 `accept()` 阻塞死锁——**首选零 SELinux 风险的「鉴权 `127.0.0.1` 回环 TCP」**（每次启动生成 256-bit CSPRNG 密钥，经环境变量 / `stdin` 管道 / 受权限保护的 Binder 传递，严禁走 CLI 参数；首包强制 HMAC-SHA256 挑战-响应或常量时间 Token 握手带短超时，鉴权通过后执行 `replace-old-client` 踢旧连接；避免 stock Android 上 `untrusted_app → shell` 直连抽象 `LocalServerSocket` 被 SELinux `connectto` 拦截）；
   - **P1**：补齐 `ensureDaemonAndConnect()`（`L179–186`）缺失的 `KEY_LAST_CONNECT_PORT` 回退、给 `LocalAdbClient.execShellAsync()`（`L82`）加上 `soTimeout`（避免 5555 端口二次 RSA 弹窗永久挂起）、修复 `CastForegroundService.readDaemonLoop()`（`L536–569`）断链静默黑屏，并在**鉴权后的 `127.0.0.1` 回环 TCP** 上直接消除 **3× 软件校验和与 ≥5× 全帧堆拷贝**（内核回环 TCP 本身即有序无损，无需依赖 `LocalSocket`）。

---

## 2. 基于本项目代码的现状基线

### 2.1 为什么本项目必须获取 UID `2000`（`shell`）权限

NIO Cast（`android/app/build.gradle.kts:58–63`，`minSdk = 26`，`targetSdk = 35`，`compileSdk = 35`）的核心车机投屏能力——免每次弹窗多虚拟屏、物理熄屏不锁屏、跨屏触控/中文文本注入与系统内录——全部在 `CastDaemon` 进程下以 UID `2000`（并通过 `ContextWrapper` 伪装包名 `com.android.shell`，见 `android/app/src/main/java/com/niocast/daemon/HiddenApi.kt:794–800`）调用隐藏/系统 API 完成：

| 核心能力 | 调用的隐藏/系统 API | 源码位置 |
|---|---|---|
| 主屏镜像采集 | `DisplayManager.createVirtualDisplay` / `DisplayManagerGlobal.createVirtualDisplay` / 旧版 `SurfaceControl.createDisplay` | `HiddenApi.kt:196–220`, `300–348`, `353–397` |
| 独立可信虚拟屏（最多 3 屏并行） | `VIRTUAL_DISPLAY_FLAG_TRUSTED \| OWN_DISPLAY_GROUP \| ALWAYS_UNLOCKED \| SUPPORTS_TOUCH`（`1<<10`, `1<<11`, `1<<12`, `1<<6`） | `HiddenApi.kt:27–36`, `239–290` |
| 虚拟屏分辨率/DPI/旋转/输入法策略 | `IWindowManager.setForcedDisplaySize` / `setForcedDisplayDensityForUser` / `setFixedToUserRotation` / `freezeDisplayRotation` / `setDisplayImePolicy`（兜底 `wm` CLI） | `HiddenApi.kt:82–162` |
| 物理熄屏（不触发锁屏/休眠） | `DisplayControl.getPhysicalDisplayToken`（Android 14+）/ `SurfaceControl.setDisplayPowerMode(token, POWER_MODE_OFF=0)` | `HiddenApi.kt:39–40`, `411–454` |
| 多屏触控/按键/剪贴板中文注入/定向启动 | `InputManagerGlobal.injectInputEvent` + `InputEvent.setDisplayId`、`IClipboard.setPrimaryClip`、`am display move-stack` / `am start --display` | `HiddenApi.kt:456–516`, `558–570`, `614–676`, `749–783` |
| 系统内录 + Opus 编码 | `AudioRecord(AudioSource.REMOTE_SUBMIX)` + `com.android.shell` `AttributionSource` → `MediaCodec` (`audio/opus`, 48 kHz 立体声, 96 kbps, 20 ms) | `AudioCaptureSession.kt:19–177` |

**本质认识**：内置无线调试、Shizuku、`adb tcpip 5555` 三者提供的系统权限**完全等价**（均为 UID `2000` `shell`），本质区别仅在于**“如何启动/托管 UID 2000 进程”**以及**“App 与 UID 2000 进程之间的 IPC 通道形态”**。

### 2.2 现网双模激活架构与代码清单

当前项目已实现自研双模激活状态机（`android/app/src/main/java/com/niocast/privilege/PrivilegeManager.kt:12–16`：`ActivationMethod.NONE("none")` / `WIRELESS_ADB("wireless_adb")` / `ADB_TCPIP("adb_tcpip")`），持久化状态存储在 `SharedPreferences("niocast_privilege")` 的 `wireless_paired`、`daemon_boot_count`、`last_connect_port`（`PrivilegeManager.kt:50–53`）：

| 模块路径 | 代码行数 | 核心职责与关键实现 |
|---|---:|---|
| `android/.../privilege/PrivilegeManager.kt` | 250 | 双模探测 `probeActivation()`（`L85–128`）、无线激活 `activateViaWirelessAdb()`（`L134–167`）、按需拉起与连接 `ensureDaemonAndConnect()`（`L172–199`）、小米 `persist.security.adbinput` 反射检测（`L234–249`） |
| `android/.../privilege/LocalAdbClient.kt` | 334 | 纯 Kotlin 双协议 ADB 客户端：支持 Android 11+ `A_STLS` TLSv1.3 双向认证（`L96–112`）与传统 5555 端口 `A_AUTH` RSA-2048 签名（`L113–124`, `L252–279`, `L319–333`）；通过 `(setsid sh -c '$escaped' </dev/null >/dev/null 2>&1 &); sleep 1`（`L131–132`）脱离 `adbd` 会话启动 `CastDaemon` |
| `android/.../privilege/WirelessAdbPairingClient.kt` | 155 | 实现 `_adb-tls-pairing._tcp` 配对：连 `127.0.0.1:<pairPort>`（`connect` 4s / `soTimeout` 10s，`L54–55`）→ TLSv1.3 → `Conscrypt.exportKeyingMaterial(sslSocket, "adb-label\u0000", null, 64)`（`L63–68`，依赖 `org.conscrypt:conscrypt-android:2.10.0`，`build.gradle.kts:147`）→ SPAKE2 交换 → AES-128-GCM 加密交换 8,192 B `PeerInfo` 注入 App 的 RSA-2048 公钥（`L90–113`） |
| `android/.../privilege/AdbSpake2.kt` | 293 | 纯 Kotlin 实现 BoringSSL `spake25519.cc` 与 AOSP `pairing_auth.cpp`（`BigInteger` Ed25519、`POINT_M`/`POINT_N`、SHA-512 transcript、HKDF-SHA256、AES-128-GCM 12B LE nonce），零 JNI 依赖 |
| `android/.../privilege/AdbX509Cert.kt` | 126 | 纯 Kotlin DER 编码自签 X.509v3 证书（`SHA256withRSA`，CN=`"NIO Cast"`，有效期 10 年），零 BouncyCastle 依赖 |
| `android/.../privilege/WirelessAdbMdns.kt` | 202 | `NsdManager` 发现 `_adb-tls-pairing._tcp` 与 `_adb-tls-connect._tcp`；API 34+ 用 `registerServiceInfoCallback` + 常驻 `sharedExecutor`（`L35–37`, `L126–155`）防崩溃，API < 34 回退 `resolveService`（`L158–180`），通过 `127.0.0.1`/`::1`/`localAddresses`（`L65`）过滤仅本机服务 |
| `android/.../service/WirelessPairingService.kt` | 314 | `FOREGROUND_SERVICE_TYPE_DATA_SYNC` 前台服务（`L215`），后台扫描配对端口并发送 `PRIORITY_HIGH`（`L269`）+ `RemoteInput` 快捷回复通知（`L272–296`）+ `IMPORTANCE_HIGH` 渠道（`L307`）；配对成功后 `Thread.sleep(450)` 自动调用 `privilege.activateViaWirelessAdb()`（`L183–184`） |
| `android/.../ui/MainActivity.kt` | 1,081 | 激活状态卡片（`L285–494`）：提供「无线调试配对」「一键无线激活」「刷新状态」、防通知折叠的「手动输入配对码/端口」（`showManualWireless`，`L363–460`）、小米 `USB 调试（安全设置）` 报错提示（`L302–308`）、「开发者选项」与「省电策略『无限制』」快捷入口（`L468–491`） |
| `web/src/core/webusbActivate.ts` | 88 | 基于 `@yume-chan/adb` + `AdbWebCredentialStore("NioCast")` + `AdbDaemonWebUsbDeviceManager.BROWSER`，通过桌面 Chrome/Edge WebUSB 认证并下发 `adb.tcpip.setPort(5555)`（`L52–61`），捕获 `claimInterface\|busy\|in use` 提示本地 `adb kill-server`（`L69–74`） |
| `android/.../daemon/CastDaemon.kt` | 363 | UID 2000 守护进程，监听 `127.0.0.1:27183`（`L58–61`），通过回环 TCP 与主 App 双向收发 `0xAA 0x55` 内层帧 |

`CastDaemon` 的实际启动命令（`PrivilegeManager.buildDaemonLaunchCommandForApk`，`PrivilegeManager.kt:55–62`）巧妙拆分包名与类名以避免 `pkill -f` 误杀自身：
```sh
P=com.niocast.daemon; S=CastDaemon; pkill -f "app_process.*${P}\.${S}" 2>/dev/null; (sleep 0.3 2>/dev/null || sleep 1); CLASSPATH="<apkPath>" exec app_process / "${P}.${S}"
```

### 2.3 现网代码已核实的关键缺陷清单

通过逐行源码审计，现有自研激活与守护进程链路存在 **6 处高影响缺陷/瓶颈**（全部已直接定位到文件与行号）：

1. **缺陷 #1（P0 状态误报）：`probeActivation()` 仅校验 `BOOT_COUNT` 不探测 `127.0.0.1:27183` 存活（`PrivilegeManager.kt:80–98`）**
   - 代码在 `L91–98` 只要 `paired && isDaemonActivatedThisBoot()`（即 `prefs["daemon_boot_count"] == Settings.Global.BOOT_COUNT`）就直接返回 `activeStatus = 3 (WIRELESS_ADB)`，**从未探测 `127.0.0.1:27183` 是否真在监听**。
   - **真实后果**：若 `CastDaemon` 在本次开机周期内被国产 OEM 后台清理、LMKD 或 `adbd` 重启意外杀掉，手机 App 首页和 Web 端（`CastForegroundService.kt:326, 355, 405`）仍一直显示“✅ 已激活”；直到用户上车进入纯 4G/5G 环境点击「开始投屏」（`CastForegroundService.kt:407–414`），`ensureDaemonConnected()` 失败才突然报错 `"未激活无线调试或 ADB 5555，请先在 App 首页完成激活"`。
2. **缺陷 #2（P0 安全高危）：`127.0.0.1:27183` 完全无鉴权 + 同步单客户端阻塞死锁（`CastDaemon.kt:58–74`）**
   - `CastDaemon` 绑定在 `127.0.0.1:27183`（未暴露至局域网），但接受连接后**无任何 Token 握手、无密钥校验、且 TCP 套接字无法使用内核 `SO_PEERCRED` 校验对端 UID**。本机任意拥有普通自动授权 `INTERNET` 权限的恶意 App 均可直连 `127.0.0.1:27183`，获得 UID `2000` 能力：注入任意点击/按键/剪贴板粘贴（`EVENT_DATA`/`KEY_CODE`/`INJECT_TEXT`）、静默熄屏（`SCREEN_SWITCH`）、启动任意应用（`OPEN_APP`），并实时窃取全屏 H.264 画面与 `REMOTE_SUBMIX` 系统音频。
   - 同时，`main()` 中 `handleClient(client)` 在 `while (true)` 主循环内**同步阻塞执行**（`CastDaemon.kt:64–73`）：一旦前序连接半开僵死（或被其他本机进程抢占），`CastForegroundService` 的新连接会被卡在内核 `backlog=5` 队列中永久无响应。
3. **缺陷 #3（P1 端口回退缺失）：`ensureDaemonAndConnect()` 缺失 `KEY_LAST_CONNECT_PORT` 缓存兜底（`PrivilegeManager.kt:172–199`）**
   - `activateViaWirelessAdb()`（`L138–144`）在 `WirelessAdbMdns.discoverConnectPortBlocking` 失败时会回退尝试 `KEY_LAST_CONNECT_PORT`（500 ms 端口探活）；但 `ensureDaemonAndConnect()`（`L179–186`）在 mDNS 3 秒超时后直接返回 `false`，未复用缓存端口，在禁用组播/mDNS 缓慢的路由器或车机热点上降低了自动拉起成功率。
4. **缺陷 #4（P1 无限阻塞与二次弹窗）：`LocalAdbClient.execShellAsync()` 未设 `soTimeout` + 5555 路径触发二次 RSA 弹窗（`LocalAdbClient.kt:78–124`, `webusbActivate.ts:52–61`）**
   - `rawSocket.connect(..., 3500)`（`L82`）仅设置了连接超时，**未设置 `rawSocket.soTimeout`**。
   - 当用户通过 WebUSB 激活 5555 端口时，`webusbActivate.ts:52` 使用的是浏览器 IndexedDB 中的 RSA 密钥（`AdbWebCredentialStore("NioCast")`），并未将手机 App 自己的密钥（`filesDir/local_adb_rsa.pkcs8`，`LocalAdbClient.kt:174`）写入手机授权列表。因此首次通过 5555 投屏时，`LocalAdbClient` 发送 `AUTH_SIGNATURE` 被拒后会发送 `AUTH_RSAPUBLICKEY`（`L120–121`），触发手机弹出**第二次「允许 USB 调试吗？」弹窗**；若此时手机熄屏或用户未及时点允许，`readPacket(input)`（`L93`）会永久挂起 IO 线程。
5. **缺陷 #5（P1 断链静默黑屏）：`CastForegroundService.readDaemonLoop()` 异常退出无自愈与上报（`CastForegroundService.kt:511–577`）**
   - `ensureDaemonConnected()`（`L511–512`）仅判 `daemonSocket != null` 而不做心跳探活；`readDaemonLoop()`（`L536–569`）在捕获 EOF 或异常后仅执行 `closeDaemonSocket()`（`L567`），既不尝试重新拉起，也不更新 `lastError` 或通知 Web 端。投屏中途若 `CastDaemon` 崩溃，车机网页将保持 WebRTC 连接却永久黑屏/定格。
   - 另注：`CastForegroundService.kt:59, 509` 与 `PacketProtocol.kt:12` 仍残留早期 `"Unix socket"` / `"LocalSocket Bridge"` 注释，而实际可工作的代码走的是 `127.0.0.1:27183` 回环 TCP——这直接反映了 Android SELinux 禁止 `untrusted_app` 直连 `shell` 域 Unix 套接字的约束（详见第 3.3 节 C）。
6. **缺陷 #6（P1 IPC 冗余开销）：回环通道上的 3× 全帧软件校验和与 ≥5× 堆内存拷贝**
   - 每帧 H.264 视频从 `CastDaemon` 到达 WebRTC `DataChannel.send()` 经历完整 3 轮软件逐字节校验和计算与 ≥5 次全帧拷贝：
     1. **`CastDaemon.kt:104–107`**：分配 `ByteArray(8 + data.size)` 拷贝 `ptsUs + data` → 调 `PacketProtocol.encodeInnerPacket()` 计算**第 1 次**逐字节求和校验和（`PacketProtocol.kt:51–61`）并分配新数组入队写入回环 TCP；
     2. **`CastForegroundService.kt:542–554`**：`read(buf)` → `buf.copyOf(n)` → `StreamParser.push()`（`PacketProtocol.kt:115–153`）全量合并重建缓冲并 `copyOfRange` 提取 `payload` → 计算**第 2 次**逐字节校验和（`PacketProtocol.kt:145`）→ `pkt.data.copyOfRange(8, pkt.data.size)`（`L553`）再做一次全帧拷贝；
     3. **`WebRtcCastManager.kt:345–350`**：`sendVideoFrame()` 再次调用 `PacketProtocol.encodeInnerPacket(packetType, h264)` 计算**第 3 次**全帧校验和并分配数组 → `fragmentFrame()` 按 `MAX_FRAG_BYTES = 8_192` 切片拷贝送入 `DataChannel.send()`（音频 `L365` 同理）。
   - 在内核保证有序无损的本机回环连接上，前两次校验和与中间解包重打包属于纯 CPU 与 GC 浪费。

---

## 3. 深度分析与方案对比

### 3.1 三种激活方案的提权与 IPC 架构对比图

```mermaid
flowchart LR
    subgraph A["方案 A：内置无线调试（Android 11+ 主方案）"]
        direction TB
        A1["NIO Cast App<br/>(普通应用 UID)"] -->|"1. 首次配对: mDNS + TLSv1.3<br/>Conscrypt EKM + SPAKE2 + 6位码"| A2["系统 adbd (无线调试随机端口)<br/>仅需临时 Wi-Fi，激活后可关闭"]
        A1 -->|"2. 重启重激活: mDNS/缓存端口<br/>A_STLS 双向 TLS"| A2
        A2 -->|"3. setsid sh -c 'exec app_process'<br/>脱离 adbd 会话独立存活"| A3["CastDaemon (UID 2000 shell)<br/>MediaCodec + HiddenApi + REMOTE_SUBMIX"]
        A3 <-->|"4. 现网: 127.0.0.1:27183 TCP (无鉴权, 3x校验)<br/>建议: 127.0.0.1 鉴权回环 TCP (256-bit HMAC + 零重算)"| A1
    end

    subgraph B["方案 B：Shizuku (UserService 托管方案)"]
        direction TB
        B1["第三方 Shizuku App<br/>(需单独安装与保活)"] -->|"非Root: 同无线调试(需Wi-Fi)<br/>Android 8-10: 电脑USB start.sh<br/>Root+Sui: 开机全自动免Wi-Fi"| B2["shizuku_server (UID 2000 / 0)<br/>系统多应用共享常驻进程"]
        B2 -->|"Shizuku.bindUserService()<br/>内核级 UID 权限校验"| B3["NIO Cast UserService<br/>(隔离 app_process, UID 2000)"]
        B3 <-->|"控制面: AIDL Binder (受 1MB 上限约束)<br/>媒体面: 仍须另建 PFD(pipe/socketpair)/Ashmem/回环TCP"| B4["NIO Cast App"]
    end

    subgraph C["方案 C：独立 adb tcpip 5555 (WebUSB / PC CLI)"]
        direction TB
        C1["电脑 Chrome WebUSB (@yume-chan/adb)<br/>或 PC CLI: adb tcpip 5555"] -->|"USB 数据线 + 首次允许调试<br/>(每次重启手机均须重复)"| C2["系统 adbd 监听 0.0.0.0:5555<br/>暴露至所有网卡直至重启"]
        C3["NIO Cast App"] -->|"127.0.0.1:5555 A_AUTH RSA<br/>(首次触发第2次手机授权弹窗)"| C2
        C2 -->|"setsid exec app_process<br/>(纯4G/5G下可离线重拉)"| C4["CastDaemon (UID 2000 shell)"]
        C4 <-->|"127.0.0.1:27183 回环 TCP"| C3
    end
```

### 3.2 九维度结构化深度对比矩阵

| 评估维度 | 方案 A：项目内置无线调试（Android 11+ 主方案） | 方案 B：Shizuku（`UserService` / Binder IPC 托管） | 方案 C：独立 `adb tcpip 5555`（WebUSB / PC CLI / OTG） | 方案 D（现网组合）：内置无线调试（主）+ `adb 5555`（兜底） |
|---|---|---|---|---|
| **1. 首次配置门槛** | **中（纯手机零外设）**：开开发者选项 → 无线调试 → 通知栏 `RemoteInput` 填 6 位码（折叠时支持分屏手动填端口/码，`MainActivity.kt:363–460`）；**免电脑、免线、免装第三方 App** | **两极分化**：对新用户**中高**（需找渠道下载/侧载 Shizuku APK、同样需开无线调试 6 位码配对、且要给两个 App 都设省电无限制）；但对**原本已装 Shizuku 的极客用户极低（一键授权）** | **高（强依赖电脑与数据线）**：需桌面 Chrome/Edge（WebUSB，`webusbActivate.ts:11–17`）或安装 PC `adb`，连接数据线并授权；且首次投屏因 App 与浏览器 RSA 密钥不同会触发**第 2 次手机授权弹窗**（`LocalAdbClient.kt:120`）；车机浏览器几乎无 WebUSB，手机间 OTG 易受 USB-C PD 供电角色冲突失败 | **最优平衡**：Android 11+ 主流机型纯手机完成；Android 8–10 或极端无 Wi-Fi 场景平滑回落 WebUSB |
| **2. 重启后重激活体验** | **较快（约 3–5 秒，免重新配对）**：连任意 Wi-Fi → 开「无线调试」→ 点 App「一键无线激活」（`PrivilegeManager.kt:134`）；mDNS 偶发超时可用缓存端口或手填端口 | **非 Root 同为 3–5 秒**（仍需连 Wi-Fi、开无线调试、切到 Shizuku App 点启动）；**Root + Magisk/KernelSU + Sui 为全场景体验天花板（开机全自动、零交互）** | **最差**：每次手机重启 `service.adb.tcp.port` 自动清零，**必须重新找电脑插数据线**执行 WebUSB 或 `adb tcpip 5555` | Android 11+ 免电脑 3 秒恢复；Android 8–10 走电脑兜底 |
| **3. 无 Wi-Fi 场景（车内纯 4G/5G）** | **已激活时完全可用**：`setsid` 使 `CastDaemon` 脱离 `adbd`（`LocalAdbClient.kt:132`），上车断 Wi-Fi/关无线调试仍正常。**局限**：若车内重启或 `CastDaemon` 被杀，无 Wi-Fi 时无法重激活（变通：临时连车机热点或副机热点触发激活） | **非 Root 与方案 A 相同**：重启后无 Wi-Fi 无法启动 `shizuku_server`；**微弱优势**：若仅 `UserService` 崩而 `shizuku_server` 存活，可离网直接 `bindUserService()` 拉起。**Root + Sui 无 Wi-Fi 亦可自启** | **激活后离网可用且容错独特**：只要未重启且 `adbd` 持续监听 `5555`，即便 `CastDaemon` 在纯 4G/5G 下被杀，`ensureDaemonAndConnect()` 仍可**完全离网自动重拉**（`PrivilegeManager.kt:178`）；**但一旦重启无电脑即彻底失效** | 同方案 A（日常已激活状态纯 4G/5G 完全可用；离网自拉能力弱于常开 5555） |
| **4. Android 版本覆盖** | **仅 Android 11–16（API 30+）**：Android 8–10 系统无原生无线调试机制 | **Android 11–16** 走无线调试；**Android 8–10** 仍需电脑 USB 执行 `adb shell sh .../start.sh`（门槛与 `adb 5555` 等价） | **全覆盖 Android 8–16（API 26+）** | **全覆盖 Android 8–16（API 26+）**：Android 11+ 走免电脑无线调试，Android 8–10 走 WebUSB/CLI 兜底 |
| **5. 进程存活与 Phantom Process Killer / OEM 杀后台容错** | `CastDaemon` 运行于 `SHELL_UID (2000)`，**不受 AOSP `PhantomProcessList` 32 后台子进程上限约束**；但仍会受国产 OEM 内存/省电守护（MIUI/HyperOS PowerKeeper、OPPO Athena、vivo PEM、华为 iAware）与 `adbd` 重启波及。**现网短板**：被杀后 `probeActivation()` 误报就绪且 `readDaemonLoop()` 无重连自愈 | `shizuku_server` 同为 UID `2000`，不受 AOSP Phantom Process Killer 约束，但同样面临国产 OEM 杀后台且需同时保活 2 个进程；**结构优势**：若仅业务 `UserService` 异常退出而 `shizuku_server` 仍在，Shizuku 可自动重建 `UserService` | `CastDaemon` 存活特征同方案 A；**结构优势**：`adbd` 作为系统 init 托管的原生守护进程比 `app_process` 更难被 OEM 清理，只要 `5555` 存活，App 可随时离网重建 `CastDaemon` | 取决于实际激活模式；修复现网 `probeActivation()` 真探活与 `readDaemonLoop()` 自愈后稳定性大幅提升 |
| **6. 性能与 IPC 开销** | 现网走 `127.0.0.1:27183` 回环 TCP：每帧存在 **3× 全帧软件 checksum + ≥5× 堆内存拷贝**（`CastDaemon.kt:107` → `CastForegroundService.kt:544,553` → `WebRtcCastManager.kt:345`）；但内核 `127.0.0.1` 回环 TCP 本身即有序无损，**直接在鉴权回环 TCP 上原地去除冗余 `0xAA55` 校验与拷贝即可根治**，无需切换 `LocalSocket` 且零外部依赖 | **控制面优雅，媒体面无免费红利**：AIDL Binder 适合触控、窗口管理等小包 RPC，但受 Android 进程共享 **~1 MB Binder 事务缓冲上限**（`TransactionTooLargeException`）限制，2–8 Mbps H.264 视频流（IDR 50–300 KB）**不能直接走 Binder**，仍须通过 Binder 传递 `ParcelFileDescriptor`（`socketpair`/pipe）、`SharedMemory`（`ashmem`）或回环 TCP | 激活后媒体与控制数据面完全复用 `CastDaemon`（`127.0.0.1:27183`），IPC 性能与方案 A 完全一致 | 同方案 A；IPC 瓶颈在于 **回环传输层与编码/打包流水线本身**，与采用何种激活渠道无关 |
| **7. 第三方依赖与用户心智成本** | **零第三方 App 依赖**，配对、激活、状态诊断全部闭环在 NIO Cast 单一 App 内，普通车主学习成本最低 | **强依赖第三方 Shizuku App**：国内应用商店普遍下架/搜不到、侧载易触发 MIUI/ColorOS/OriginOS 安全风险拦截，需向车主解释“为什么投屏前还要安装另一个系统级工具”，新手流失率显著上升 | **强依赖外部硬件（电脑 + 数据线）与浏览器（Chrome/Edge）**，违背车载“即插即用/纯手机”直觉 | 普通用户只接触单一 App 内无线激活，老设备用户按需使用网页内嵌 WebUSB |
| **8. 安全性** | **较高（存在 1 处可快速修补的本地漏洞）**：配对与连接均使用 TLSv1.3 + SPAKE2 + RSA-2048，激活后**可立即关闭无线调试**，局域网暴露面为 **0**；**现网漏洞**：`127.0.0.1:27183` 完全无鉴权，本机任意带 `INTERNET` 权限 App 可连入实施触控注入与音视频窃听 | **高**：Shizuku 具备显式按包名/UID 授权弹窗（`Shizuku.requestPermission()`），Binder 由内核校验调用方 UID/PID，不暴露任何本地 TCP 端口 | **最低（高安全风险）**：`adb tcpip 5555` 使 `adbd` 绑定 **`0.0.0.0:5555`** 监听全部网卡（公共 Wi-Fi、共享车机热点），历史上是 `ADB.Miner` 蠕虫高频扫描端口；虽有 RSA 授权保护，但存在行车误点授权弹窗、调试固件弱认证或已授权主机滥用风险，且重启前持续敞口 | 主方案零局域网暴露；补齐 `CastDaemon` 的 **256-bit CSPRNG 鉴权回环 TCP**（环境变量/stdin/Binder 传秘钥 + 首包 HMAC-SHA256 握手）后，即可阻断本机未授权 App 接入，安全水位逼近 Shizuku（若需内核级 UID 校验则需走 `ContentProvider` Binder + PFD 传递） |
| **9. 维护成本** | **中等（核心投入已成沉没成本）**：~1,110 LOC 纯 Kotlin 协议栈（仅引入 `conscrypt-android:2.10.0`）已开发验证完毕；Android 11–16 无线调试配对协议标准稳定，后续仅需跟进 Android 15/16 局域网/mDNS 权限策略与 OEM 通知栏折叠适配 | **中低（接入易但受制于外部生态）**：引入 `Shizuku-API` 约需 200–300 LOC + AIDL，但仍需维护 PFD/回环 TCP 媒体桥与两套守护入口；且上游 `RikkaApps/Shizuku` 发布节奏明显放缓（最新官方版本为 `v13.6.0`，2025-05-25），Android 15/16 适配出现社区分支碎片化（`Shizuku+`/`Shizuku Next` 等），存在不可控上游兼容风险 | **极低**：WebUSB 仅 88 LOC（`@yume-chan/adb`），Android 侧 `LocalAdbClient` 经典 `A_AUTH` 协议十余年未变 | 持续打磨现网双模栈的边际成本远低于新增并长期维护第 3 套提权与测试矩阵 |

---

### 3.3 关键技术机制深度剖析

#### A. 为什么 Phantom Process Killer 不是选型决定因素，国产 OEM 杀后台才是？
- **AOSP 机制澄清**：Android 12–16 的 `com.android.server.am.PhantomProcessList` 限制的是普通应用 UID（`>= FIRST_APPLICATION_UID`）派生的不受管控后台子进程（默认全局上限 `32` 个，可通过 Android 13+ 开发者选项「停用子进程限制」或 `adb shell device_config put activity_manager max_phantom_processes 2147483647` 解除）。
- **对三种方案的影响**：无论是 `CastDaemon`（方案 A/C 通过 `adbd` + `setsid` 启动）还是 `shizuku_server`（方案 B），其进程 UID 均为 `SHELL_UID (2000)`，**均不在 AOSP 应用幽灵进程清理范围内**。
- **真正导致中途掉激活的杀手**：
  1. 国产 ROM 内存/温控/省电守护进程（LMKD、小米 Joyose/PowerKeeper、OPPO Athena、vivo PEM、华为 iAware）在极端内存紧张或锁屏深睡后强杀 `CastForegroundService` 或孤立的 `app_process`；
  2. USB 拔线或切换充电模式导致 `adbd` 重启（尤其华为未开启「仅充电模式下允许 ADB 调试」时）；
  3. 本项目现网代码 `probeActivation()` 不探测 `27183` 端口存活 + `readDaemonLoop()` 断链不自愈，将原本可提示或可恢复的异常放大成了“无声黑屏”。

#### B. 为什么无线调试在 Android 11–16 上天然需要 Wi-Fi，以及 `setsid` 的真正价值
- AOSP 设计中，系统属性 `Settings.Global.ADB_WIFI_ENABLED`（`adb_wifi_enabled`）在**断开 Wi-Fi、切换至纯 4G/5G 移动网络或重启手机时会被系统强制置 `0`**，无线 `adbd` 立即停服且下次开启随机分配新端口。
- **这意味着非 Root 场景下，无论是本项目内置无线调试还是 Shizuku，重启后重激活都必然需要临时连一次 Wi-Fi**（在家/公司 Wi-Fi、车机热点或副机热点均可）。
- 本项目在 `LocalAdbClient.kt:131–132` 使用 `(setsid sh -c '... exec app_process ...' </dev/null >/dev/null 2>&1 &); sleep 1` 创建独立进程会话，使 `CastDaemon` 彻底脱离 `adbd` 生命周期——用户在家连 Wi-Fi 激活一次后，即可直接关闭无线调试、上车用纯 4G/5G 或开启手机热点给车机投屏，直到下次手机重启。

#### C. IPC 通道对比：Binder vs 鉴权回环 TCP（P0 首选）vs 抽象 `LocalSocket`（SELinux 阻断）vs `ContentProvider`/PFD
- **Shizuku AIDL Binder**：内核级调用方身份校验最省心，适合触控/窗口/音频路由等高频小包控制指令；但因受 **1 MB 进程共享 Binder 事务缓冲**硬限制（且高帧率大数组拷贝触发 Parcel 序列化与 Binder 线程池竞争），**绝对不能直接用于承载 2–8 Mbps H.264 码流**。
- **⚠️ 为什么不能让 App 直连 `CastDaemon` 的抽象 `LocalServerSocket`（SELinux 硬阻断）**：
  - 在量产 SELinux Enforcing 的 Android 8–16（本项目 `targetSdk = 35`）上，`CastForegroundService` 运行于 `u:r:untrusted_app` 安全域，而 `CastDaemon` 运行于 `u:r:shell` 安全域；标准 SELinux 策略**明确拒绝** `untrusted_app` 向 `shell` 域的 Unix 流套接字发起 `connectto`（调用 `LocalSocket.connect()` 直接报 `EACCES`，内核审计日志：`avc: denied { connectto } for scontext=u:r:untrusted_app tcontext=u:r:shell tclass=unix_stream_socket`）。
  - 这也直接解释了为何仓库现网代码中 `CastForegroundService.kt:59, 509` 与 `PacketProtocol.kt:12` 仍残留早期 `"Unix socket"` / `"LocalSocket Bridge"` 注释，而实际可工作的实现却落在 `127.0.0.1:27183` 回环 TCP 上。
- **P0 首选（零 SELinux 风险）：鉴权 `127.0.0.1` 回环 TCP + 零重算精简帧头**：
  - 保留 `127.0.0.1` 回环 TCP（沿用 `27183` 或随机临时端口），在所有 Android 8–16 量产机型上 **100% 兼容且无 SELinux 风险**；
  - `PrivilegeManager` 每次启动 `CastDaemon` 时生成一次性 **256-bit CSPRNG 密钥**，通过 **环境变量 / `stdin` 管道 / 受权限保护的 Binder** 传递给守护进程——**严禁通过 CLI 启动参数传递密钥**（CLI 参数会暴露于 `ps`、崩溃转储及 `PrivilegeManager.kt:59` 的 `pkill -f` 匹配串中）；
  - `CastDaemon` 接受连接后强制执行带短读超时（如 500–1000 ms）的**首包 HMAC-SHA256 挑战-响应（或常量时间 Token）握手**，在鉴权通过前绝不启动 `AudioCaptureSession` 或分发任何 `CONTROL` 指令；鉴权通过后再执行 `replace-old-client` 替换旧连接；
  - **与 P1 性能优化完全解耦**：Linux 内核回环 TCP（`127.0.0.1`）本身即保证字节流严格有序且无损，因此去除 3× `0xAA55` 软件校验和与 ≥5× 全帧堆拷贝可直接原地实施在鉴权回环 TCP 上，无需等待或依赖 `LocalSocket`。
- **若未来确需脱离 TCP 并获得内核级 UID 身份校验（无 Shizuku 路径）**：
  - Android 上 SELinux 合规的 `shell ↔ untrusted_app` 非 TCP IPC 架构为 **Binder 交接模式**：由 `CastDaemon`（`u:r:shell`）通过 `ContentProvider`（`IContentProvider.call`）回调 NIO Cast 受保护的 Provider 接口（或在 Binder 上传递 `ParcelFileDescriptor`：`createPipe()` / `createSocketPair()`），借 Binder 驱动完成跨安全域的文件描述符传递与内核级 UID 校验，而非让 `untrusted_app` 直接 `connectto` 到 `shell` 域 `LocalServerSocket`。

#### D. 是否增加 Shizuku 作为第 3 可选后端的 ROI 评审

| 评估项 | 结论与量化依据 |
|---|---|
| **新增用户覆盖增量** | 极小（仅覆盖“已装 Shizuku 的极客”与“Root+Sui 用户”，在车机投屏目标人群中占比通常 < 10%）；对 Android 8–10 非 Root 用户与无 Wi-Fi 非 Root 车主无实质改善 |
| **工程改动范围** | 需引入 `dev.rikka.shizuku:api` & `provider`、新增 AIDL 定义与 `UserService` 生命周期封装、拆分 `CastDaemon` 使其同时支持 `app_process main()` 与 `UserService`、新增 PFD/回环 TCP 数据桥、并在 `PrivilegeManager` / `MainActivity` 扩展第 3 种状态与回归测试矩阵 |
| **外部生态风险** | 上游 `RikkaApps/Shizuku` 自 `v13.6.0`（2025-05）后更新趋缓，Android 15/16 新机用户分散于多个社区分支，测试与客服支持成本外溢 |
| **最终决策** | **P0/P1 不做**；待现有自研无线调试的 6 项代码缺陷全部修复后，若社区明确出现高频 Root+Sui 开机自启需求，再于 **P2 以“静默检测、未安装不展示”的无侵入模式**接入 |

---

## 4. 可执行建议 / 落地路线图

按 **投入产出比（ROI）与安全风险优先级** 排序，建议直接在现有双模架构上推进以下 6 项改造：

| 优先级 | 改进项 | 目标文件与精确行号 | 具体落地方案 | 预期收益与风险 |
|---|---|---|---|---|
| **P0（立即修复）** | **修复 `probeActivation()` 真实探测 `CastDaemon` 存活（避免误触发音频/亮屏与 5555 漏判）** | `android/.../privilege/PrivilegeManager.kt:85–107`, `CastDaemon.kt:60, 64–158`, `CastForegroundService.kt:319, 350, 403, 511–517` | ⚠️ **严禁在未改造 `CastDaemon` 前直接做裸 `localAdb.isPortListening("127.0.0.1", 27183, 250)`**：在现网 `CastDaemon.kt:64–158` 下，任何 TCP 探活进入 `handleClient()` 后会立刻调用 `audioCapture.start()`（`L129`，打开 `REMOTE_SUBMIX` 短暂劫持/静音手机外放），随后在 EOF 退出 `finally` 时调用 `HiddenApi.setPhysicalScreenPower(true)`（`L153`，误唤醒已熄屏的屏幕），且在投屏进行中探活会在内核 `backlog = 5`（`L60`）队列留下已关闭僵尸套接字。<br>**必须联动实现 3 点**：<br>a）重构 `CastDaemon.handleClient()`，将 `audioCapture.start()` 与 `setPhysicalScreenPower(true)` 延迟到**完成鉴权会话握手之后**（或提供轻量 `PING`/健康探针分支，直接回包退出且不触碰音频与屏幕）；<br>b）当 `CastForegroundService` 已持有存活 `daemonSocket` 时直接短路返回就绪，不再额外建连探活；<br>c）当 `L91` 无线探活失败时，**先回落执行 `L100`（`localAdb.isTcpip5555Listening()`）**再返回 `activeStatus = 2`，确保“既无线配对又开了 `adb tcpip 5555`”的设备仍正确回报 `activeStatus = 3 (ADB_TCPIP)` | **极高 ROI / 中低风险**：彻底消除“首页误报已激活、上车一投屏报错”假阳性，同时避免探活引发的音频卡顿、意外亮屏与队列污染 |
| **P0（安全加固）** | **封堵 `127.0.0.1:27183` 本地零鉴权漏洞 + 修复单客户端阻塞死锁** | `android/.../daemon/CastDaemon.kt:58–158`, `CastForegroundService.kt:511–577`, `PrivilegeManager.kt:55–62` | 1）**采用零 SELinux 风险的鉴权 `127.0.0.1` 回环 TCP**（保留 `27183` 或改为随机临时端口）：`PrivilegeManager` 每次启动生成 **256-bit CSPRNG 密钥**，通过**环境变量 / `stdin` 管道 / 受权限保护的 Binder** 传给 `CastDaemon`（**严禁使用 CLI 启动参数**，防止密钥泄漏到 `ps`/崩溃转储/`pkill -f`）；`CastDaemon` 接受连接后要求带短读超时（如 500–1000 ms）的**首包 HMAC-SHA256 挑战-响应或常量时间 Token 握手**，鉴权通过前绝不启动 `AudioCaptureSession`（`L129`）或执行任何 `CONTROL` 指令；<br>2）仅在**新连接通过鉴权后**主动关闭旧连接与旧 `writerThread`（`replace-old-client`），既根除半开僵死连接阻塞死锁，又防止未授权进程借抢连踢掉正常投屏 | **极高安全收益 / 低 SELinux 风险**：在 Android 8–16 全机型零阻力落地，阻断本机恶意 App 提权窃屏/劫持触控并消除重连卡死 |
| **P1（连接稳定）** | **补齐 `ensureDaemonAndConnect()` 缓存端口兜底 + `LocalAdbClient` 读超时** | `PrivilegeManager.kt:179–186`, `LocalAdbClient.kt:80–93` | 1）在 `ensureDaemonAndConnect()` 的 `isWirelessPaired()` 分支复用 `KEY_LAST_CONNECT_PORT` 500 ms 探活兜底（与 `activateViaWirelessAdb()` `L142–144` 对齐）；<br>2）在 `LocalAdbClient.execShellAsync()`（`L82` 后）为 `rawSocket` 设置 `soTimeout = 8_000`（并在 `A_STLS` 升级后的 `tlsSocket` 同步设置），避免 5555 端口等待第 2 次 RSA 弹窗时永久阻塞协程；同时在 UI 上对 5555 首次连接给出“请在手机屏幕点击允许调试”提示 | **高 ROI / 极低风险**：显著提升 mDNS 弱环境下的自动重拉成功率，消除 5555 首次连接挂死 |
| **P1（断链自愈）** | **`CastForegroundService` 守护进程断链检测与自动恢复** | `CastForegroundService.kt:511–577` | `readDaemonLoop()` 异常退出时不再静默 `closeDaemonSocket()`：若 `webrtc.isDataPlaneActive()`，先尝试调用 `ensureDaemonConnected()` 自动重连/重拉（5555 常开或无线调试仍开启时可自动恢复并重发当前槽位 `OPEN_APP`）；若恢复失败则写入 `lastError` 并通过 `controlChannel`/信令通知 Web 端弹出“手机守护进程已退出，请重新激活”引导 | **高体验收益 / 中低风险**：杜绝投屏中途守护进程异常退出后的永久静默黑屏 |
| **P1（性能优化）** | **消除回环 IPC 3× 软件校验和与 ≥5× 全帧堆拷贝** | `CastDaemon.kt:104–107`, `CastForegroundService.kt:59, 509, 542–554`, `PacketProtocol.kt:12, 51–61`, `WebRtcCastManager.kt:345–366` | **与 `LocalSocket` 完全解耦，直接在鉴权后的 `127.0.0.1` 回环 TCP 流上实施**：内核回环 TCP 本身即有序无损，取消回环层冗余的 `0xAA55` 逐字节校验和，改用 13 字节定长二进制头 `[1B type][4B len][8B ptsUs][rawPayload]` 并复用预分配 `ByteBuffer` 读取；或由 `CastDaemon` 直接输出封装好的 `0xAA55` 内层帧给 `WebRtcCastManager` 零重算直接做 `0xFB` 切片透传（将 3 次全帧校验降为 1 次，堆拷贝从 ≥5 次降至 ≤2 次） | **显著降 CPU 与 GC 抖动 / 中低风险**：无需 `LocalSocket`/Shizuku/Ashmem 即可立即生效，同步清理 `CastForegroundService.kt:59, 509` 与 `PacketProtocol.kt:12` 的过时 `Unix socket`/`LocalSocket` 注释 |
| **P2（按需扩展）** | **可选无侵入 Shizuku 后端（服务极客与 Root+Sui 用户）** | `PrivilegeManager.kt`（新增 `ActivationMethod.SHIZUKU`） | 仅当运行时检测到设备已安装且运行 Shizuku（`Shizuku.pingBinder()`）时，在 `MainActivity` 激活卡片中额外展示「使用已运行的 Shizuku 激活」按钮；未安装设备界面零感知。通过 `Shizuku.bindUserService()` 托管 `CastDaemon` 入口，媒体流直接复用上述 P0/P1 的鉴权回环 TCP 或 Binder 传递的 `ParcelFileDescriptor` 通道 | **定向利好极客与 Root+Sui 用户 / 低打扰**：保持主链路零第三方依赖 |

---

## 5. 参考依据与局限说明

### 5.1 仓库源码核验清单
- `android/app/build.gradle.kts:58–63, 147`（`minSdk = 26`, `targetSdk = 35`, `org.conscrypt:conscrypt-android:2.10.0`）
- `android/app/src/main/java/com/niocast/privilege/PrivilegeManager.kt:12–16, 50–62, 80–128, 134–199, 215–249`
- `android/app/src/main/java/com/niocast/privilege/LocalAdbClient.kt:60–171, 173–200`
- `android/app/src/main/java/com/niocast/privilege/WirelessAdbPairingClient.kt:40–127`
- `android/app/src/main/java/com/niocast/privilege/AdbSpake2.kt:13–50`
- `android/app/src/main/java/com/niocast/privilege/AdbX509Cert.kt:15–50`
- `android/app/src/main/java/com/niocast/privilege/WirelessAdbMdns.kt:22–181`
- `android/app/src/main/java/com/niocast/service/WirelessPairingService.kt:170–313`（含 `L269–296, L307`）
- `android/app/src/main/java/com/niocast/daemon/CastDaemon.kt:34–159`（含 `L60, L129, L153`）
- `android/app/src/main/java/com/niocast/daemon/HiddenApi.kt:25–40, 82–162, 196–397, 411–516, 558–570, 614–676, 749–800`
- `android/app/src/main/java/com/niocast/daemon/AudioCaptureSession.kt:19–177`
- `android/app/src/main/java/com/niocast/service/CastForegroundService.kt:59, 319, 326, 350, 355, 403–414, 509–577`
- `android/app/src/main/java/com/niocast/protocol/PacketProtocol.kt:12, 51–75, 112–153`
- `android/app/src/main/java/com/niocast/webrtc/WebRtcCastManager.kt:54–56, 330–369`
- `android/app/src/main/java/com/niocast/ui/MainActivity.kt:285–494`
- `web/src/core/webusbActivate.ts:1–88`

### 5.2 外部权威资料来源
- Shizuku 官方用户指南：<https://shizuku.rikka.app/guide/setup/>
- Shizuku 官方仓库（核实最新上游 release `v13.6.0`，2025-05-25）：<https://github.com/RikkaApps/Shizuku>
- Shizuku-API 官方仓库：<https://github.com/RikkaApps/Shizuku-API>
- Android 官方 `TransactionTooLargeException`（Binder ~1 MB 共享缓冲上限）：<https://developer.android.com/reference/android/os/TransactionTooLargeException>
- Android 官方 ADB 文档（无线调试与 `adb tcpip`）：<https://developer.android.com/tools/adb>
- MDN WebUSB API 浏览器兼容性规范：<https://developer.mozilla.org/en-US/docs/Web/API/WebUSB_API>
- `@yume-chan/adb`（`ya-webadb`）官方仓库：<https://github.com/yume-chan/ya-webadb>

### 5.3 调研局限与结论失效条件
1. **未开展跨品牌 Android 15/16 真机实测**：关于国产 OEM 后台清理机制（HyperOS/ColorOS/OriginOS/HarmonyOS/One UI）与 Android 16 局域网权限收紧对 `CastDaemon` / `shizuku_server` 存活时长的差异，基于 AOSP 机制与公开社区实证资料，未进行物理真机长期压测（各主流品牌具体适配细节详见 `docs/research/09-android-oem-compatibility.md`）。
2. **Shizuku 生态版本时间截点**：上游 `RikkaApps/Shizuku` 最新正式版本信息截至 `v13.6.0`（2025-05-25），社区分支活跃度随时间动态变化。
3. **结论失效边界**：若未来 Android 大版本彻底收紧非 Root 无线调试拉起 `app_process`（UID `2000`）的能力、或将 `SHELL_UID` 纳入强幽灵进程查杀范围，方案 A 与方案 B 将同等受影响，需重新评估整体权限架构；反之若 Android 未来原生支持“信任 Wi-Fi 自动保持无线调试开启”，方案 A 与方案 B 的重启恢复体验将同步提升，仍不改变“内置无线调试优于强制引入 Shizuku”的结论。
