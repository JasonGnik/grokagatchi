import { ALERT, type AlertEvent } from "./alerts";
import { plain, ago } from "./glance";
import { esc } from "./model";
import { charmArt, reactionFace } from "./shell";
import type { Agent } from "./types.gen";

export type PendingAlert = AlertEvent & { line: string };
export type Popup = PendingAlert & { count: number; character: string; shell: string };

export function alertLine(run?: Agent) {
  const progress = run?.progress;
  return plain(progress?.kind === "finished" ? progress.summary ?? "" : "")
    || plain(run?.plain_activity ?? "") || plain(run?.note?.text ?? "");
}

export function popupChange(previous: Popup | null, current: Popup | null, enabled: boolean) {
  if (!enabled || !current) return previous ? { command: "hide_alert" } : undefined;
  if (previous?.key === current.key && previous.count === current.count
    && previous.character === current.character && previous.shell === current.shell) return;
  return { command: "show_alert", payload: current };
}

export function popupHtml(alert: Popup, now: number) {
  const { bot, label, kind, line, count, character, shell, at } = alert;
  return `<div class="alert-popup" style="--ac:${ALERT[kind].color}">
    <button type="button" class="alert-open">
      <span class="charm ping" aria-hidden="true">${charmArt(shell, reactionFace(character, kind), count)}</span>
      <span class="alert-card">
        <span class="alert-title"><span class="alert-name one">${esc(bot)}</span> · <span class="alert-label ${kind}">${esc(label)}</span></span>
        ${line ? `<span class="alert-line one">${esc(line)}</span>` : ""}
        <span class="alert-meta">${count > 1 ? `<strong>+${count - 1} more</strong> · ` : ""}<time>${ago(now - at)}</time></span>
      </span>
    </button>
    <button type="button" class="alert-dismiss" aria-label="Dismiss">×</button>
  </div>`;
}
