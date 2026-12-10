# NIO Cast — 公网多屏车机投屏中控

一款支持**公网直连与中继穿透**的 Android → 车机/电脑网页多屏投屏与反控方案，采用 **Cloudflare 全托管（Workers + Durable Objects + Realtime TURN）** 架构，解决「手机连接车机热点时局域网隔离不通、又不想让车机连手机热点」的痛点。

---

## 核心特性

1. **公网穿透（支持车机热点 AP 隔离场景）**
   - 手机与车机网页端默认交换全部 WebRTC ICE 候选（`host` 局域网直连 + `srflx` STUN 公网打洞 + `relay` **Cloudflare Realtime TURN** UDP 3478/443 & TLS TCP 443）。
   - 同一局域网通畅时自动走 `LAN 直连`；一旦车机热点开启客户端隔离或处于 4G/5G 对称 NAT，自动无缝切换至 Cloudflare TURN 中继，并在网络切换时自动触发 ICE Restart。
   - **公网自适应码率（ABR）**：根据当前链路类型（`host`/`srflx`/`relay`）、RTT、活跃虚拟屏数量与解码器积压自动调节 Android H.264 编码器码率（600Kbps–5.5Mbps）与帧率，同时支持手动切换「省流 / 均衡 / 高清」。
2. **多虚拟屏 3 槽位并行**
   - 内置 Android 11+「无线调试」TLSv1.3 纯本地配对（免电脑、免插线）以及本地 ADB `5555` 端口（支持电脑浏览器 WebUSB 一键激活）启动 `CastDaemon` 特权进程。
   - 车机大屏可同时打开最多 **3 个独立虚拟屏**（例如主屏 + 高德地图 + 音乐/抖音），支持 1x/2x 宽屏切换、全屏协商与手机物理熄屏投屏。
3. **超低延迟音视频管线**
   - 视频：不可靠无序 `RTCDataChannel` + 双层 `0xFB`/`0xAA 0x55` 二进制分片协议 + 浏览器 **WebCodecs `VideoDecoder`** 硬件解码直绘 `<canvas>`。
   - 音频：`REMOTE_SUBMIX` 系统内录 + `MediaCodec` Opus 编码（Android 10+，48kHz / 96kbps / 20ms）→ 不可靠无序 WebRTC `audioChannel` DataChannel → 浏览器 **WebCodecs `AudioDecoder` + WebAudio `AudioContext`** 低延迟播放，支持车机网页与手机扬声器/蓝牙一键切换。
4. **车机深度适配**
   - **方向盘实体媒体键智能路由**：通过极低音 WAV 锚点维持 `MediaSession` 焦点，按当前投屏 App 自动将「上一曲/下一曲」转换为音乐切歌键、抖音/快手/小红书上下滑屏、或普通应用翻页。
   - 自动识别车机浏览器弹出全屏横幅、按日出日落时间自动切换白天/黑夜模式。
5. **Android App 应用内自动更新**
   - 启动自动检测 Cloudflare Worker `/api/app/latest` 最新版本（支持 30 分钟防抖、手动检查、跳过版本与可选最低兼容版本 `minVersionCode`）。
   - 应用内直连 Cloudflare CDN 断点续传下载（支持 HTTP `Range` / `206`）、强制 **SHA-256 完整性与签名一致性校验**，并自动引导开启「安装未知应用」权限后拉起系统安装器；投屏进行中自动避免打断并在升级后清理旧缓存 APK。

---

## 目录结构

```text
android-screen-cast/
├── shared/     # 跨端共享 TypeScript 协议与 0xFB / 0xAA55 二进制分片编解码库
├── worker/     # Cloudflare Worker（Durable Objects 信令/配对 + Cloudflare TURN 凭据签发 + Workers KV APK 托管 + 静态资源托管）
├── web/        # 车机/PC 网页客户端（Vite + TypeScript + WebCodecs + WebRTC + WebUSB ADB + 下载与用户手册）
├── scripts/    # CI/本地脚本（如 APK 分片原子上传至 Cloudflare Workers KV）
└── android/    # Android 手机端工程（Jetpack Compose + 内置无线调试/ADB 提权 + CastDaemon 多虚拟屏 + WebRTC）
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

### 2. 创建 Cloudflare Realtime TURN 密钥（公网穿透必需）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Calls / Realtime** → **TURN** → 创建一个新的 TURN App / Key。
2. 记下生成的 `TURN_KEY_ID` 和 `TURN_KEY_API_TOKEN`（Cloudflare TURN 每月提供 generous 免费流量额度）。

### 3. 配置 Secrets 并部署 Worker（含前端静态资源）

```bash
cd worker
npx wrangler login
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN

