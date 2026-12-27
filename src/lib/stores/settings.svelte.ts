import { readGpuPreference, useGpu } from "./gpu-preference";
import { getThemeById, applyThemeCssVars, THEMES } from "$lib/styles/themes";
import { setKeepScreenOn as setKeepScreenOnNative } from "$lib/tauri/commands";

export const WGPU_AVAILABLE = import.meta.env.VITE_REDTERM_WGPU === "1";

const WGPU_DEFAULT = import.meta.env.VITE_REDTERM_TARGET === "desktop"
  && import.meta.env.VITE_REDTERM_WGPU_DEFAULT === "1";

const STORAGE_KEY = "redterm.settings.v1";

export const DEFAULT_TERMINAL_FONT_FAMILY = "";
export const DEFAULT_TERMINAL_FONT_STACK =
  '"Sarasa Term K Nerd", "JetBrains Mono", "Fira Code", monospace';

export function terminalFontStack(fontFamily: string): string {
  const normalized = fontFamily.trim();
  if (!normalized) return DEFAULT_TERMINAL_FONT_STACK;

  const escaped = normalized.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return '"' + escaped + '", ' + DEFAULT_TERMINAL_FONT_STACK;
}

export type TabBarPosition = "top" | "bottom";

export interface SettingsData {
  fontSize: number;
  terminalFontFamily: string;
  theme: string;
  extraKeysHeight: number;
  keepScreenOn: boolean;
  tabBarPosition: TabBarPosition;
  scrollbackLines: number;
  bellNotifications: boolean;
  updateCheckOnStartup: boolean;
  cursorBlink: boolean;
  wgpuEnabled?: boolean;
}

const DEFAULTS: SettingsData = {
  fontSize: 14,
  terminalFontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
  theme: "coder-red",
  extraKeysHeight: 10,
  keepScreenOn: false,
  tabBarPosition: "top",
  scrollbackLines: 1000,
  updateCheckOnStartup: true,
  cursorBlink: true,
  bellNotifications: true,
};

function canUseStorage(): boolean {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
}

