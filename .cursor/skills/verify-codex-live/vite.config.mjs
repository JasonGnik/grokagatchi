import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../app", import.meta.url));
const shim = fileURLToPath(new URL("./ipc-shim.mjs", import.meta.url));
const skill = fileURLToPath(new URL(".", import.meta.url));

// Serves the real app/ sources. The only difference from `vite` in app/ is the
// alias that replaces Tauri IPC with the verification bridge.
export default {
  root,
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    strictPort: true,
    fs: { allow: [root, skill] },
  },
  resolve: {
    alias: {
      "@tauri-apps/api/core": shim,
      "@tauri-apps/api/event": shim,
    },
  },
};
