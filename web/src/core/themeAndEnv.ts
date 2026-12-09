/**
 * Solar sunrise/sunset auto day/night theme and car head-unit browser detection.
 */

const DEFAULT_LATITUDE = 31.2; // ~Shanghai latitude default

function computeSunriseSunset(date: Date = new Date()): {
  sunrise: number;
  sunset: number;
} {
  const tzHours = -date.getTimezoneOffset() / 60;
  const lon = tzHours * 15;
  const startOfYear = new Date(date.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((date.getTime() - startOfYear.getTime()) / 86_400_000);
  const rad = Math.PI / 180;
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + dayOfYear)) / 365);
  const cosH = Math.max(
    -1,
    Math.min(1, -Math.tan(DEFAULT_LATITUDE * rad) * Math.tan(decl * rad)),
  );
  const hourAngle = Math.acos(cosH) / rad;
  const solarNoon = 12 - lon / 15 + tzHours;
  return {
    sunrise: solarNoon - hourAngle / 15,
    sunset: solarNoon + hourAngle / 15,
  };
}

export function getAutoTheme(date: Date = new Date()): "light" | "dark" {
  const { sunrise, sunset } = computeSunriseSunset(date);
  const nowHours =
    date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  return nowHours >= sunrise && nowHours < sunset ? "light" : "dark";
}

export function initAutoTheme(): { toggle: () => void } {
  let manualOverride =
    new URLSearchParams(location.search).get("theme") ||
    localStorage.getItem("cast_theme");

  const apply = (theme: "light" | "dark") => {
    document.documentElement.setAttribute("data-theme", theme);
  };

  if (manualOverride === "light" || manualOverride === "dark") {
    apply(manualOverride);
  } else {
    apply(getAutoTheme());
    window.setInterval(() => {
      if (!manualOverride) apply(getAutoTheme());
    }, 10 * 60 * 1000);
  }

  return {
    toggle() {
      const curr = document.documentElement.getAttribute("data-theme");
      const next = curr === "dark" ? "light" : "dark";
      manualOverride = next;
      localStorage.setItem("cast_theme", next);
      apply(next);
    },
  };
}

export function isCarBrowser(): boolean {
  const ua = navigator.userAgent || "";
  if (/NioBrowser|CarBrowser|AutoBrowser|Tesla|QtCarBrowser/i.test(ua)) {
    return true;
  }
  return (
    /\bLinux x86_64\b/i.test(ua) &&
    !/Android/i.test(ua) &&
    !/Windows|Macintosh|CrOS/i.test(ua)
  );
}

export function getDeviceLabel(): string {
  const ua = navigator.userAgent || "";
  if (/NioBrowser/i.test(ua)) return "NIO-CarBrowser";
  if (/Tesla|QtCarBrowser/i.test(ua)) return "Tesla-Browser";
  if (/CarBrowser|AutoBrowser/i.test(ua)) return "Car-Browser";
  if (/Edg\//i.test(ua)) return "Edge-Web";
  if (/Chrome\//i.test(ua)) return "Chrome-Web";
  if (/Safari\//i.test(ua)) return "Safari-Web";
  return "Web-Client";
}

export function setupCarFullscreenBanner(): void {
  if (!isCarBrowser() || !document.documentElement.requestFullscreen) return;
  let banner: HTMLButtonElement | null = null;
  let timer: number | null = null;

  const hide = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (banner) banner.style.display = "none";
  };

  const enterFs = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      }
      hide();
    } catch {
      // ignore if user gesture required
    }
  };

  const show = () => {
    if (!banner) {
      banner = document.createElement("button");
      banner.className = "fs-banner";
      banner.type = "button";
      banner.addEventListener("click", () => void enterFs());
      document.body.appendChild(banner);
    }
    let remain = 8;
    banner.textContent = `进入车机全屏 (${remain}s)`;
    banner.style.display = "inline-flex";
    if (timer !== null) clearInterval(timer);
    timer = window.setInterval(() => {
      remain -= 1;
      if (remain <= 0) {
        hide();
      } else if (banner) {
        banner.textContent = `进入车机全屏 (${remain}s)`;
      }
    }, 1000);
  };

  show();
  document.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement) hide();
    else show();
  });
}
