import type { FeedSnapshot } from "./model";
import type { Agent, Summary } from "./types.gen";

const iso = (ms: number) => new Date(ms).toISOString();
const activity = [
  ["Read stars.ts", "Edited map.ts", "Ran cargo test, 173 passed", "Tested zoom", "Added map pins", "Ran integration tests"],
  ["Read save.ts", "Edited backup.ts", "Ran save tests, 12 passed", "Checked timeouts", "Updated mocks", "Ran backup tests"],
  ["Read README.md", "Edited setup.md", "Checked links, 0 broken", "Updated examples", "Built docs", "Checked headings"],
];

/** A stable cast with a rolling four-entry log. No timers or transport here. */
export function demoSnapshot(start: number, now: number): FeedSnapshot {
  const tick = Math.floor((now - start) / 5000);
  const agents: Agent[] = [];
  function session(id: string, branch: string, minutes: number, stream: number, finished = false) {
    const bot = stream === 2 ? "Moonkit" : "Starpatch";
    const last = finished ? start - (minutes - 12) * 60000 : start + tick * 5000;
    const lines = activity[stream];
    const step = finished ? 0 : tick;
    const phrase = finished ? "Finished" : [
      ["Drawing star map", "Checking map tiles"],
      ["Testing saves", "Checking backups"],
      ["Writing a guide", "Checking examples"],
    ][stream][Math.floor(step / 3) % 2];
    const fresh = minutes * 240 + step * 30;
    const run: Agent = {
      id, bot, provider: stream === 2 ? "claude" : "codex",
      git_branch: branch, cwd: stream === 2 ? "/code/moonkit" : "/code/starpatch",
      model: stream === 2 ? "claude-sonnet-4.5" : "gpt-6.3-astra",
      reasoning_effort: stream === 2 ? null : stream === 1 ? "high" : "medium",
      depth: 0, children: [], started_at: iso(start - minutes * 60000),
      last_activity_ms: last, last_activity_at: iso(last),
      ended_at: finished ? iso(last) : undefined, liveness: finished ? "inactive" : "live",
      state: finished ? "done" : "working", status: finished ? "done" : "working",
      current_activity: phrase, plain_activity: phrase,
      goal: ["Draw an interactive star map", "Keep saved maps safe", "Write a guide to the night sky"][stream],
      goal_source: "codex_goal",
      note: finished ? null : { text: [
        "Checking the map at each zoom level. The new constellation labels stay put when the sky moves, but the smallest stars still overlap near the northern edge. I am testing a wider gap between labels and comparing the result with the twilight palette before I save the final set of tiles for the offline atlas.",
        "Testing what happens when the network drops during a save. The backup should keep all the pins and restore the last map position.",
        "Walking through the guide with a blank map to check that the first example works without a saved location.",
      ][stream], at_ms: last },
      progress: finished ? { kind: "finished" } : { kind: "steps", done: 1, total: 2, current: phrase },
      steps: [{ label: "Read files", status: "done" }, { label: ["Draw map tiles", "Test auto-save", "Update examples"][stream], status: finished ? "done" : "current" }],
      tokens: { source: "rollout", uncached_input: fresh, output: 1240, reasoning: 320,
        cached_input: 8200, new_tokens: fresh + 1240, total: fresh + 9440 },
      recent_log: Array.from({ length: 4 }, (_, i) => ({
        ts: iso(last - (3 - i) * 5000), kind: "message",
        text: finished && i === 3 ? "Finished" : lines[(step + i) % lines.length],
      })),
    };
    agents.push(run);
    return run;
  }
  function helper(parent: Agent, nickname: string, task: string, minutes: number, stream: number) {
    const run = session("demo-" + nickname, parent.git_branch!, minutes, stream);
    run.parent_id = parent.id;
    run.bot = parent.bot;
    run.cwd = parent.cwd;
    run.depth = 1;
    if (run.reasoning_effort) run.reasoning_effort = "low";
    run.nickname = nickname;
    run.agent_task = task;
    run.goal = task;
    run.goal_source = "helper_task";
    run.note = { text: ["Testing the map at high zoom", "Checking the backup format", "Writing a guide to star colors"][stream], at_ms: run.last_activity_ms };
    parent.progress = { kind: "helpers", done: 0, total: parent.children.length + 1 };
    parent.children.push(run.id);
  }
  const tree = session("demo-tree", "feat/star-map", 18, 0);
  helper(tree, "Bitbug", "Tests", 12, 0);
  helper(tree, "Quillbit", "Docs", 9, 2);
  helper(session("demo-retry", "fix/auto-save", 8, 1), "Zipzap", "Lint", 5, 1);
  session("demo-readme", "docs/readme-refresh", 14, 2);
  session("demo-cache", "feat/cache", 45, 0, true);
  session("demo-timeout", "fix/timeout", 80, 1, true);
  session("demo-links", "docs/links", 65, 2, true);
  const summary: Summary = {
    schema_version: 6, updated_at_ms: now, updated_at: iso(now), agents,
    bots: ["Starpatch", "Moonkit"].map(bot => {
      const group = agents.filter(a => a.bot === bot);
      return { bot, agents: group.length, live: group.filter(a => !a.ended_at).length };
    }),
    counts: { agents: agents.length, threads_total: agents.length, live: 6, recent: 0,
      by_state: { working: 6, done: 3, stopped: 0, idle: 0, error: 0, thinking: 0 } },
    processes: [], sources: [], rate_limits: [],
  };
  return { demo: true, server: "", status: "live", summary, retry_at_ms: null, error: null };
}
