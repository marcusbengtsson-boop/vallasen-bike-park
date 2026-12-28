import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
  build: {
    // MapLibre uses class fields; es2020 transforms break the production bundle.
    target: "es2022",
    sourcemap: false,
  },
});
