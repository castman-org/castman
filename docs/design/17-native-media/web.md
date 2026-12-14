# 车机渲染、输入和多屏调度

按 [协议](protocol.md) 执行。本文定义 M1 的首帧实验、M2 的单槽接收器和 M3 的三槽调度。基线为 `a1b54d8`。保留现有窗口外观、操作习惯、主题、Dock 和全屏安全区，所有数字均为首轮试验参数。

## 1. 改动边界

| 现有入口 | 开发任务 |
|---|---|
| [webrtc.ts](../../../web/src/core/webrtc.ts) | 提取 `TrackRegistry`，在应用第二轮远端 SDP 前挂好 `ontrack`。用本次 PC 和实际 `transceiver.mid` 查协议映射，允许映射和事件任意先后，缺映射先隔离。拒绝重复分配、轨道种类错误和已结束轨道。禁止依赖数组顺序或 `streams[0]`。 |
| [displaySlot.ts](../../../web/src/core/displaySlot.ts) | 每个 `DisplaySlot` 保留一个稳定 `screenWrap`，新增 `SlotRenderer` 接口，含准备、绑定、等待有效帧、提交、暂停、释放。DC 实现复用 `SlotVideoDecoder` 和 Canvas。原生实现只给本槽 `video.srcObject` 赋 `new MediaStream([track])`。 |
| [main.ts](../../../web/src/main.ts) | 把 `onVideoPacket`、首帧通知、统计和 `syncSlotVisibility` 接到逐槽状态机。webrtc.ts 现有 `hasRenderedFrameThisSession` 不能代表后开槽位就绪。实验槽的超时只交给本槽协议，禁止触发旧的全局首帧断连。激活、列表、方向盘、通知和物理息屏继续使用已有入口。 |
| [inputController.ts](../../../web/src/core/inputController.ts)、[main.css](../../../web/src/styles/main.css) | 指针捕获和 `touch-action:none` 迁到稳定交互面，图像层不接收指针。复用 `.display-canvas` 的填满容器、居中和 `object-fit:contain`。工具栏、输入框和拖动把手不属于投屏命中区。 |

原生元素设 `muted`、`autoplay`、`playsInline`，不挂音轨。处理 [play()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play) 的异步拒绝，已知播放失败立即上报。切换期间保持元素有尺寸且可参与合成，在其上方使用现有槽位背景完全遮盖，禁止用 `display:none` 等待首帧。M1 的临时测试元素藏在现有 DC 图像层后，若浏览器阻止合成，实验记录为未通过。

## 2. 首帧和旧内容隔离

以下切换步骤在 M1 的 probe 模式下仅作用于合成测试对象，绝不关闭、遮盖或冻结业务 DC。每个异步任务捕获不可变键 `K=(sessionId,stageId,generation,layoutRevision,routeEpoch)` 和接收器实例。包括播放 Promise、解码回调、定时器、媒体事件和统计采样。任一不符即丢弃并释放引用。**只比对 K 仍挡不住同一 MID 上残留的上一应用视频**，RTP 画面没有业务代次。以下标记法须先在 M1 证实，失败保持 DC。

1. 收到 `prepare` 后立即封锁本槽输入、取消在途手势、遮盖画面、清空旧 Canvas 和拼帧队列、停旧回调，再回 `prepared`。切换前关闭旧解码器，卸载旧视频的 `srcObject`，保留 PC 拥有的接收轨道。关闭、撤权、接管、PC 更换立即作废 K。布局换位仅移动 DOM，槽位身份不变。
2. 收到 `bound` 后使用 Android 确认的输出尺寸。DC 路径要求 NV2 分片 `routeEpoch` 匹配，重置 assembler 和 decoder，等有效配置及 IDR 实际绘制。原生路径在遮罩内开始标记验证。两者均在确认本代画面后回 `presented`，只在收到匹配 `commit` 后撤遮罩并开放输入。原生从 `bound` 到 Android 收到 `presented` 共用 3 秒，所有重试均在此预算内。
3. 原生提交后停止像素读回。关闭槽位时注销 `resize`、播放事件、观察器、回调与定时器，清空临时位图。不可 `track.stop()` 破坏后续复用。切换失败保持遮罩，按 [Android 附录](android.md) 和协议切回新路径代 DC，不自行重开投屏。

