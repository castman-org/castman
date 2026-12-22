# CastMan DLNA PoC

仅用于可信手机和桌面 Chrome 的开发测试。接收器只响应来自同一手机 wlan0 IPv4 的请求。
手机上其他 App 也可能发起请求。请使用隔离的浏览器配置，测试结束后关闭页面。
浏览器开发者工具的网络记录可能包含签名地址，请勿分享原始日志。

## USB 路径

在仓库根目录运行。需要 Node 22.18+、JDK 21、Android SDK 35、Build Tools 35.0.0、
ADB 和一台连接 Wi-Fi 的已授权 Android 手机。无需替换现有 APK。

```sh
npm ci
bash scripts/dlna/usb.sh
```

打开终端打印的完整本机地址（含临时密钥）。哔哩哔哩播放普通视频时选择 TV →
CastMan PoC。手机独立进程通过 ADB 把最近一次 URI 传给本地开发服务，浏览器每秒取一次。
不经过 CastMan 云端。进程最长运行 15 分钟，不要同时运行 Debug APK 的接收器。

## WebRTC 路径

安装本项目 Debug APK，启动 `npm --prefix web run dev -- --host 127.0.0.1`。
先打开 `http://127.0.0.1:5173/dlna.html`，在同一浏览器另一标签打开
`http://127.0.0.1:5173/?dlna=1` 并正常配对连接。开发页在控制通道就绪后请求启动
Debug 接收器，收到结果后经同源 BroadcastChannel 交给测试页。仅开一个测试会话。
断开投屏会关闭接收器。正式构建不含接收器或测试页。

## 可控视频对照

```sh
ffmpeg -f lavfi -i testsrc2=size=640x360:rate=24 -t 4 -c:v libx264 -movflags +faststart web/test-poc.mp4
```

手动输入同源的完整地址，例如 USB 模式下的 `http://127.0.0.1:5174/test-poc.mp4`。
应绘制 96 帧，结束后删除生成的测试文件。可在同一手机上向 SSDP 返回的 LOCATION
所在主机和端口 POST 到 /AVTransport，使用 SetAVTransportURI 将上述地址作为 CurrentURI，
测试从接收器到浏览器的完整路径。这里的 127.0.0.1 由桌面浏览器访问。

仅测试 H.264 MP4 视频轨，最多读取 64 MiB。按解码时间送帧，输出后立即绘制并释放。
不实现音频、Seek、事件订阅、完整服务描述、代理或转码。收到 URI 就开始尝试读取，
Play 响应不代表浏览器播放成功。Fetch 受浏览器跨域、混合内容和平台授权约束。

## 模拟器中转实验

这条路径独立于上面的 URI 直传实验。使用专用 Android 模拟器（仅一台在线、wlan0 启用）、
JDK 21、桌面 Chrome、Node 22.18+ 和项目依赖。在仓库根目录运行：

```sh
npm ci
(cd android && ./gradlew :app:assembleDebug)
adb -e install -r android/app/build/outputs/apk/debug/app-debug.apk
node scripts/dlna/relay.mjs bili --check --fast
```

脚本只使用 adb -e，会停止模拟器中的 org.castman 并启动 Debug 专用 Activity。
它使用应用私有文件交换 SDP，页面仅监听 127.0.0.1:5175。不要转发带临时密钥的地址。
不走正式配对服务，不依赖设备激活。仅测试桌面 Chrome。

- `bili` 从模拟器请求公开视频 BV1xx411c7mD 的低清 MP4。模拟发送端用本机 SSDP
  发现接收器并发送 SetAVTransportURI。接收器验证收到的 URI 后通过 HTTPS 读取视频。
  依赖平台允许匿名访问，HTTP 失败直接报告，不回退到样片。
- `dlna` 等待同机应用在 120 秒内发出真实投屏请求，只接受 bilivideo.com 子域的标准端口，
  不跟随重定向。此模式需要另行安装视频客户端。
- `node scripts/dlna/relay.mjs fixture /path/to/test-poc.mp4 --check` 会先通过 ADB
  将小型 MP4 放入模拟器的应用私有目录，然后由 Android 读取并走同一个 DataChannel。
