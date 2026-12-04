// 外观：默认跟随系统；侧栏手动切换后写 localStorage，并落到 <html data-theme>。
const KEY = "awb-admin-theme";
export type Theme = "light" | "dark";

export function currentTheme(): Theme {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(KEY, t);
}

export function toggleTheme(): Theme {
  const next: Theme = currentTheme() === "dark" ? "light" : "dark";
  setTheme(next);
  return next;
}

const saved = localStorage.getItem(KEY);
if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
