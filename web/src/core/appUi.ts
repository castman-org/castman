import type { AppEntry, AppUiMode } from "@castman/shared";

export class AppUiPreferences {
  private readonly memory = new Map<string, AppUiMode>();

  private key(phone: string, pkg: string) {
    return "castman.ui." + JSON.stringify([phone, pkg]);
  }

  mode(phone: string, app?: AppEntry): AppUiMode {
    if (!phone || app?.carUi !== true) return "native";
    const key = this.key(phone, app.packageName);
    const cached = this.memory.get(key);
    if (cached) return cached;
    try {
      if (localStorage.getItem(key) === "car") return "car";
    } catch { /* Storage may be blocked in embedded browsers. */ }
    return "native";
  }

  set(phone: string, app: AppEntry, mode: AppUiMode) {
    if (!phone || app.carUi !== true) return false;
    const key = this.key(phone, app.packageName);
    this.memory.set(key, mode);
    try {
      localStorage.setItem(key, mode);
      return true;
    } catch {
      return false;
    }
  }
}

export function renderAppUi(
  apps: AppEntry[],
  playing: Set<string>,
  expanded: boolean,
  read: (app: AppEntry) => AppUiMode,
  change: (app: AppEntry, mode: AppUiMode) => void,
) {
  const root = document.getElementById("app-ui")!;
  const rows = document.getElementById("app-ui-rows")!;
  const toggle = document.getElementById("app-ui-toggle")!;
  const supported = apps.filter(app => app.carUi === true);
  const active = supported.filter(app => playing.has(app.packageName));
  root.hidden = !supported.length;
  const all = expanded || !active.length;
  toggle.hidden = !active.length || active.length === supported.length;
  toggle.textContent = all ? "只看投屏中" : "管理全部 (" + supported.length + ")";
  toggle.setAttribute("aria-expanded", String(all));
  document.getElementById("app-ui-note")!.textContent = active.length
    ? "切换只重启对应窗口，导航或播放可能中断。"
    : "每个应用单独保存，下次打开时生效。";
  rows.replaceChildren();
  for (const app of all ? supported : active) {
    const row = document.createElement("div");
    row.dataset.uiPackage = app.packageName;
    row.className = "app-ui-row";
    const label = document.createElement("span");
    label.textContent = app.name;
    if (playing.has(app.packageName)) {
      const tag = document.createElement("small");
      tag.textContent = "投屏中";
      label.append(tag);
    }
    const group = document.createElement("div");
    group.className = "cc-quality-pills";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", app.name + "界面模式");
    for (const mode of ["native", "car"] as const) {
      const button = document.createElement("button");
      const selected = read(app) === mode;
      button.type = "button";
      button.className = "cc-quality-pill" + (selected ? " active" : "");
      button.setAttribute("aria-pressed", String(selected));
      button.textContent = mode === "car" ? "车载 UI" : "原生 UI";
      button.onclick = () => {
        if (selected) return;
        change(app, mode);
        if (!button.isConnected) {
          Array.from(rows.querySelectorAll("button")).find(b =>
            b.closest<HTMLElement>(".app-ui-row")?.dataset.uiPackage === app.packageName &&
            b.getAttribute("aria-pressed") === "true")?.focus({ preventScroll: true });
        }
      };
      group.append(button);
    }
    row.append(label, group);
    rows.append(row);
  }
}