### M1 必做实验：一次性图案

发送端与真实视频共用同一发送器、尺寸、方向、纹理类型和单调递增时间线。切源时排空旧任务，先送图案，收到 `markerSeen` 后只允许本代业务纹理。Android 必须先确认本代源已真正产出有效内容。新应用未就绪时不能拿旧应用最后一帧补交。图案验证传输边界，无法证明 Android 当前前台应用身份。

- `bound.frameToken` 为每次新生成的 16 位小写十六进制字符串。画面按最终显示方向分为 12×12 个等相对尺寸矩形，铺满编码区域，左上角起，黑为 0、白为 1。最外圈取 `(row+col)%2`，行列从 0 开始。内圈 10×10 按行展开，依次写入魔数 `D36A`、64 位 token、16 位 CRC、四位尾码 `1011`，字节大端、位从高到低。CRC-16/CCITT-FALSE 只算魔数与 token 共 10 个二进制字节，初值 `FFFF`、多项式 `1021`、不反射、不异或输出。测试向量 `0123456789abcdef` 得 `ECA6`。
- 每 100 ms 送一次图案。Web 通过 [requestVideoFrameCallback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) 观察同一轨道的合成提交。仅在验证期、提交计数增加且距上次读回 ≥50 ms 时，将视频内容缩至临时 96×96 Canvas。取每格中心 4×4 平均亮度，≤80 判黑，≥175 判白，区间内标未知。全部比特匹配才回 `markerSeen` 并回显 `frameToken`。禁止保存、上传图像或把 token 写入日志。
- 之后仍逐次检查候选。外圈匹配 ≥32/44 位、魔数匹配 ≥13/16 位、检测出其他 token 或疑似破损图案，均重置业务帧计数并继续遮盖。至少连续两次独立提交内容非图案、尺寸匹配且 `presentedFrames` 前进，才认可有效画面。静态画面由 Android 补交同代首帧。提交计数回退、轨道替换或读回失败立即终止本次验证。无回调 API、设备无法读回、无法区分占位帧与真实源时禁用该设备的原生路径。不能仅凭 `loadedmetadata`、`ontrack`、统计增长或延时猜测。

从标记到首张业务画面必须保持轨道与媒体时钟连续。可读 `rtpTimestamp` 时按 32 位回绕比较，只接受相对上一已确认提交向前推进且差值小于半周期的时间戳。否则要求同一元素的 `mediaTime` 严格递增。任何重置、来源不明的跳变或 SSRC 替换均中止，不凭时间戳单独认定来源。

此方法是兼容性实验，不提供密码学证明。M1 必测低码率缩放、转屏、重排序、图案损坏、同尺寸换应用、静止首帧和主线程卡顿。只要出现图案泄漏或旧内容解遮罩，该组合禁止升级。原生提交事件也不等于面板实际亮起，端到端测量按[验收文档](acceptance.md)录像复核。

## 3. 布局与输入

继续用 [slotLayout.ts](../../../web/src/core/slotLayout.ts) 的组合约束。竖屏至多 3 槽、合计 4 个宽度单位；仅横屏至多 2 槽上下排列；混排仅允许 1x 竖屏加一横屏。内容尺寸取当前已提交媒体的 `videoWidth/Height` 或 Canvas 像素尺寸。调用 `computeContainedContentRect` 计算 CSS 内容框。图像尺寸变化、容器缩放、拖动交换、滚动、横竖屏、切全屏时同步失效坐标缓存。业务布局未确认时不放行输入。

业务槽自首次 prepare 起使用以下协议，实验探测不修改输入。协议 v1 复用 `input.pointer`，带 K 全字段和 `gestureId`、`seq`，两者为正安全整数。前者在本槽单调递增，后者每手势从 1 开始。以下为一次移动示例。

```json
{"cmd":"input.pointer","action":"move","sessionId":"f3f6b678-30c0-44e0-a894-9721f79ed511","stageId":"stage-1","generation":2,"layoutRevision":4,"routeEpoch":7,"gestureId":83,"seq":6,"pointerId":1,"viewportW":450,"viewportH":800,"x":225,"y":400,"fullscreen":false}
```

