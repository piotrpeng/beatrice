import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  esbuild: { legalComments: "none" },
  base: "/admin/",
  build: {
    outDir: path.resolve(__dirname, "../awb_cp/static/admin"),
    emptyOutDir: true,
  },
  server: {
    port: 5179,
    proxy: {
      "/rpc": "http://127.0.0.1:8788",
      "/health": "http://127.0.0.1:8788",
      "/admin/events": "http://127.0.0.1:8788",
      // 精确子路径:LogsPage / ClientReleasesPage 绕开 rpc() 直接 fetch 这三个端点。
      // 不要用 /admin/logs 或 /admin/client-releases 前缀 —— App.tsx 里有同名 SPA
      // 路由,前缀代理会把页面刷新也转给后端。
      "/admin/logs/file": "http://127.0.0.1:8788",
      "/admin/logs/export": "http://127.0.0.1:8788",
      "/admin/client-releases/assets": "http://127.0.0.1:8788",
    },
  },
});