function loadFromStorage(): SettingsData {
  if (!canUseStorage()) return { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw);
    return {
      fontSize: clamp(parsed.fontSize ?? DEFAULTS.fontSize, 8, 24),
      terminalFontFamily:
        typeof parsed.terminalFontFamily === "string"
          ? parsed.terminalFontFamily
          : DEFAULTS.terminalFontFamily,
      theme: getThemeById(parsed.theme) ? parsed.theme : DEFAULTS.theme,
      keepScreenOn: typeof parsed.keepScreenOn === "boolean" ? parsed.keepScreenOn : DEFAULTS.keepScreenOn,
      extraKeysHeight: clamp(parsed.extraKeysHeight ?? DEFAULTS.extraKeysHeight, 4, 20),
      tabBarPosition: parsed.tabBarPosition === "bottom" ? "bottom" : "top",
      scrollbackLines:
        typeof parsed.scrollbackLines === "number" && Number.isFinite(parsed.scrollbackLines)
          ? clamp(parsed.scrollbackLines, 0, 50000)
          : DEFAULTS.scrollbackLines,
      bellNotifications:
        typeof parsed.bellNotifications === "boolean"
          ? parsed.bellNotifications
          : DEFAULTS.bellNotifications,
      updateCheckOnStartup:
        typeof parsed.updateCheckOnStartup === "boolean"
          ? parsed.updateCheckOnStartup
          : DEFAULTS.updateCheckOnStartup,
      wgpuEnabled: readGpuPreference(parsed.wgpuEnabled),
      cursorBlink:
        typeof parsed.cursorBlink === "boolean"
          ? parsed.cursorBlink
          : DEFAULTS.cursorBlink,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveToStorage(data: SettingsData): void {
  if (!canUseStorage()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // storage full — ignore
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function createSettingsStore() {
  let fontSize = $state(DEFAULTS.fontSize);
  let terminalFontFamily = $state(DEFAULTS.terminalFontFamily);
  let theme = $state(DEFAULTS.theme);
  let extraKeysHeight = $state(DEFAULTS.extraKeysHeight);
  let keepScreenOn = $state(DEFAULTS.keepScreenOn);
  let tabBarPosition = $state<TabBarPosition>(DEFAULTS.tabBarPosition);
  let scrollbackLines = $state(DEFAULTS.scrollbackLines);
  let updateCheckOnStartup = $state(DEFAULTS.updateCheckOnStartup);
  let loaded = $state(false);
  let wgpuEnabled = $state(DEFAULTS.wgpuEnabled);
  let cursorBlink = $state(DEFAULTS.cursorBlink);
  let bellNotifications = $state(DEFAULTS.bellNotifications);

  function load() {
    const data = loadFromStorage();
    fontSize = data.fontSize;
    terminalFontFamily = data.terminalFontFamily;
    theme = data.theme;
    extraKeysHeight = data.extraKeysHeight;
    keepScreenOn = data.keepScreenOn;
    tabBarPosition = data.tabBarPosition;
    scrollbackLines = data.scrollbackLines;
    updateCheckOnStartup = data.updateCheckOnStartup;
    cursorBlink = data.cursorBlink;
    wgpuEnabled = data.wgpuEnabled;
    loaded = true;
    bellNotifications = data.bellNotifications;
  }

  function persist() {
    saveToStorage({
      fontSize,
      terminalFontFamily,
      theme,
      extraKeysHeight,
      keepScreenOn,
      updateCheckOnStartup,
      cursorBlink,
      wgpuEnabled,
      bellNotifications,
      tabBarPosition,
      scrollbackLines,
    });
  }

  return {
    get fontSize() { return fontSize; },
    get terminalFontFamily() { return terminalFontFamily; },
    get theme() { return theme; },
    get extraKeysHeight() { return extraKeysHeight; },
    get keepScreenOn() { return keepScreenOn; },
    get tabBarPosition() { return tabBarPosition; },
    get scrollbackLines() { return scrollbackLines; },
    get updateCheckOnStartup() { return updateCheckOnStartup; },
    get wgpuEnabled() { return loaded && useGpu(WGPU_AVAILABLE, wgpuEnabled, WGPU_DEFAULT); },
    get cursorBlink() { return cursorBlink; },
    get bellNotifications() { return bellNotifications; },

    load,

    setFontSize(v: number) {
      fontSize = clamp(v, 8, 24);
      persist();
    },

    setTerminalFontFamily(fontFamily: string) {
      terminalFontFamily = fontFamily.trim();
      persist();
    },

    setTheme(id: string) {
      if (!getThemeById(id)) return;
      theme = id;
      const def = getThemeById(id)!;
      applyThemeCssVars(def);
      persist();
    },

    setExtraKeysHeight(v: number) {
      extraKeysHeight = clamp(v, 4, 20);
      document.documentElement.style.setProperty(
        "--extrakeys-btn-padding",
        `${extraKeysHeight}px 4px`,
      );
      persist();
    },

    setKeepScreenOn(v: boolean) {
      keepScreenOn = v;
      setKeepScreenOnNative(v).catch(() => {});
      persist();
    },

    setTabBarPosition(v: TabBarPosition) {
      tabBarPosition = v;
      persist();
    },

    setBellNotifications(v: boolean) {
      bellNotifications = v;
      persist();
    },

    setUpdateCheckOnStartup(v: boolean) {
      updateCheckOnStartup = v;
      persist();
    },

    setWgpuEnabled(v: boolean) {
      wgpuEnabled = v;
      persist();
    },

    setCursorBlink(v: boolean) {
      cursorBlink = v;
      persist();
    },

    setScrollbackLines(v: number) {
      scrollbackLines = clamp(v, 0, 50000);
      persist();
    },

    applyAll() {
      load();
      const def = getThemeById(theme) ?? THEMES[0];
      applyThemeCssVars(def);
      document.documentElement.style.setProperty(
        "--extrakeys-btn-padding",
        `${extraKeysHeight}px 4px`,
      );
      if (keepScreenOn) {
        setKeepScreenOnNative(true).catch(() => {});
      }
    },
  };
}

export const settingsStore = createSettingsStore();
