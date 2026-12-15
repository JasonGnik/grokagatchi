// Only inspect the first command, skipping common wrappers. Never include a
// matched word, path or argument in a label, even when the feed is redacted.
function unwrapCommand(line: string): string {
  // Limit the work for malformed or deeply nested shell input.
  for (let i = 0; i < 6; i++) {
    const next = line
      .replace(/^(?:\S+\/)?(?:bash|sh|zsh|dash|fish|pwsh|powershell|cmd)\s+(?:-[il]*c|-command|\/c)\s+['"]?\s*/, "")
      .replace(/^cd\s+[^;&\n]+(?:&&|;)\s*/, "")
      .replace(/^(?:\S+\/)?env\s+(?:-i\s+)?/, "")
      .replace(/^[a-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)\s+/, "");
    if (next === line) break;
    line = next;
  }
  return line;
}

function basename(word: string): string {
  return word.split(/[\\/]/).pop() ?? "";
}

function classify(line: string): string {
  const words = line.split(/[|;&\n<>]/, 1)[0].match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const [program = "", ...args] = words.map(word => word.replace(/^['"]|['"]$/g, ""));
  const name = basename(program).replace(/:$/, "");
  if (name === "git") {
    let i = 0;
    while (args[i]?.startsWith("-")) {
      i += /^(-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(args[i]) ? 2 : 1;
    }
    switch (args[i]) {
      case "log": case "show": case "rev-list": case "reflog": case "blame": return "Checked git history";
      case "diff": case "status": return "Checked changes";
      case "grep": return "Searched the code";
      default: return "Used git";
    }
  }
  if (/^(rg|grep|egrep|fgrep|find|git-grep|search|glob)$/.test(name)) return "Searched the code";
  if (name === "sed" && args.some(arg => /^(-[a-z]*i|--in-place)/.test(arg))) return "Edited a file";
  if (/^(cat|sed|head|tail|less|awk|read|read_file|read_many_files)$/.test(name)) return "Read a file";
  if (/^(apply_patch|patch|str_replace|edit|multiedit|write_file)$/.test(name)) return "Edited a file";
  if (/^(curl|wget)$/.test(name)) return "Made a web request";
  if (/^(bash|sh|zsh|dash|fish|pwsh|powershell|cmd)$/.test(name)) return "Ran a script";
  if (/^(pytest|vitest|jest|cargo-test|cargo-nextest)$/.test(name)) return "Ran tests";
  if (/^(eslint|tsc|ruff)$/.test(name)) return "Checked the code";
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) {
    const module = args.findIndex(arg => !/^-[biousv]+$/.test(arg));
    if (args[module] === "-m" && /^(pytest|unittest)$/.test(args[module + 1])) return "Ran tests";
    return "Ran a script";
  }
  if (name === "node" || name === "nodejs") {
    let i = 0;
    while (args[i]?.startsWith("-") && !/^(--test|-e|--eval|-p|--print)$/.test(args[i])) {
      i += /^(--require|-r|--import|--loader)$/.test(args[i]) ? 2 : 1;
    }
    const script = basename(args[i] ?? "");
    if (/^(--test|tests?|.*\.test)(\.[cm]?js)?$/.test(script)) return "Ran tests";
    if (/^build(\.[cm]?js)?$/.test(script)) return "Built the app";
    return "Ran a script";
  }
  if (/^(npm|pnpm|yarn|bun|npx|cargo|make|vite)$/.test(name)) {
    let i = 0;
    while (/^[-+]/.test(args[i])) {
      i += /^(--prefix|--workspace|-w|--cwd|-c|--dir)$/.test(args[i]) ? 2 : 1;
    }
    if (name === "cargo" && (args[i] === "run" || args.includes("--no-run"))) return "Ran a command";
    if (/^(run|run-script|exec)$/.test(args[i])) {
      i++;
      while (args[i]?.startsWith("-")) i++;
    }
    const task = args[i]?.split(/[:,]/, 1)[0];
    if (/^(test|tests|t|nextest|vitest|jest)$/.test(task)) return "Ran tests";
    if (task === "build") return "Built the app";
    if (/^(check|clippy|lint|eslint|tsc|typecheck)$/.test(task)) return "Checked the code";
  }
  return "Ran a command";
}

const commandPrefix = /^(?:(?:ran|running|shell|exec|exec_command|local_shell|run_shell|shell_command|run_terminal_cmd)\b:?|(?:bash|powershell):)\s*/;

export function commandLabel(command: string): string {
  const raw = command.slice(0, 512).trim().toLowerCase();
  if (raw === "checked a running command") return "Checked progress";
  // Accept both "shell: Ran ..." and "Ran shell: ...".
  const body = raw.replace(commandPrefix, "").replace(commandPrefix, "");
  if (/^(?:(?:unit|integration|end-to-end|all) )?tests$/.test(body)) return "Ran tests";
  return classify(unwrapCommand(body));
}

// Leave space for the timestamp and error icon on the narrow LCD.
const BRIEF = 24;

// Legacy messages mix prose with shell commands. Only keep short summaries
// beginning with a reporting verb and containing simple words or counts.
const summaryVerb = /^(Added|Built|Building|Checked|Checking|Finished|Found|Investigating|Reviewing|Started|Tested|Tests|Updated|Verifying)\b/;

export function messageLabel(raw: string): string {
  if (/^(edited|editing)\b/i.test(raw)) return "Edited a file";
  if (/^(read|reading)\b/i.test(raw)) return "Read a file";
  if (/^wrote\b/i.test(raw)) return "Wrote a file";
  if (/^searched\b/i.test(raw)) return "Searched the code";
  if (raw === "Updating the implementation") return "Updating the code";
  if (raw.length <= BRIEF && summaryVerb.test(raw) && /^[A-Z][a-z]+(?: (?:[a-z]+(?:-[a-z]+)?|\d+))*$/.test(raw)) return raw;
  return commandLabel(raw);
}

export function shortError(raw: string): string {
  if (raw.length > BRIEF || commandPrefix.test(raw.toLowerCase())) return "Something failed";
  return /^[A-Z][a-z]+(?: [a-z]+)+$/.test(raw) ? raw : "Something failed";
}

// A reported outcome is already display text. Legacy entries can instead be
// tool calls or commands with arguments. Leave those to the classifiers above.
export function reportedActivity(text: string): string {
  // The server already redacted and shortened these lines. Keep them as sent so
  // commands, flags and file names stay readable; only internal tool names and
  // credential words are refused here as a second guard.
  if (/[\n|;&<>]|\b(?:exec_command|apply_patch|tool_result|session_start|spawn_agent|authorization|password|helpers?)\b|(?:^|\s)--?[\w-]*(?:token|key|secret|passw)|\b[\w-]*(?:token|key|secret|passw)[\w-]*=/i.test(text) || /^Ran (?:python3?|node|bash|sh|zsh) -$/.test(text)) return "";
  if (/^(?:Spawned|Started) (?:a|\d+) subagents?$/.test(text)) return "";
  if (/^(?:Ran|Read|Edited|Wrote|Created|Deleted|Updated|Searched|Spawned|Started) \S/.test(text)) {
    return /^(?:Ran a command|Read a file|Edited a file|Searched the code|Made a web request)$/.test(text) ? "" : text;
  }
  if (/^(?:Added|Built|Building|Checked|Checking|Found|Investigating|Reviewing|Reviewed|Tested|Tests|Updated|Verifying|Verified|Fixed|Opened|Created|Deployed|Completed|Failed|Skipped|Finished ·|Needs you:) /.test(text)
      && text !== "Checked a running command") return text;
  return "";
}
