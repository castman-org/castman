import {
  NC_CMD,
  type NotificationDismissMessage,
  type PhoneNotificationItem,
} from "@niocast/shared";

export function normalizeNotificationKeys(
  keys: string | readonly string[],
): string[] {
  const raw = typeof keys === "string" ? [keys] : keys;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function removeNotificationByKey(
  notifications: readonly PhoneNotificationItem[],
  key: string,
): { next: PhoneNotificationItem[]; removed: boolean } {
  const next = notifications.filter((n) => n.key !== key);
  return {
    next,
    removed: next.length !== notifications.length,
  };
}

export function buildNotificationDismissCommand(
  keys: string | readonly string[],
): NotificationDismissMessage | null {
  const list = normalizeNotificationKeys(keys);
  if (list.length === 0) return null;
  if (list.length === 1) {
    return {
      cmd: NC_CMD.NOTIFICATION_DISMISS,
      key: list[0],
    };
  }
  return {
    cmd: NC_CMD.NOTIFICATION_DISMISS,
    keys: list,
  };
}

export interface CreateNotificationItemOptions {
  timeLabel: string;
  applyIcon: (
    el: HTMLElement,
    item: PhoneNotificationItem,
    fallbackInitial: string,
  ) => void;
  onOpen: (item: PhoneNotificationItem) => void;
  onDismiss: (item: PhoneNotificationItem) => void;
}

export function createNotificationItemElement(
  item: PhoneNotificationItem,
  opts: CreateNotificationItemOptions,
): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "notif-item";
  row.dataset.notifKey = item.key;

  const appLabel = item.appName || item.packageName;
  const initial = (appLabel || "通").slice(0, 1).toUpperCase();

  row.innerHTML = `
    <div class="notif-item-icon"></div>
    <div class="notif-item-content">
      <div class="notif-item-top">
        <strong></strong>
        <span></span>
      </div>
      <div class="notif-item-text"></div>
    </div>
    <button class="notif-item-dismiss" type="button" aria-label="清除此通知" title="清除此通知">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>
    </button>
  `;

  const iconEl = row.querySelector<HTMLElement>(".notif-item-icon")!;
  opts.applyIcon(iconEl, item, initial);

  row.querySelector<HTMLElement>(".notif-item-top strong")!.textContent = appLabel;
  row.querySelector<HTMLElement>(".notif-item-top span")!.textContent = opts.timeLabel;
  const summary = [item.title, item.text].filter(Boolean).join(" · ");
  row.querySelector<HTMLElement>(".notif-item-text")!.textContent =
    summary || "点击打开应用";

  const dismissBtn = row.querySelector<HTMLButtonElement>(".notif-item-dismiss")!;
  dismissBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    opts.onDismiss(item);
  });

  row.addEventListener("click", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".notif-item-dismiss")) {
      return;
    }
    opts.onOpen(item);
  });

  return row;
}
