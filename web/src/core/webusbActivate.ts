import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";

export interface WebUsbActivationResult {
  ok: boolean;
  serial?: string;
  message: string;
}

export function isWebUsbSupported(): boolean {
  return Boolean(
    typeof navigator !== "undefined" &&
      "usb" in navigator &&
      AdbDaemonWebUsbDeviceManager.BROWSER,
  );
}

/**
 * Connects to an Android phone over Chrome/Edge WebUSB, authenticates ADB
 * (persisting the RSA key in IndexedDB), and executes `adb tcpip 5555`.
 */
export async function activateAdbTcpip5555(
  onProgress?: (status: string) => void,
): Promise<WebUsbActivationResult> {
  if (!isWebUsbSupported()) {
    return {
      ok: false,
      message: "当前浏览器不支持 WebUSB，请使用桌面版 Chrome / Edge。",
    };
  }

  const manager = AdbDaemonWebUsbDeviceManager.BROWSER!;
  onProgress?.("请在浏览器弹窗中选择已连接的 Android 手机…");

  let device;
  try {
    device = await manager.requestDevice();
  } catch (err) {
    return { ok: false, message: `设备选择取消或失败：${String(err)}` };
  }

  if (!device) {
    return { ok: false, message: "未选择任何 Android 设备。" };
  }

  let transport: AdbDaemonTransport | null = null;
  let adb: Adb | null = null;
  try {
    onProgress?.("正在建立 USB ADB 连接，请在手机弹窗点击「允许 USB 调试」…");
    const connection = await device.connect();
    const credentialStore = new AdbWebCredentialStore("NioCast");
    transport = await AdbDaemonTransport.authenticate({
      serial: device.serial,
      connection,
      credentialStore,
    });
    adb = new Adb(transport);

    onProgress?.("ADB 认证成功，正在下发 tcpip 5555 指令…");
    const reply = await adb.tcpip.setPort(5555);
    return {
      ok: true,
      serial: device.serial,
      message: `激活成功（${reply || "port 5555"}），现在可以拔掉数据线，打开手机端 NIO Cast App 开始投屏！`,
    };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    if (/claimInterface|busy|in use/i.test(msg)) {
      return {
        ok: false,
        message: "USB 接口被本机 adb 或手机助手占用，请先在终端执行 `adb kill-server` 后重试。",
      };
    }
    return { ok: false, message: `WebUSB 激活失败：${msg}` };
  } finally {
    try {
      await adb?.close();
    } catch {
      // ignore
    }
    try {
      await transport?.close();
    } catch {
      // ignore
    }
  }
}
