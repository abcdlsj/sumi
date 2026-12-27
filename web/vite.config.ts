import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const installScript = fileURLToPath(new URL("../internal/tailnet/install.sh", import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "lucide-react": fileURLToPath(
        new URL("./src/lib/kubai-lucide-compat.tsx", import.meta.url),
      ),
    },
  },
  server: {
    port: 5173,
    fs: {
      allow: [".", installScript, `${installScript}?raw`],
    },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8087",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:8087",
        ws: true,
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
