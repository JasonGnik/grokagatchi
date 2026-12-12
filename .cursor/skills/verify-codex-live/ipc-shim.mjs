// Browser stand-in for @tauri-apps/api. The webview imports invoke/listen from those
// modules; Vite aliases them here. This file only speaks to the local bridge.

const BRIDGE = import.meta.env.VITE_CODEX_LIVE_BRIDGE;
if (!BRIDGE) throw new Error("VITE_CODEX_LIVE_BRIDGE is not set");

export async function invoke(cmd, args = {}) {
  const res = await fetch(`${BRIDGE}/invoke/${cmd}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args ?? {}),
  });
  const body = await res.json();
  if (!res.ok) throw body.error;
  return body.result;
}

export async function listen(event, handler) {
  if (event !== "feed" && event !== "config") return () => {};
  const source = new EventSource(`${BRIDGE}/feed`);
  source.addEventListener(event, (message) => handler({ payload: JSON.parse(message.data) }));
  return () => source.close();
}