- 视口为剔除黑边后的 CSS 宽高，坐标是相对内容框左上角的位置。黑边不触发按下，移出时取消。Android 检查有限数、合法尺寸和范围，按 `x * logicalW / viewportW` 映射后夹到有效像素，Y 同理。示例映射到 900×1600 逻辑屏即 (450,800)。不要再乘 DPR 或重复旋转。
- M2 全走 `nc.control`。M3 双方协商 unreliableMove 成功后仅 `move` 可走 `nc.input`（无序、零重传）。每动画帧最多发送一次最新位置，排队超过 16 KiB 时覆盖待发位置。通道不可用回到可靠通道并继续合并。按下、抬起、取消、新增或结束窗口及文字、按键始终可靠。抬起携带最终坐标，不能等待丢失的移动包。
- [DisplayHostDaemon.kt](../../../android/app/src/main/java/org/castman/daemon/DisplayHostDaemon.kt) 为每槽保存一个活动手势，只有合法 `down` 可建立 `downTime`。早到的移动、结束后迟到的包、序号未增长和代次不匹配全部丢弃。新 `down` 前取消旧手势。在 DOM `pointercancel`、失去捕获、换布局、隐藏和断链时结束捕获，Android 在旧屏释放前注入 `ACTION_CANCEL`。方向盘合成滑动与触摸按槽互斥，异步每步核对 K。文字与按键发送前锁定目标 K。旧协议不发送新增字段和取消动作。

## 4. 预算与观测

M3 用 `stream.quality` 扩展 `slots[]`，每项含本槽 K、`visible`、`focused`、`areaPx`（可见内容 CSS 面积）。焦点取最近一次有效触控或工具栏操作。Android 校验槽位、限制面积并裁决唯一焦点。Web 每秒及焦点变化时更新，合并同一轮布局变动。以下算法作用于已升级的会话，纯旧版保持原逻辑。

1. 复用档位总视频预算，省流 1.5、均衡 3.5、高清 8、自动 6.5 Mbps。2.4 GHz 封顶 4.5 Mbps，温控状态 ≥2 封顶 3.5 Mbps、≥3 封顶 2 Mbps。仅按有效测量限速。隐藏槽走现有 `slot.visibility` 策略，退出预算分配。
2. 可见槽各预留 0.4 Mbps 上限份额，余量按 `sqrt(areaPx) × (focused ? 2 : 1)` 分配。面积缺失按等面积。若资源无法再承载一槽，拒绝新增并保留已有槽。焦点帧率上限 60，其余 30，省流或温控 ≥2 全部上限 30。降级立即执行，解除热限连续稳定 10 秒再恢复。静止不触发硬件重建。
3. 原生用 Android Sender 的 `maxBitrateBps`、`maxFramerate` 设置上限，失败记录并读回校对。实际发送交给 GCC。仅 DC 槽进入原有 `HotspotAbrController`，其结果再按槽受上述预算裁剪。禁止旧 `stream.quality` 全量写回覆盖原生槽。混跑分别计量 SCTP 和 RTP，不能把 DC 吞吐当成全部媒体吞吐。
4. `nc.telemetry` 可选、无序、零重传，仅载 `stream.telemetry`。扩展 `sessionId`、递增 `seq`、各槽 K、路径、采集和编码累计帧数。每秒一份，迟到丢弃，未开启时沿用控制通道。Web 按 MID 关联 [inbound-rtp](https://www.w3.org/TR/webrtc-stats/) 的接收字节、解码帧、丢包、NACK、PLI、缓冲统计及渲染进展。SSRC 变化或计数回退即重置差分，缺字段报未知。隐藏、无操作静止和用户暂停不判故障。连续运动时按采集、编码、接收、解码和合成顺序定位，按槽恢复。禁止某槽掉帧触发整机重连。

举例，均衡档三个等面积可见槽，第一槽有焦点。扣除预留后剩余 2.3 Mbps，按 2∶1∶1 分配，各槽上限分别为 1.55、0.975、0.975 Mbps。第二槽退回 DC 后它仍只占自己的份额，第一、三槽继续走 RTP。资源调度器不保证实际带宽。

在 `web/test/` 补帧标记黄金向量、迟到 Promise、旧代相同尺寸、双屏交换、黑边、手势乱序、焦点热限、混跑预算守恒测试。在 Android 补同一组输入与 CRC 向量及跨代取消测试。实测覆盖 M1–M3 的全部相关用例。
