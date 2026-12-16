import "./design/playground.css";
import "./app.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { popupHtml, type PanelAlert } from "./popup";
import { paintTokens, resolveShell } from "./shell";

const host = document.getElementById("device")!;
document.body.dataset.panel = "alert";
let current: PanelAlert | null = null;

function paint(alert: PanelAlert | null) {
  if (alert) paintTokens(resolveShell(alert.shell));
  current = alert;
  host.innerHTML = alert ? popupHtml(alert) : "";
}

host.addEventListener("click", event => {
  if (!current || !(event.target as Element).closest("button")) return;
  const { key, id } = current;
  const dismiss = (event.target as Element).closest(".alert-dismiss");
  void invoke(dismiss ? "dismiss_alert" : "open_alert_session", { key, id });
});

async function start() {
  let received = false;
  await listen<PanelAlert | null>("alert-update", ({ payload }) => {
    received = true;
    paint(payload);
  });
  const initial = await invoke<PanelAlert | null>("alert_snapshot");
  if (!received) paint(initial);
}

void start();
