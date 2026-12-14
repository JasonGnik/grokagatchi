# Grokagatchi device

The popup is the Grokagatchi shell. One table in `app/src/machine.ts` decides the page, the selection, and the one footer line. The three buttons are Back (left), Home (middle), and Next page (right). Back goes up one level and is disabled on Main. Home always opens Main. Next page cycles Main, Sleeping, Friends, and Settings, and turns a multi-page grid or log first. Friends stays locked until GitHub is connected. Connect GitHub opens the sentence "Friends are coming soon. You'll sign in with GitHub here." On Bot, Next toggles History. Enter opens Agent. From Agent, Next opens Stats and Enter opens the full activity log. Back retraces the drill-in. The main LCD lays bots out from `app/src/layout.ts`: one big card, two columns, a stack of three, a 2×2, a 3×3, then pages of nine. Needs-you and error bots sort to the top and never sleep. Arrow keys move spatially in the grid and up or down in a list. Enter, Space, or a click opens or changes the selection. Esc and Backspace are Back. Cmd or Ctrl Plus, Minus, and 0 resize. The shell stays transparent, motion follows the system setting, and a minimized charm pauses animation.

## Sub-features

- `device-buttons` prints BACK, HOME, and NEXT on the caps, moves the grid with the arrow keys, opens with Enter, and returns to Main with Home. Back is disabled on Main.
- `device-labels` keeps BACK, HOME, and NEXT on the buttons in Press Start 2P at 8px or larger, inside the cap and inside the egg at 100% and at 200%.
- `device-nap` keeps finished bots off Main, keeps an error bot on Main, and lists the sleepers without that error.
- `device-activity` shows the plain-English phrase and hides the raw command on the row.
- `device-steps` shows the current plan step as a count and a label.
- `device-time` shows how long the task has been running. A minute under one reads just now or idle now, and a missing last activity hides the line.
- `device-stuck` shows the worried face when a bot has been quiet.
- `device-alerts` bounces a needs-you alert. Next page and Home leave the badge up. A reload brings the notification back.
- `device-shells` cycles Lemon Pop, Smoke, and Pearl, and the choice survives a reload.
- `device-pickers` cycles a bot's character through the pool of 13, and the choice survives a reload. The hint says next character. Settings has no Size row.
- `device-rename` titles the window Grokagatchi, prints that wordmark, and offers QUIT GROKAGATCHI.
- `device-friends` shows Friends locked with the coming-soon sentence. Settings has no Connect GitHub row.
- `device-omit` hides a phrase, a step line, an alert, and a time when those fields are empty.
- `device-sprites` uses the six original sprites and the seven new ones, in that pool order.
- `device-still` leaves an unchanged row in place and keeps the working idle loop.
- `device-pause` pauses animation while the window is the charm, and resumes it when the shell opens.
- `device-cycle` walks Main, Sleeping, Friends, and Settings with Next page, and never shows a log page or a hostname.
- `device-click` opens a bot from its tile, a sleeper from its cot, and a shell or character from Settings. Arrows move spatially. Left and right do not move the sleeping list. Enter opens. Next page is not fully transparent.
- `device-layout` checks the 1, 2, 3, 4, 9, and 12 bot grids, the page control, empty Main with and without indexed threads (“No recent sessions” and “12 indexed” only with threads), a hidden scrollbar, no hostname, no raw event, and that an error bot is not on Sleeping.
- `device-keys` checks Back, Home, Next page, the arrows, Enter, Space, Esc, and Backspace on Main, a bot page, a log, Sleeping, Friends, and Settings, plus the size keys. A paged grid turns before the cycle. An empty Main has no footer hint.
- `device-stall` leaves the word Connecting in place, and after about 10 seconds adds "Can't reach your server. Is Tailscale on?" with Settings and Advanced.
- `device-reconnect` keeps the last screen up after a dropped feed and shows a reconnecting… tag, with no URL on the LCD. The feed comes back on its own.
- `device-log` opens a log from the selected bot or helper. The hint names that log, and the log itself has no hint. Up and down move its pages and do not wrap. Next page on the last sheet leaves for Sleeping. The dots stay on Main. A raw kind stays off the LCD, filler text stays off, a line stops at 80 characters, and screen-only shows 15 lines with no pager. The error header has no mark prefix, and the icon slot uses a pixel badge. The LCD has no second back or home control. An error Now line is the plain reason, and it is hidden when that reason is missing. The token line keeps a space before the middle dot, and the step count sits 6px after the pips. Down does not wrap the last helper. A tight helper row shows the activity in full, keeps the name at 64px with an 8px gap, pads the status 6px from the selection, and swaps the status word for a colored dot.

## How to get to it (user POV)

- Open Grokagatchi. The Lemon Pop shell is already on the desktop.
- Arrow keys move between tiles. Enter or a click opens the selection. Back goes up one level and is disabled on Main. Home opens Main. Next page cycles Main, Sleeping, Friends, and Settings, and turns a long list first. Esc and Backspace are Back.
- Sleeping is its own page. Idle and finished bots are there. An error or a needs-you bot stays on Main.
- A tile shows a sentence such as "Running tests" and, when the feed has them, the current step and the minutes on task. A missing field is left off.
- A bot that has been quiet wears the worried face. A needs-you bot has a pink border and a question mark. An error bot has a red border and an exclamation mark.
- On Settings, Left and Right change the shell or the character. Advanced is the last row. The server URL is only in the Advanced window.
- Minimize with the nub or the keychain ring. The charm stops moving until you open the shell.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.

