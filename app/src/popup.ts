import { ALERT, type AlertEvent } from "./alerts";
import { plain } from "./glance";
import { esc } from "./model";
import type { Placement } from "./chrome";
import type { Agent } from "./types.gen";

export type PendingAlert = AlertEvent & { line: string };
export type Popup = PendingAlert & { count: number; shell: string };

export type PanelAlert = Popup & { side: "left" | "right" | null };

export function alertLine(run?: Agent) {
  const progress = run?.progress;
  return plain(progress?.kind === "finished" ? progress.summary ?? "" : "")
    || plain(run?.plain_activity ?? "") || plain(run?.note?.text ?? "");
}

export function popupChange(previous: PanelAlert | null, current: PanelAlert | null, enabled: boolean) {
  if (!enabled || !current) return previous ? { command: "hide_alert" } : undefined;
  if (previous?.key === current.key && previous.count === current.count
    && previous.shell === current.shell && previous.side === current.side) return;
  return { command: "show_alert", payload: current };
}

export function alertSurface(placement: Placement, visible: boolean) {
  return !visible ? "fallback" : placement === "collapsed" ? "attached" : "inline";
}

export function alertDelivery(event: AlertEvent, run: Agent | undefined, sound: boolean) {
  return { pending: { ...event, line: alertLine(run) }, chirp: sound ? event.kind : null };
}

export function popupHtml({ bot, label, kind, line, count, side }: PanelAlert) {
  return `<div class="alert-popup" ${side ? `data-side="${side}"` : ""} style="--ac:${ALERT[kind].color}">
    <button type="button" class="alert-open">
      <span class="alert-card">
        <span class="alert-title"><span class="alert-name one">${esc(bot)}</span> · <span class="alert-label ${kind}">${esc(label)}</span>${count > 1 ? `<span>+${count - 1}</span>` : ""}</span>
        ${line ? `<span class="alert-line one">${esc(line)}</span>` : ""}
      </span>
      ${side ? `<svg class="alert-tail" width="18" height="12" aria-hidden="true">
        <path fill="var(--shell-body)" stroke="var(--shell-stroke)" stroke-width="2" d="M4 0V5L1 11H4L16 0"/>
      </svg>` : ""}
    </button>
    <button type="button" class="alert-dismiss" aria-label="Dismiss">×</button>
  </div>`;
}