- 不带 `--check` 时，打开终端打印的地址手工测试，刷新即可启动新会话。测试后关闭标签页，
  停止脚本并执行 `adb -e shell am force-stop org.castman`。如果系统 VPN 导致 Chrome
  只枚举虚拟网卡，优先使用自动验收。
- `--check` 使用独立的无头 Chrome 和模拟媒体设备，让测试进程能枚举本地网卡，无需真实麦克风。
  5 分钟内须完成播放，遇到页面或网络错误、数据量不符会失败。长片加 `--fast` 跳过
  实时等待并检查 MP4 声明的样本数与 Canvas 绘制帧数，显示的 fps 是吞吐量。

媒体仅经无 STUN/TURN 的可靠有序 DataChannel `poc.mp4` 传送。浏览器按需拉取，每批至多
8 × 16 KiB，逐批核对累计字节数。浏览器复用 MP4Box、WebCodecs、Canvas2D 播放器，
仅支持单段、不超过 64 MiB 的 H.264 MP4。此实验不把签名 URL 传给浏览器。

## 第三阶段 · AAC、时钟和跳转

沿用上面的模拟器、Debug APK 和桌面 Chrome。通过独立的 `--av` 开关启用，和第二阶段
的 `--fast` 不同时使用。真实视频仍由模拟器内的测试发送端发起 SSDP 和 SOAP。

```sh
node scripts/dlna/relay.mjs bili --av --check
node scripts/dlna/relay.mjs bili --av
```

手动模式打开终端打印的临时地址，点「播放」启动 Web Audio，拖动进度条后松手跳转。
手动模式只测试浏览器控制，未向手机遥控界面回传状态。

使用 ffmpeg 创建带 48 kHz 双声道 AAC 的 12 秒测试源。下例在 macOS 或 Linux 上运行：

```sh
for spec in 1280x720:30 1920x1080:30 1920x1080:60; do
  out="/tmp/cast-av-${spec%:*}-${spec#*:}.mp4"
  ffmpeg -f lavfi -i "testsrc2=size=${spec%:*}:rate=${spec#*:}" \
    -f lavfi -i sine=frequency=880:sample_rate=48000 -t 12 \
    -c:v libx264 -preset veryfast -crf 24 -g "${spec#*:}" -pix_fmt yuv420p \
    -c:a aac -ac 2 -movflags +faststart "$out"
  node scripts/dlna/relay.mjs fixture "$out" --av --check
done
```

- Android 将浏览器请求的 512 KiB 对齐偏移映射成 HTTP Range，检查 206、Content-Range
  与总长。每次只处理一个请求，分片最长 16 KiB。文件模式使用本地随机读取，不测 CDN。
- 浏览器只缓存最多 12 个压缩数据块。MP4Box 读取前置索引，按编辑列表对齐时间戳。
  从目标前的关键帧恢复解码，跳过目标前画面。WebCodecs 处理 AAC 和 H.264，
  Web Audio 调度 PCM，视频帧按音频时钟绘制后立即释放。
- 仅适用于单段 H.264 + AAC、索引位于前 4 MiB、总长不超过 64 MiB 的普通 MP4。
  不覆盖直播、加密内容、任意多段编辑列表或音轨切换。
- 自动测试检查音频信号、暂停期间音频时钟冻结、恢复、前跳至 70%、退回第 1 秒、停止。
  对照样片还检查播至片尾和重播。设置 `RELAY_NARROW=1` 切换至 390 × 844，
  设置 `RELAY_SCREENSHOT=/tmp/relay.png` 保存截图。截图可能包含视频内容。
- `peak` 是浏览器音频图内采样的峰值，不能验证硬件扬声器。时间单位为秒。
  `p95` 统计最近最多 600 个已绘制帧相对音频时钟的绝对偏差，`maxError` 为本次起播或跳转后的最大偏差。
  `dropped` 统计主动跳过的过晚帧，`gaps` 统计音频尚未结束时排程耗尽的次数。
  帧率是 Canvas 绘制速率，不代表屏幕实际刷新率。

4K60 压力测试使用单独的限码率样片。控制验收成功不等于实时满帧，需单独查看
`end` 记录里的 `drawn`、`dropped`、`fps` 和时钟偏差。12 秒样片从第 1 秒重定位到片尾，
60 fps 的预期帧数为 660。