- **Buttons.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive device`. The caps read BACK, HOME, and NEXT. ArrowRight changes the selected name. Enter opens the drill. Next page shows SLEEPING. Home returns to the rows. Back is disabled on Main. The words sit on the caps in Press Start 2P, at least 8px, and stay inside the egg at 100% and at 200%.
- **Nap.** Main does not contain DATA TOOLS or MAIL CLIENT. The nap strip shows an Error alert. One press of C shows both names. Two more presses return to Main.
- **Activity.** The Web App row's phrase includes "Running tests" and does not include the cargo command.
- **Steps.** The same row reads "Step 3 of 5: Run the tests".
- **Time.** The Web App row includes "14m". Night Owl's cot reads idle now and has no minute count.
- **Stuck.** Api Server's sprite is `st-worried` and the row reads "Waiting for approval".
- **Alerts.** A Needs you icon is visible. Next page and Home do not clear it. After a reload the icon is back and the bridge `notes` include a body containing "Needs you".
- **Shells.** Settings starts on Lemon Pop. B selects Smoke, a reload keeps Smoke, and two more presses return to Lemon Pop. The bridge `settings.shell` matches.
- **Pickers.** A selects the first bot and B changes its character label. A reload keeps the new label. Twelve more presses return to the first label. NOTIFY turns off and back on, and `settings.notifications` follows.
- **Rename.** The document title is Grokagatchi, the shell SVG text includes GROKAGATCHI, and the quit button reads QUIT GROKAGATCHI.
- **Friends.** `app/src/machine.ts` lists `["main", "sleeping", "friends", "settings"]`. The shell `data-pages` is `main sleeping friends settings`, four dots are drawn, and the LCD says Friends are coming soon. Settings has no Connect GitHub row.
- **Keys.** `device-keys` walks Back, Home, Next page, the arrows, Enter, Space, Esc, and Backspace on every page, and the size keys. The footer is one line, `Enter or click: …`.
- **Cycle.** From Main, C shows SLEEPING, C shows the server box, and C returns to the rows. The LCD never shows a LOG heading.
- **Clicks.** Clicking a tile opens its drill, and Back returns to Main. Arrows move spatially. Left and right do not move Sleeping. Enter opens. Next page is not fully transparent. A shell tile and a character row change the saved choice, and the character returns to where it started.
- **Log.** On Api Server, B reads Open Api Server log and the log hides A. The drafter row opens Open drafter log and B reads Back to Api Server. C shows SLEEPING. Web App's log shows 10 lines, Next page (2/2), then page 2, and A wraps to 1/2. The LCD has no raw kind, no hostname, no run of eight of the same character, and no 81st character of a capped line. Screen-only shows 15 lines and no pager. Data Tools reads Finished, and Night Owl reads Starting up…. Mail Client's header reads Step 4 of 4 · Error with no leading mark, and the error and needs-you rows use a pixel badge. A cast named Time Tracker, in needs-you and in error, is the only working bot, so Main hides A. On its page, A reads Next: scout and is hidden once scout is selected, because that would wrap back to Time Tracker. ◂ Main stays clear, and Sleeping stays whole beside Open Time Tracker log. The error Now line reads Login failed on the CRM, and it is absent when the reason is missing. The token line reads this run · with a space, the step count sits 6px after the pips, and scout's row shows Writing the draft without clipping it. A longer activity on that row hides the status word and shows a colored dot instead.
- **Omit.** Night Owl's cot does not say asleep, Idle, Thinking, or show an invented phrase. A recent last activity reads idle now.
- **Sprites.** `app/src/sprites.json` has the 13 keys in pool order. On this machine they match `design/sprites/sprites.json` and `design/tamagotchi/characters/sprites.json`.
- **Still.** The Docs Bot sprite element is still connected after 1500ms. A working sprite's body animation is `bobw`.
- **Pause.** Collapsing adds `paused` on the body and the charm sprite's animation play state is `paused`. Opening the charm removes `paused`.

## Gotchas

- Friends is in the cycle and stays locked until the feed says GitHub is connected. Connect GitHub shows a coming-soon note and does not unlock Friends. The log is not a cycle page. The server URL is only in the Advanced window. The LCD does not repeat Back or Home; those are the shell buttons.
- An empty string from the feed is hidden. Do not substitute "asleep", "Idle", or an em dash.
- The working bob, the worried tremble, and the alert bounce are idle loops. Every other animation waits for a data change. The charm pauses all of them, including the idle loops.
- Shell ids are `lemon-pop`, `smoke`, and `bubble`. The Pearl label is the display name of `bubble`.
- The footer is one line. A long hint ellipsizes. The needs-you and error badges sit on the pet. A helper name is 64px wide, then an 8px gap, and the status sits 6px inside the dashed selection.
