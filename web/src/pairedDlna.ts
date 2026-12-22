import { avPlayer } from "./pocAv";

let release: (() => void) | undefined;

export function disconnect() {
  release?.();
}

export function attach(dc: RTCDataChannel) {
  disconnect();
  const frame = document.createElement("iframe");
  frame.id = "paired-dlna";
  frame.title = "CastMan · 视频投屏";
  frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:100000;background:#10151c";
  let stop: (() => void) | undefined;
  function remove() {
    if (release === end) release = undefined;
    frame.remove();
    dc.close();
  }
  function end() {
    if (stop) stop();
    else remove();
  }
  release = end;
  dc.onclose = remove;
  frame.onload = () => {
    if (release !== end) return;
    const doc = frame.contentDocument!;
    const status = doc.querySelector<HTMLOutputElement>("#status")!;
    const report = doc.createElement("output");
    status.after(report);
    doc.querySelector("input")!.hidden = true;
    stop = avPlayer(dc, status, report, remove);
    const hello = () => dc.send("hello 1");
    if (dc.readyState === "open") hello();
    else dc.onopen = hello;
  };
  frame.src = "/dlna.html?paired";
  document.body.append(frame);
}
