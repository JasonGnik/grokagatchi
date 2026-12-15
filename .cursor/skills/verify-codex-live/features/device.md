# Grokagatchi device

The popup is the Grokagatchi shell. One table in `app/src/machine.ts` decides the page, the selection, and the one footer line. The three buttons are Back (left), Home (middle), and Next page (right). Back closes the current sub-screen or goes to the previous enabled page. It is disabled on Main. Home opens the highlighted tile on Main and returns to Main from other screens. Next page cycles Main, Sleeping, Friends, and Settings, and turns a multi-page list or log first. The verification build enables Friends without a service connection. On Bot, Next toggles History. Enter opens Agent. On Agent, Next scrolls by one window and wraps. Enter opens the selected subagent or the step log. Back retraces the drill-in. Home shows up to nine tiles per page. Arrows move across the grid. Enter, Space, or a click opens or changes the selection. Esc and Backspace are Back. Cmd or Ctrl Plus, Minus, and 0 resize. The shell stays transparent, motion follows the system setting, and a minimized charm pauses animation.

## Sub-features

- `device-buttons` prints BACK, HOME, and NEXT on the caps, moves across the grid with the arrow keys, opens with Enter, and returns to Main with Home. Back is disabled on Main.
- `device-labels` keeps BACK, HOME, and NEXT on the buttons in Press Start 2P at 8px or larger, inside the cap and inside the egg at 100% and at 200%.
- `device-nap` keeps the inactive Data Tools bot off Main, keeps an error bot on Main, and lists the sleepers without that error.
- `device-activity` shows the plain-English phrase and hides the raw command on the row.
- `device-steps` checks the legacy checklist count and label in the log and confirms that Home shows live counts without progress.
- `device-time` shows how long the task has been running. A minute under one reads just now or idle now, and a missing last activity hides the line.
- `device-stuck` shows the worried face when a bot has been quiet.
- `device-alerts` bounces a needs-you alert. Next page and Home leave the badge up. Reloading stays quiet. A fresh request sends one notification.
- `device-shells` cycles Lemon Pop, Smoke, and Pearl, and the choice survives a reload.
- `device-pickers` cycles a bot's character through the pool of 13, and the choice survives a reload. The hint says next character. Settings has no Size row.
- `device-rename` titles the window Grokagatchi, prints that wordmark, and offers QUIT GROKAGATCHI.
- `device-friends` shows Friends locked with the coming-soon sentence. Settings has no Connect GitHub row.
- `device-omit` hides a phrase, a step line, an alert, and a time when those fields are empty.
- `device-sprites` uses the six original sprites and the seven new ones, in that pool order.
- `device-still` leaves an unchanged tile in place and keeps the working idle loop.
- `device-pause` pauses animation while the window is the charm, and resumes it when the shell opens.
- `device-back` checks the disabled BACK cap and unchanged selection on Main, each previous page after NEXT, and the selected bot session after leaving detail. See `device-back.png`.
- `device-cycle` walks Main, Sleeping, Friends, and Settings with Next page, and never shows a log page or a hostname.
- `device-click` opens a bot from its tile, a sleeper from its cot, and a shell or character from Settings. Arrows move along the list. Left and right do not move the sleeping list. Enter opens. Next page is not fully transparent.
- `device-layout` checks the 1, 2, 3, 4, 9, and 12 bot grids, the page control, empty Main with and without indexed threads (“No recent sessions” and “12 indexed” only with threads), a hidden scrollbar, no hostname, no raw event, and that an error bot is not on Sleeping.
- `device-keys` checks Back, Home, Next page, the arrows, Enter, Space, Esc, and Backspace on Main, a bot page, a log, Sleeping, Friends, and Settings, plus the size keys. A paged grid turns before the cycle. The grid footer offers click and Enter for the highlighted tile. An empty Main has no footer hint.
- `device-stall` leaves the word Connecting in place, and after about 10 seconds adds "Can't reach your server. Is Tailscale on?" with Settings and Advanced.
- `device-reconnect` keeps the last screen up after a dropped feed and shows a reconnecting… tag, with no URL on the LCD. The feed comes back on its own.
- `device-log` opens a log from the selected bot or subagent. The hint names the selected subagent or offers the log, and the log itself has no hint. Up and down move its pages and do not wrap. Next page on the last sheet leaves for Sleeping. The dots stay on Main. A raw kind stays off the LCD, filler text stays off, detailed actions wrap to two lines and legacy descriptions stop at 80 characters, and screen-only shows 15 lines with no pager. The error header has no mark prefix, and the icon slot uses a pixel badge. The header has one Back control. A bare error reads Error. A reported reason is shown in full. The token line keeps a space before the middle dot, and the step count sits 6px after the pips. Down does not wrap the last subagent. A tight subagent row shows the activity in full, keeps a 64px name, aligns the activity below it and places the icon and status word 6px inside the selection.

