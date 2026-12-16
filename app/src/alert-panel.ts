import "./design/playground.css";
import "./app.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ago } from "./glance";
import { popupHtml, type Popup } from "./popup";

const host = document.getElementById("device")!;
document.body.dataset.panel = "alert";
let current: Popup | null = null;

function paint(alert: Popup | null) {
  current = alert;
  host.innerHTML = alert ? popupHtml(alert, Date.now()) : "";
}

host.addEventListener("click", event => {
  if (!current) return;
  const { key, id } = current;
  const dismiss = (event.target as Element).closest(".alert-dismiss");
  void invoke(dismiss ? "dismiss_alert" : "open_alert_session", { key, id });
});

setInterval(() => {
  const time = host.querySelector("time");
  if (time && current) time.textContent = ago(Date.now() - current.at);
}, 10000);

async function start() {
  let received = false;
  await listen<Popup | null>("alert-update", ({ payload }) => {
    received = true;
    paint(payload);
  });
  const initial = await invoke<Popup | null>("alert_snapshot");
  if (!received) paint(initial);
}

void start();
