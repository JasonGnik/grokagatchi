import { defineConfig } from "vite";

// Tauri expects a fixed dev port and serves the built `dist/` in release.
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "safari14", outDir: "dist" },
});
