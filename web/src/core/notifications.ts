import {
  NC_CMD,
  type NotificationDismissMessage,
  type PhoneNotificationItem,
} from "@castman/shared";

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

export function formatNotificationBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  const normalized = Math.floor(count);
  if (normalized <= 0) return "";
  return normalized > 99 ? "99+" : String(normalized);
}

export function countNotificationsByPackage(
  notifications: readonly PhoneNotificationItem[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of notifications) {
    if (typeof item.packageName !== "string") continue;
    const pkg = item.packageName.trim();
    if (!pkg) continue;
    counts.set(pkg, (counts.get(pkg) ?? 0) + 1);
  }
  return counts;
}

export function syncElementNotificationBadge(
  host: HTMLElement,
  count: number,
): HTMLSpanElement | null {
  const existing = Array.from(host.children).find((el): el is HTMLSpanElement =>
    el.classList.contains("app-notif-badge"),
  );
  const label = formatNotificationBadgeCount(count);
  if (!label) {
    existing?.remove();
    return null;
  }
  const badge = existing ?? document.createElement("span");
  if (!existing) {
    badge.className = "app-notif-badge";
    host.appendChild(badge);
  }
  badge.textContent = label;
  badge.setAttribute("aria-label", `${Math.floor(count)} 条通知`);
  return badge;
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