```sh
ffmpeg -f lavfi -i testsrc2=size=3840x2160:rate=60 \
  -f lavfi -i sine=frequency=880:sample_rate=48000 -t 12 \
  -c:v libx264 -threads 3 -preset ultrafast -b:v 12M -maxrate 16M -bufsize 24M \
  -g 60 -pix_fmt yuv420p -c:a aac -ac 2 -movflags +faststart /tmp/cast-av-3840x2160-60.mp4
node scripts/dlna/relay.mjs fixture /tmp/cast-av-3840x2160-60.mp4 --av --check
```

## 第四阶段 · 配对会话与双向控制

将 DLNA 媒体中转与 WebCodecs 播放器接入 CastMan 现有配对和 WebRTC 会话，仅在 Debug 构建和本地 Vite 开发页（`/?dlna=paired`）启用，不影响正式构建和正式协议。

前置准备（在仓库根目录执行，使用已启动且启用 `wlan0` 的 `Pixel_API_35` 模拟器）：

```sh
adb -e install -r android/app/build/outputs/apk/debug/app-debug.apk
bash scripts/dlna/controller.sh
adb -e reverse tcp:5173 tcp:5173
```

在两个终端分别启动本地 Worker 与 Vite 开发服务器：

```sh
npm --prefix worker run dev -- --local --port 8787 --ip 127.0.0.1
npm --prefix web run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

然后运行端到端验证脚本（可选 `RELAY_SCREENSHOT` 与 `RELAY_NARROW_SCREENSHOT` 保存截图）：

```sh
RELAY_SCREENSHOT=/tmp/cast4-live.png RELAY_NARROW_SCREENSHOT=/tmp/cast4-narrow.png node scripts/dlna/paired.mjs
```

- **验证链路**：`?dlna=paired` 通过现有配对和 `PeerConnection` 协商 `debug.dlna.start`（`mediaVersion: 1`），复用同一连接的独立 `debug.dlna.av1` DataChannel 传输媒体分段和播放状态；
- **双向同步**：模拟 DLNA 控制端（`Controller.java` 经 `app_process` 在模拟器上运行）与浏览器播放器交替执行 `Play`、`Pause`、`Seek`、窄屏拖动进度条、二次 `SetAVTransportURI` 换片及 `Stop`，并通过 `GetTransportInfo` 与 `GetPositionInfo` 核对状态、时长与进度；结束投屏后验证 SSDP 接收器被注销；
- **测试边界**：仅用于 Debug/开发调试；使用模拟 DLNA 控制端和公开的哔哩哔哩 MP4（沿用单段、不超过 64 MiB 限制），未覆盖真实第三方视频客户端或真实车机硬件，不触发正式发布。

## 第五阶段 · 大文件 / 尾置索引 / HLS 与真机 App 探测

- **解除 PoC 限制**：MP4 容量上限提升至 8 GiB，支持任意安全公网 HTTP/HTTPS 媒体（含重定向校验与内网 SSRF 防护），支持尾置 `moov` 索引跳跃探测。
- **UPnP 完整性与遥控扩展**：补充 `AVTransport.xml`、`ConnectionManager.xml`、`RenderingControl.xml` SCPD、`SUBSCRIBE/UNSUBSCRIBE` GENA 响应、`RenderingControl` 音量/静音双向同步，以及 DIDL-Lite `<dc:title>` 标题解析。
- **HLS（M3U8）支持**：新增 Android `HlsPlaylist` / `HlsRelay` 与浏览器 `hlsTs.ts`（零依赖 MPEG-TS 解复用 + fMP4 分片解封装），支持 `node scripts/dlna/relay.mjs fixture /path/to/index.m3u8 --av --check` 验收。
- **无损真机 4-App 探测工具**：通过独立 `app_process` 进程运行（不覆盖手机上已安装的正式版 `org.castman`），对收到投屏请求与媒体地址进行脱敏实时诊断：

```sh
bash scripts/dlna/probe-apps.sh -s <真机序列号>
```

加 `--self-test` 可在真机硬件上非侵入验证 SSDP、SCPD、GENA 与音量/标题 SOAP 接口。
