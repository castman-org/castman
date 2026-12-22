// Single-use emulator peer. SDP over local ADB, all media over reliable SCTP.
export async function relay(key: string, status: HTMLOutputElement,
  play: (stream: ReadableStream<Uint8Array>, source: string) => Promise<void>) {
  const peer = new RTCPeerConnection({iceServers: []});
  const channel = peer.createDataChannel("poc.mp4", {ordered:true});
  channel.binaryType = "arraybuffer";
  const report = document.createElement("output");
  status.after(report);
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let bytes = 0;
  let pending = false;
  let done = false;
  function pull() {
    if (!pending && !done && controller && (controller.desiredSize ?? 0) > 0) {
      pending = true;
      channel.send("pull");
    }
  }
  function fail(reason: string) {
    if (done) return;
    done = true;
    report.value = reason;
    controller?.error(Error(reason));
    peer.close();
  }
  const timeout = setTimeout(() => fail("WebRTC 连接超时"), 30000);
  channel.onopen = () => {
    clearTimeout(timeout);
    report.value = "DataChannel 已连接 · 等待 Android 视频";
  };
  channel.onclose = () => fail("DataChannel 提前关闭");
  channel.onmessage = ({data}) => {
    if (done) return;
    if (data instanceof ArrayBuffer) {
      bytes += data.byteLength;
      controller?.enqueue(new Uint8Array(data));
      return;
    }
    if (data === "waiting") {
      report.value = "等待手机选择 CastMan PoC";
    } else if (data.startsWith("start ")) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) { controller = c; },
        pull,
        cancel() { fail("已取消接收"); },
      }, new ByteLengthQueuingStrategy({highWaterMark:262144}));
      void play(stream, "Android → WebRTC · " + data.slice(6)).finally(() => peer.close());
    } else if (data.startsWith("more ") || data.startsWith("end ")) {
      if (Number(data.split(" ")[1]) !== bytes) return fail("两端字节数不一致");
      done = data.startsWith("end ");
      report.value = (done ? "传输完成" : "传输中") + " · 发送与接收一致 " + bytes + " B";
      pending = false;
      if (done) controller?.close();
      else pull();
    } else fail(data);
  };
  if (new URLSearchParams(location.search).has("av")) {
    const { avPlayer } = await import("./pocAv");
    avPlayer(channel, status, report, () => peer.close());
  } else {
    document.querySelector("form button:last-child")!.addEventListener("click", () => fail("已停止"));
  }
  window.addEventListener("pagehide", () => peer.close(), {once:true});
  try {
    status.value = "正在连接 Android 模拟器";
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== "complete") {
      await new Promise<void>(resolve => {
        peer.onicegatheringstatechange = () => {
          if (peer.iceGatheringState === "complete") resolve();
        };
      });
    }
    const response = await fetch("/relay-offer", {
      method:"POST", headers:{Authorization:key}, body:peer.localDescription!.sdp,
    });
    if (!response.ok) throw Error();
    await peer.setRemoteDescription({type:"answer", sdp:await response.text()});
  } catch { fail("本地 SDP 交换失败"); }
}