## How to get to it (user POV)

- Open Grokagatchi. The Lemon Pop shell is already on the desktop.
- Arrow keys move between tiles. Enter or a click opens the selection. Back closes the current sub-screen or goes to the previous enabled page. It is disabled on Main. Home opens the highlighted tile or returns to Main. Next page cycles Main, Sleeping, Friends, and Settings, and turns a long list first. Esc and Backspace are Back.
- Sleeping is its own page. Idle and finished bots are there. An error or a needs-you bot stays on Main.
- A session row on Bot shows a sentence such as "Running tests" with its age and a single progress indicator. A missing field is left off.
- A bot that has been quiet wears the worried face. A waiting bot has a pink badge and a question mark. An error bot has an exclamation mark.
- On Settings, Left and Right change the shell or the character. Advanced is the last row. The server URL is only in the Advanced window.
- Minimize with the nub or the keychain ring. The charm stops moving until you open the shell.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.

- **Buttons.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive device`. The caps read BACK, HOME, and NEXT. ArrowRight changes the selected name. Enter opens the drill. Next page shows SLEEPING. Home returns to the grid. Back is disabled on Main. The words sit on the caps in Press Start 2P, at least 8px, and stay inside the egg at 100% and at 200%.
- **Nap.** Mail Client stays on Main with an error alert. NEXT opens Sleeping where Data Tools appears.
- **Activity.** On the bot screen, the Web App session's phrase includes "Running tests" and does not include the cargo command.
- **Steps.** The Web App session shows elapsed time. Its log shows the current step, Run the tests, and two completed steps.
- **Time.** Web App reads Running 14 min. Night Owl reads idle now.
- **Stuck.** Mail Client has worried eyes and a warning triangle. Api Server still reads WAITING FOR YOU at 31 minutes.
- **Alerts.** A Needs you icon is visible. Next page and Home do not clear it. After a reload the icon is back without a new notification. A fresh request adds exactly one "Web App needs you" message to the bridge notes.
- **Shells.** Settings starts on Lemon Pop. B selects Smoke, a reload keeps Smoke, and two more presses return to Lemon Pop. The bridge `settings.shell` matches.
- **Pickers.** A selects the first bot and B changes its character label. A reload keeps the new label. Twelve more presses return to the first label. Alerts turns off and back on, and `settings.notifications` follows.
- **Rename.** The document title is Grokagatchi, the shell SVG text includes GROKAGATCHI, and the quit button reads QUIT GROKAGATCHI.
- **Friends.** `app/src/machine.ts` lists `["main", "sleeping", "friends", "settings"]`. The shell `data-pages` is `main sleeping friends settings`, four dots are drawn, and the LCD says Friends are coming soon. Settings has no Connect GitHub row.
- **Keys.** `device-keys` walks Back, Home, Next page, the arrows, Enter, Space, Esc, and Backspace on every page, and the size keys. The footer names the selected action on one line.
- **Cycle.** From Main, C shows SLEEPING, C shows the server box, and C returns to the grid. The LCD never shows a LOG heading.
- **Clicks.** Clicking a tile opens its drill, and Back returns to Main. Arrows move along the list. Left and right do not move Sleeping. Enter opens. Next page is not fully transparent. A shell tile and a character row change the saved choice, and the character returns to where it started.
- **Log.** Open the drafter and Web App logs. Check the subagent name, ten rows per page, the second page, and the 15-row screen view. The stress cast checks a reported reason, a bare error, the six-pixel checklist gap and a long subagent activity with both icon and word visible.
- **Omit.** Night Owl's cot does not say asleep, Idle, Thinking, or show an invented phrase. A recent last activity reads idle now.
- **Sprites.** `app/src/sprites.json` has the 13 keys in pool order. On this machine they match `design/sprites/sprites.json` and `design/tamagotchi/characters/sprites.json`.
- **Still.** The Docs Bot sprite element is still connected after 1500ms. A working sprite's body animation is `bobw`.
- **Pause.** Collapsing adds `paused` on the body and the charm sprite's animation play state is `paused`. Opening the charm removes `paused`.

## Gotchas

- Friends is skipped when its build flag is off. The drive enables the flag and leaves the service unconfigured to exercise the coming-soon page. The log is not a cycle page. The server URL is only in the Advanced window. Bot and session headers also have a Back control.
- An empty string from the feed is hidden. Do not substitute "asleep", "Idle", or an em dash.
- Working sprites bob. Waiting and the current step blink. Reduced motion disables each animation.
- Shell ids are `lemon-pop`, `smoke`, and `bubble`. The Pearl label is the display name of `bubble`.
- The footer is one line. A long hint ellipsizes. The needs-you and error badges sit on the pet. A subagent name is 64px wide, then a 5px gap, and the status sits 6px inside the dashed selection.
