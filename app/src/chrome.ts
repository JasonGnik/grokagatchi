import { paintSurface } from "./shell";

// The widget record the shell reads. The Rust side owns the copy that is saved;
// this only applies a snapshot to the document.

export type Placement = "expanded" | "collapsed";

export interface WindowState {
  placement: Placement;
  x: number | null;
  y: number | null;
  launch_at_login: boolean;
  width: number;
  height: number;
  scale: number;
  screen: boolean;
  screen_scale: number;
}

export function applyChrome(state: WindowState) {
  const root = document.documentElement;
  root.style.setProperty("--shell-w", `${state.width}px`);
  root.style.setProperty("--shell-h", `${state.height}px`);
  const screen = state.placement === "expanded" && state.screen;
  const scale = state.placement === "collapsed" ? 1 : screen ? state.screen_scale : state.scale;
  root.style.setProperty("--ui-scale", String(scale || 1));
  document.body.dataset.placement = state.placement;
  const shell = document.getElementById("shell");
  if (shell && screen !== (document.body.dataset.surface === "screen")) paintSurface(shell, screen);
  document.body.dataset.surface = screen ? "screen" : "shell";
  const charm = document.getElementById("charm");
  if (shell) shell.hidden = state.placement !== "expanded";
  if (charm) charm.hidden = state.placement !== "collapsed";
}
