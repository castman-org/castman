# castman

**把 Android 手机上的应用并排放到车机屏幕上。** 用车机浏览器打开 castman，就能一边看导航、一边选音乐，也能直接触控操作。支持最多三个独立画面，电脑浏览器也可以作为接收端。

[产品官网](https://www.castman.org/) · [下载 Android 安装包](https://download.castman.org/download/castman-latest.apk) · [打开投屏页](https://go.castman.org/)

## 第一次投屏

请在停车后完成设置。手机需要 Android 8.0 或更高版本，首次配对和建立连接时，手机与接收端都需要能访问互联网。

1. **安装并激活。** 在手机上安装 castman。Android 11 及以上可按应用内向导使用无线调试，也可通过电脑激活。激活使用 Android 调试权限，请只在自己的设备上操作。
2. **连接同一局域网。** 将手机连上车机 Wi-Fi 热点，在车机浏览器打开 [go.castman.org](https://go.castman.org/)，并把它加入书签。
3. **扫码并选择应用。** 在手机上点「扫码配对车机」，扫描车机上的二维码。配对成功后点「开始投屏」，从应用列表选择要打开的应用。

投屏的音视频和触控数据在局域网内直接传输。云端提供网页、配对、连接信令和安装包下载。手动上传的诊断日志保留 7 天。

## 从 NIO Cast 迁移

castman 从 **1.0.0** 开始发布，使用新包名 `org.castman`。它和旧版可以同时安装，版本号分别计算。

- 先停止旧版投屏，再从迁移提示或上方下载链接安装 castman。无需提前卸载旧版。
- 在新版重新授权、激活，换用 **go.castman.org** 并重新扫码。旧网站数据、配对记录、个人偏好和应用数据不会转移。
- 确认新版能正常投屏后，再卸载旧版。如果暂时不方便迁移，选择「稍后迁移」即可继续使用旧版。

## 连接与播放

投屏中，支持新版协议的两端优先经局域网 `nc.control` 做 ICE 重协商。首次连接、通道失效后的重建、浏览器接管和解除配对仍走云端。投屏时云端心跳间隔延长到 45 秒，待机为 15 秒。断网后手机会等待系统通知网络恢复。

### 协议兼容与诊断

Web 和 Android 版本号独立。当前音视频封包只实现了 v1。链路诊断在连接前显示「待协商」，连接后显示会话选定的版本。旧端没有声明协议时沿用 v1，网页标记「兼容模式」。如果提示协议不兼容，请刷新网页、更新手机 App 后手动重试。

首次连接和 ICE 重协商都以 `negotiationId` 关联消息。Web 在 `session.negotiate.payload.protocol` 声明 `versions` 和 `capabilities`。Android 在 `offer.protocol` 返回自身声明及最高共同版本 `selected`。Web 独立校验并通过 `answer.wireVersion` 确认。只有旧网页可以省略确认字段。声明无效、没有交集或确认不一致时，结束该次协商并停止自动重试。

功能声明描述实现支持，授权状态仍由系统单独检查。新端按能力交集启用局域网重协商和通知同步。旧端保留原有 v1 行为。增加不兼容的包格式时，先实现对应版本的编码和解析，再将版本加入支持列表，保留旧版路径和混合版本回归测试。

全屏、返回应用列表或隐藏网页时，已识别的视频和信息流应用会断开虚拟屏画面输出，其他应用保留虚拟屏并暂停编码。返回窗口后会重新请求关键帧。部分视频应用可能需要手动继续播放。手机支持锁屏投屏时，可直接按电源键锁屏省电。

---

## 核心特性

1. **车机热点纯局域网直连（Zero-TURN / Zero-STUN）**
   - Web 与 Android 端均使用 `iceServers: []` 构造 WebRTC `PeerConnection`，严格仅交换本地 `typ host` 候选（支持局域网 UDP 与 ICE-TCP 被动回退），在 `<50ms` 内完成本地候选收集，无需任何公网中继或 STUN 探测。
   - **信号与数据面解耦**：Cloudflare Worker 仅用于加载 HTTPS 安全上下文（WebCodecs/WebUSB 必需）与初始房间配对/SDP 交换；投屏建立后所有音视频与反控数据 100% 走车内 Wi-Fi 热点直连，公网波动或断网不打断投屏。
   - **车机热点自适应码率（AIMD ABR）**：每 1 秒结合实时/峰值 RTT、实际接收吞吐、解码积压、手机温控与 Wi-Fi 频段遥测动态调节 H.264 CBR 码率（1.2–6.5 Mbps）与帧率（24/30/60 fps），多槽位按焦点加权分配预算，并支持手动切换「省流 1.5M/30fps · 均衡 3.5M/60fps · 高清 8M/60fps」。
   - 内置 10 秒热点直连看门狗与子网不匹配 / mDNS 隐藏检测，提供一键「授权局域网直连」及中文排查引导。
2. **多虚拟屏 3 槽位并行**
   - 内置 Android 11+「无线调试」TLSv1.3 纯本地配对（免电脑、免插线）以及本地 ADB `5555` 端口（支持电脑浏览器 WebUSB 一键激活）启动 `DisplayHostDaemon` 特权守护进程。
   - 车机大屏可同时打开最多 **3 个独立虚拟屏**（例如主屏 + 高德地图 + 音乐/抖音），支持 1x/2x 宽屏切换、全屏协商，并在控制中心提供 **手机物理熄屏投屏**（Android 8–16，保持后台应用不冻结且面板 0W 省电）。
3. **超低延迟音视频管线**
   - **独立通道拓扑**：`nc.control`（有序可靠，原始 UTF-8 JSON）、`nc.video.0..2`（按槽位隔离、`ordered=true, maxRetransmits=1` 消除跨屏队头阻塞与丢包冻结）、`nc.audio`（`ordered=true, maxRetransmits=1`）。
   - **精简二进制帧封装**：统一 `CLOCK_MONOTONIC` 时间戳，采用 16 字节 `"NV"` 视频分片头（4 KB 分片、`u16` 分片计数突破 255 上限）与 12 字节 `"NA"` 音频包头（独立 `audioSeq` 精准统计真实丢包），零冗余校验和。
   - **视频解码与 VSync 节拍**：Android 硬件 AVC CBR 低延迟编码 + 浏览器 **WebCodecs `VideoDecoder`** 动态 SPS Profile/Level 硬解探测 + 压缩态预解码缓冲队列（触控交互 0 ms 极速响应 / 静止丝滑平滑 / 影院模式音画同步）+ 单槽 `rAF` 渲染。
   - **系统内录音频**：`REMOTE_SUBMIX` 系统内录 + `MediaCodec` Opus 编码（Android 10+，48 kHz / 128 kbps / 20 ms，带静音门控）→ WebRTC `nc.audio` DataChannel → 浏览器 **WebCodecs `AudioDecoder` + `AudioWorklet` 无锁立体声环形缓冲**（±0.8% 漂移重采样、5 ms 淡入淡出防爆音，自动回退至防重叠 `AudioBufferSourceNode`），支持车机网页与手机扬声器/蓝牙一键切换。
4. **车机深度适配**
   - **方向盘实体媒体键智能路由**：维持 `MediaSession` 焦点，按当前投屏 App 自动将「上一曲/下一曲」转换为音乐切歌键、抖音/快手/小红书上下滑屏、或普通应用翻页。
   - **后台离线策略**：手机退到后台后默认保持 5 分钟在线，可在 App「更多功能与设置」中改为立即离线 / 1 / 5 / 10 / 30 分钟；回到前台即取消倒计时，投屏期间始终保持连接。
   - 自动识别车机浏览器弹出全屏横幅、按日出日落时间自动切换白天/黑夜模式，并适配车机底部常驻 Dock 安全区。
5. **Android App 应用内自动更新**
   - 启动自动检测 Cloudflare Worker `/api/app/latest` 最新版本（支持 2 分钟冷却、手动检查、跳过版本与可选最低兼容版本 `minVersionCode`）。
   - 应用内直连 Cloudflare CDN 断点续传下载（支持 HTTP `Range` / `206`）、强制 **SHA-256 完整性与签名一致性校验**，并自动引导开启「安装未知应用」权限后拉起系统安装器；投屏进行中自动避免打断并在升级后清理旧缓存 APK。

---

## 目录结构

```text
castman/
├── shared/     # 跨端共享 TypeScript 协议（NC_CMD）与 "NV"/"NA" 二进制分片编解码库
├── website/    # www.castman.org 产品官网和裸域名跳转
├── legacy/     # 从旧版固定提交生成迁移版本
├── worker/     # Cloudflare Worker（Durable Objects 房间信令/配对 + Workers KV APK 托管 + SPA 静态资源托管）
├── web/        # 车机/PC 网页客户端（Vite + TypeScript + WebCodecs + AudioWorklet + WebRTC + WebUSB ADB + 下载与手册）
├── scripts/    # CI/本地脚本（版本号校验与递增、Android KV 元数据发布与 APK 签名校验）
└── android/    # Android 手机端工程（Jetpack Compose + 内置无线调试/ADB 提权 + DisplayHostDaemon 多虚拟屏 + CastmanSessionService + 热点守护）
```

---

## 一、Cloudflare 后端与网页端一键部署

### 1. 安装依赖与验证

```bash
npm install
npm run typecheck
npm test
npm run build
```

### 2. 部署 Worker（含前端静态资源，零中继密钥配置）

无需配置任何 TURN 或 STUN 密钥，直接登录 Wrangler 并部署即可：

```bash
cd worker
npx wrangler login

# （可选）设置访问口令，保护你的私有信令与配对入口
npx wrangler secret put ACCESS_PASSCODE

# 从仓库根目录一键构建前端并发布到 Cloudflare
cd ..
npm run deploy
```

正式投屏和信令服务使用 `https://go.castman.org`，安装包使用 `https://download.castman.org/download/castman-latest.apk`。这两个域名绑定到 `castman-app`，共用独立的 `CASTMAN_RELEASES` KV。自部署前请更换域名、KV ID 和 Android 的 DEFAULT_SERVER_URL。

### 本地联调

```bash
# 终端 1：启动 Cloudflare Worker 本地服务（先将 worker/.dev.vars.example 复制为 worker/.dev.vars）
npm run dev:worker

# 终端 2：启动 Vite 前端（自动代理 /api 和 /ws 到 127.0.0.1:8787）
npm run dev:web
```

---

## 二、Android 手机端编译与激活

### 1. 编译安装 APK

用 Android Studio 打开 `android/` 目录，直接 Run 或 Build APK 安装到 Android 8.0+ 手机；也可在命令行构建：

```bash
cd android
# 需配置 ANDROID_HOME 与 JDK 21（与 CI 一致）
./gradlew :app:assembleDebug
```

### 2. 激活虚拟屏与反控权限（二选一）

* **方式 A：App 内置无线调试激活（推荐，Android 11+ 免电脑）**
  1. 手机开启「开发者选项」并连接 Wi-Fi，在 castman App 首页点击「立即自动激活（图文向导）」，按向导在步骤 2 点击「开始无线调试配对」进入系统「无线调试 → 使用配对码配对设备」。
  2. 在顶部弹出通知直接回复 6 位配对码即可自动配对并激活（通知被折叠时可展开向导底部手动输入）。
  3. 手机重启后只需开启「无线调试」，返回 App 会自动静默恢复（或点击首页「一键重新激活」），无需重新配对。
* **方式 B：网页 WebUSB 激活 `adb tcpip 5555`**
  1. 手机开启开发者选项与「USB 调试」（小米/红米需同时开启 **「USB 调试（安全设置）」**，华为（HarmonyOS 2–4）/荣耀需开启 **「仅充电模式下允许 ADB 调试」**）。
  2. 用数据线连接电脑 Chrome / Edge，打开你部署的网页端 → 打开「下载与激活指引 → WebUSB / 电脑激活」（或投屏中打开「控制中心 → WebUSB」）→ 一键下发 `adb tcpip 5555`（手机重启后需重新激活）。

### 3. 主流安卓机型与系统支持说明

| 品牌 / 系统 | 支持等级 | 推荐激活方式 | 核心设置与注意事项 |
| --- | --- | --- | --- |
| **Google Pixel / 摩托罗拉 / Nothing / 类原生 AOSP**（Android 11–15） | `完整支持` | 内置无线调试 | 触控与内录开箱即用；Android 14+ 推荐在开发者选项开启「停用子进程限制」，应用电池设为「不受限制」 |
| **小米 / 红米 / POCO**（MIUI 12–14 / HyperOS 1–2） | `需额外设置` | 内置无线调试 | 必开「USB 调试（安全设置）」（需插 SIM 卡 + 小米账号 + 联网）；通知样式改「原生样式」或分屏手动输入配对码；省电「无限制」+ 自启动 + 加锁；放行「读取应用列表」；勿盲目关闭 MIUI/系统优化 |
| **荣耀（Honor）**（MagicOS 7–9，Android 13–15） | `需额外设置` | 内置无线调试 | 独立于华为且保留原生无线调试；有线/WebUSB 激活必开「仅充电模式下允许 ADB 调试」；应用启动管理改为手动管理（自启/关联/后台全开）+ 加锁；纯净模式放行安装 |
| **OPPO / 一加 / 真我**（ColorOS 12–15 / Realme UI / OxygenOS） | `需额外设置` | 内置无线调试 | 开发者选项底部必开「禁止权限监控」；耗电管理允许完全后台行为 + 自启动 + 关联启动 + 加锁对抗墓碑冻结；放行「读取应用列表」；海外 OxygenOS 同样需开启 `Disable permission monitoring` |
| **vivo / iQOO**（OriginOS 3–5 / FuntouchOS） | `需额外设置` | 内置无线调试 | 必开「USB 调试（安全设置）」/「USB 模拟点击」；电池允许后台高耗电 + 自启动 + 加锁；开启悬浮/锁屏通知及后台 Wi-Fi 联网（通知折叠时可用分屏手动输入） |
| **三星（Samsung）**（One UI 5–7，Android 13–15） | `需额外设置` | 内置无线调试 | **One UI 6/7 必先关闭「设置 → 安全和隐私 → 自动拦截程序」**（否则拦截 APK 侧载与 USB ADB）；电池设为「不受限制」并移出休眠/深度休眠列表、加入「从不自动休眠」；投屏勿同开 Samsung DeX |
| **魅族 / 努比亚（红魔）**（Flyme / MyOS / RedMagic OS） | `需额外设置` | 内置无线调试 | 魅族开启「允许安全输入」/临时关闭「Flyme 支付保护」并允许后台运行；努比亚/红魔关闭「应用冻结/休眠优化」（NeoPower）并允许后台运行 + 加锁 |
| **华为（HarmonyOS 2–4 / EMUI 兼容安卓版）** | `有限支持` | WebUSB / 电脑 `5555` | 保留 AOSP 兼容层可用，但多数机型无原生无线配对入口，优先用 WebUSB / 电脑 `adb tcpip 5555` +「仅充电模式下允许 ADB 调试」（重启需重做）；应用启动管理改为手动管理 + 加锁；纯净模式放行安装 |
| **华为（HarmonyOS NEXT 5.0+ 纯血鸿蒙）** | `不支持` | — | 系统已移除 AOSP / ART / ADB（改用 `hdc` 与 `.hap` 生态）；无法原生安装 APK，即使通过「卓易通」/「出境易」沙箱容器也无法获取宿主机 ADB、屏幕采集、触控注入或系统内录音频权限 |

> **Android 版本分层提示**：推荐 **Android 11–15**（免电脑无线激活 + 完整系统内录 + 多虚拟屏）；**Android 10** 与 **Android 8–9** 需使用 WebUSB / 电脑 `adb tcpip 5555`，且 **Android 8–9** 缺少系统内置 Opus 编码器导致网页内录音频不可用（可切手机/蓝牙播放）；**Android 16** 存在上游虚拟屏/音频安全变更，当前为有限支持。详细图文设置见网页端 **「使用手册 → 机型与品牌设置」**，完整技术调研见 [`docs/research/09-android-oem-compatibility.md`](docs/research/09-android-oem-compatibility.md)。

---

## 三、GitHub Actions 自动部署与 APK 托管（CI/CD）

[castman-org/castman](https://github.com/castman-org/castman) 的 `main` 推送与 PR 仅运行 `ci.yml`，不会每次提交都发版。两端待发布版本号分别保存在仓库中，由推送对应的 Git Tag 自动触发发布：

- **Web / Worker 版本**：存放在 [`web/package.json`](web/package.json)（与 `package-lock.json` 同步），始终记录下一个待发布版本。
- **Android 版本与更新说明**：存放在 `android/version.properties`（`versionName` 与 `versionCode`）和 `android/release-notes.txt`（可选填写；留空时自动汇总自上次发版以来的提交说明）。

当某端改动经确认需要发版且 `main` 上的 `ci.yml` 通过后，按需触发对应发布流程（必要时先用 `node scripts/release-version.mjs set ...` 调整为 MINOR/MAJOR 版本）：

1. **Web 发布（`deploy-web.yml`）**：在目标 `main` 提交上推送 `web-v<X.Y.Z>` 标签（如 `git tag web-v1.1.2 && git push origin web-v1.1.2`）。工作流会校验标签与 `web/package.json` 一致、构建并部署到 Cloudflare Workers（不生成 GitHub Release），发布成功后自动向 `main` 提交下一个补丁版本。
2. **Android 发布（`release-android.yml`）**：在目标 `main` 提交上推送 `castman-v<X.Y.Z>` 标签（如 `git tag castman-v1.0.6 && git push origin castman-v1.0.6`）。工作流校验标签、构建并验证签名 APK、创建 GitHub Release 上传安装包，并将轻量元数据写入 Cloudflare KV（由 Worker 代理流式回源 GitHub Release 并通过 Cloudflare Edge Cache 提供断点续传与加速下载，不再把 20 MB APK 分片写入 KV），随后自动向 `main` 提交下一个补丁版本、`versionCode + 1` 并重置 `android/release-notes.txt`。
3. `deploy-website.yml` 部署 `www.castman.org` 和 `castman.org` 跳转，按需手动触发；部署前会校验 APK 与信令健康状态。
4. `release-legacy.yml` 单独构建旧包名 `com.niocast.cloud`，基于 `2b49eca` 加入迁移提示，仅写入原 KV 和 `niocast-edge`。首次过渡包 `1.0.55`（155）。旧版用户可以稍后迁移。确认新版已激活并扫码投屏成功后再卸载旧版。原数据、授权和配对不会迁移。保留旧站和更新入口，停止服务需另行决定。

新旧 KV 的额度按账号共享。日志保留 7 天，APK 和日志不使用 R2。回滚网页用对应 Worker 的历史部署；Android 修复必须使用更高 versionCode，不能混用两个渠道的安装包。

### 需在 GitHub 仓库配置的 Secrets / Variables

* **Repository Secrets**：
  * `CLOUDFLARE_API_TOKEN`：Cloudflare API Token（权限需包含 `Account: Workers Scripts (Edit)`、`Account: Workers KV Storage (Edit)`、`Account: Account Settings (Read)`，以及自定义域名所在 Zone 的 `Zone: Workers Routes (Edit)`）
  * `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID
  * `ANDROID_KEYSTORE_BASE64`：Release 签名 `.jks` 文件的 Base64 编码
  * `ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`：签名证书密码与别名

---

## 四、车机上日常使用技巧

1. **手机连接车机 5 GHz Wi-Fi 热点**：上车后让手机自动连接车机热点（优先 5 GHz 频段以避开 2.4 GHz 蓝牙共存干扰），打开车机书签即可极速局域网直连。
2. **扫码配对与待机直连**：首次用手机 App「扫码配对车机」绑定后，房间已在本车机浏览器本地固定（将当前域名加入书签即可，无需每次扫码或手输房间号）；下次打开即见「已绑定设备」待命卡片，点「开始投屏」即可秒连；点击顶栏左上角车机名称胶囊还可自定义车辆标识名，并自动附带浏览器实例后缀（如 `Chrome · 7F3A`）便于区分同一车机上的多个浏览器。
3. **App Launcher、左侧 Dock 与全屏模式**：投屏后可在 App Launcher 长按图标固定到左侧 Dock（在 Dock 长按固定图标可移除）；多屏支持 1x/2x 宽屏、横竖屏、双横屏上下排列、拖动交换位置与顶栏「全屏模式」，全屏后右上角常驻「退出全屏」按钮，车机触屏可直接点按退出（`Esc` 仍可用）；打开「控制中心 → 链路诊断」（或直接点击顶栏右侧版本号）可实时查看 `热点 LAN 直连`、RTT、Wi-Fi 频段/RSSI、帧率与 `audioSeq` 统计，并支持「授权局域网直连」与「上传诊断日志」。
4. **车机方向盘切歌 / 刷抖音**：投屏启动后，车机方向盘的上一曲/下一曲会自动对 QQ 音乐/网易云/B站发送媒体键，对抖音/快手/小红书自动执行上下滑屏。

---

## 开源协议

Copyright (C) 2026 castman-org

本项目基于 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE) 开源发布。