# （可选）设置访问口令，防止他人消耗你的 TURN 流量
npx wrangler secret put ACCESS_PASSCODE

# 从仓库根目录一键构建前端并发布到 Cloudflare
cd ..
npm run deploy
```

部署完成后，你会获得类似 `https://niocast-edge.<your-subdomain>.workers.dev` 的地址——**它同时托管了车机网页端与公网信令/TURN 接口**。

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
# 需配置 ANDROID_HOME 与 JDK 17（Android Studio 内置 JBR 可直接用作 JAVA_HOME）
./gradlew :app:assembleDebug
```

### 2. 激活虚拟屏与反控权限（二选一）

* **方式 A：App 内置无线调试激活（推荐，Android 11+ 免电脑）**
  1. 手机开启「开发者选项」并连接 Wi-Fi，在 NIO Cast App 内点击「无线调试配对」进入系统「无线调试 → 使用配对码配对设备」。
  2. 在顶部弹出通知直接回复 6 位配对码即可自动配对并激活（通知被折叠时可展开 App 内手动输入）。
  3. 手机重启后只需开启「无线调试」并点击 App 内「一键无线激活」，无需重新配对。
* **方式 B：网页 WebUSB 激活 `adb tcpip 5555`**
  1. 手机开启开发者选项与「USB 调试」（小米/红米需同时开启 **「USB 调试（安全设置）」**，华为（HarmonyOS 2–4）/荣耀需开启 **「仅充电模式下允许 ADB 调试」**）。
  2. 用数据线连接电脑 Chrome / Edge，打开你部署的网页端 → 点击左侧「激活」→ 一键下发 `adb tcpip 5555`（手机重启后需重新激活）。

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

> **Android 版本分层提示**：推荐 **Android 11–15**（免电脑无线激活 + 完整系统内录 + 多虚拟屏）；**Android 10** 与 **Android 8–9** 需使用 WebUSB / 电脑 `adb tcpip 5555`，且 **Android 8–9** 缺少系统内置 Opus 编码器导致网页内录音频不可用（可切手机/蓝牙播放）；**Android 16** 存在上游虚拟屏/音频安全变更，当前为有限支持。详细图文设置见网页端 **「手册 → 机型支持与品牌设置」**，完整技术调研见 [`docs/research/09-android-oem-compatibility.md`](docs/research/09-android-oem-compatibility.md)。

---

## 三、GitHub Actions 自动部署与 APK 托管（CI/CD）

本项目已配置 3 套 GitHub Actions 工作流（位于 `.github/workflows/`）：

| 工作流 | 触发条件 | 作用 |
| --- | --- | --- |
| `ci.yml` | PR 合入 `main` | 校验 TypeScript 类型、运行全仓单元测试与 Android Debug 构建测试 |
| `deploy-web.yml` | 推送 `main`（改动 `web/`、`worker/`、`shared/`）或手动触发 | 自动测试、构建前端并部署到 Cloudflare Workers |
| `release-android.yml` | 推送 `main`（改动 `android/`）、推送 `v*` 标签或手动触发 | 自动运行 Android 单测、编译签名 Release APK、分片上传至 Cloudflare Workers KV（网页 `/download/niocast-latest.apk` 直链下载），并在打 Tag/手动触发时发布 GitHub Release |

### 需在 GitHub 仓库配置的 Secrets / Variables

* **Repository Secrets**：
  * `CLOUDFLARE_API_TOKEN`：Cloudflare API Token（权限需包含 `Account: Workers Scripts (Edit)`、`Account: Workers KV Storage (Edit)`、`Account: Account Settings (Read)`，以及自定义域名所在 Zone 的 `Zone: Workers Routes (Edit)`）
  * `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID
  * `ANDROID_KEYSTORE_BASE64`：Release 签名 `.jks` 文件的 Base64 编码
  * `ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`：签名证书密码与别名
* **Repository Variables**：
  * `DEFAULT_SERVER_URL`：可选，构建 APK 时注入的默认服务地址（例如 `https://nio-cast.your-domain.com`）

---

## 四、车机上日常使用技巧

1. **固定房间号收藏**：在车机浏览器打开 `https://<你的域名>/?room=mycar2026` 并加入书签；手机端填入同样的 `mycar2026`，以后上车点开书签即可秒连，无需每次扫码。
2. **查看当前走的是局域网还是公网 TURN**：点击左侧「网络」按钮可实时查看 `LAN 直连 (host)` / `公网 STUN P2P (srflx)` / `公网 TURN 中继 (relay)`、RTT 延迟与音频丢包统计。
3. **车机方向盘切歌 / 刷抖音**：投屏启动后，车机方向盘的上一曲/下一曲会自动对 QQ 音乐/网易云/B站发送媒体键，对抖音/快手/小红书自动执行上下滑屏。
