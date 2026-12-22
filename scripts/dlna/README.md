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
