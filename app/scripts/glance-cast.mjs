// A deterministic, entirely fictional feed for the LCD drive and offline tests.
export function glanceCast(now = Date.now(), finishedOnly = false) {
  const at = minutes => now - minutes * 60000;
  const iso = minutes => new Date(at(minutes)).toISOString();
  const agents = [];
  function add(id, bot, age, minutes, text, extra = {}) {
    const run = {
      id, bot, provider: "codex", state: "working", liveness: "live", attention: "none",
      display_label: bot, cwd: "", depth: 0, children: [], started_at: iso(minutes),
      last_activity_ms: at(age), last_activity_at: iso(age), current_activity: "Thinking",
      plain_activity: "Thinking", note: text ? { text, at_ms: at(age) } : null,
      progress: { kind: "elapsed", started_at_ms: at(minutes) },
      recent_log: [], tokens: { source: "db_total", total: 0, cached_input: 0, uncached_input: 0, output: 0, reasoning: 0, new_tokens: 0 },
      ...extra,
    };
    run.status = run.state;
    if (["done", "stopped"].includes(run.state)) {
      run.ended_at = iso(age);
      run.liveness = "recent";
    }
    if (!finishedOnly || (!run.parent_id && run.state === "done")) agents.push(run);
    return run;
  }
  add("pet", "Pet Shop Site", 1, 12, "Found 3 broken buttons", {
    provider: "claude", progress: { kind: "steps", done: 3, total: 6, current: "Check buttons" },
    recent_log: [{ ts: iso(1), kind: "error", text: "Button too small" }],
  });
  add("recipe", "Recipe App", 4, 38, null, {
    goal: "Add dark mode to Settings", goal_source: "codex_goal", attention: "needs_you", plain_activity: "Waiting for you",
  });
  const garden = add("garden", "Garden Planner", 6, 35, "Found 2 failing checks", {
    goal: "Fix the login bug", goal_source: "codex_goal", progress: { kind: "helpers", done: 2, total: 4 },
    recent_log: ["Started 4 subagents", "Checked the sign-in form", "Found 2 failing checks"]
      .map((text, i) => ({ ts: iso(8 - i), kind: "message", text })),
  });
  for (const [i, nickname] of ["Ada", "Kepler", "Noether", "Turing"].entries()) {
    const task = ["verifier", "tester", "explorer", "writer"][i];
    garden.children.push(task);
    add(task, garden.bot, [3, 2, 1, 7][i], 20 - i, null, {
      parent_id: garden.id, nickname, depth: 1, goal: task, goal_source: "helper_task",
      ...(i < 2 ? { state: "done", progress: { kind: "finished" } } : {}),
    });
  }
  add("seeds", garden.bot, 8, 14, "Reading planting notes");
  add("invoice", "Invoice Tool", 11, 47, "Searching the web", { provider: "gemini" });
  add("gift", "Gift Shop", 12, 28, null, {
    goal: "Add a gift note at checkout", goal_source: "pull_request", state: "done",
    progress: { kind: "finished", summary: "Gift notes now show on receipts." },
  });
  add("sync", "Notes Sync", 14, 36, null, {
    state: "stopped", provider: "grok", progress: { kind: "stopped" },
    recent_log: [{ ts: iso(14), kind: "error", text: "Save failed twice" }],
  });
  add("trip", "Trip Planner", 16, 19, null, { state: "thinking", progress: null });
  add("tax", "Travel Budget", 27, 72, "Looking up local taxes", {
    last_activity_ms: at(1), last_activity_at: iso(1),
  });
  const count = (field, value) => agents.filter(run => run[field] === value).length;
  const states = ["working", "thinking", "idle", "done", "stopped", "error"];
  const bots = [...new Set(agents.map(run => run.bot))].map(bot => ({
    bot, agents: count("bot", bot), live: agents.filter(run => run.bot === bot && run.liveness === "live").length,
  }));
  return {
    schema_version: 6, updated_at: iso(0), updated_at_ms: now, agents, bots, processes: [], sources: [], rate_limits: [],
    counts: { agents: agents.length, threads_total: agents.length, live: count("liveness", "live"), recent: count("liveness", "recent"),
      by_state: Object.fromEntries(states.map(state => [state, count("state", state)])) },
  };
}
