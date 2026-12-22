# Milestone 04 · Let any AI into the room

As of 2026-12-22. Plan and outcome for [milestone 04](https://github.com/wlkr-si/kumo/milestone/7): #47, #48, #49.

| Piece | Issue | Status |
| --- | --- | --- |
| A size answer carries a reference that measures it again, and every command resolves its input in one place | prep | merged 2026-12-22 in #50 |
| Rooms by name | #47 | merged 2026-12-22 in #52 |
| Any AI app over MCP | #48 | merged 2026-12-22 in #53 |
| The room and its answers in 3D | #49 | merged 2026-12-22 in #54 |

## Decisions

- 2026-12-22 · Shane set the direction: the tape measure of the future, bringing the physical into digital and connecting the human world with AI. Work is judged by whether a person or an AI can visibly do something new, and agents do not hand him chores.
- 2026-12-22 · The old milestones 04 to 06 became 05 to 07. Their GitHub numbers (4, 5, 6) did not change, and this one is number 7.
- 2026-12-22 · A size reference holds only the picks, the direction and any fit size. Every client measures again from it, so no two clients can show different numbers (#50).
- 2026-12-22 · Rooms are found when someone asks. Nothing watches in the background, and a scan is never copied, moved or changed.
- 2026-12-22 · The server for AI apps takes room names only, never file paths, and writes nothing.
- 2026-12-22 · The room ID comes from the recording. Two files with one recording ID and the same first frame are treated as copies (#52). A copy altered later in the file would be hidden.
- 2026-12-22 · The settings lock uses `O_EXLOCK`, which only macOS has (#52). A Linux build would need another lock.
- 2026-12-22 · Pictures for AI apps are JPEGs under 650,000 bytes, because apps cap the size of a tool result (#53).
- 2026-12-22 · The 3D page is one offline file holding points, answers and only the pictures behind them, so it needs no server (#54). Measuring from the original pictures still needs the scan.
- 2026-12-22 · Each file load in the viewer is one object that settles once (`web/load.ts`, #54). Starting another ends the old one and everything waiting for it.

## Proof on main at wlkr-si/kumo@c967703, synthetic office

The simulated desk is 2 m wide. Each app had only the Kumo connection, with no shell and no repo, and got one plain question.

| | Claude Code | Codex |
| --- | --- | --- |
| Desk width | 1.96 m (1.87 to 2.05) | 1.93 m (1.84 to 2.02) |
| Does a 1.8 m mat fit | yes | yes |
| Monitor last seen | final frame, 3.4 s | final frame, 3.4 s |

Both answers were then opened in one 3D room. The length, range and every 3D point read from `window.kumo` were the same numbers the apps had been given.

## What this does not show

- A real phone, Safari, Claude Desktop, ChatGPT desktop, Gemini CLI or Cursor. Their setup comes from documentation or command help.
- `./kumo open` launching a real browser. A stand-in received the right browser and page.
- A scan still arriving over AirDrop, or macOS denying access to Downloads. Both were simulated.
- An earlier Codex run called a `too_close` fit "probably fits". The tool text was changed and five later runs reported fits correctly, which does not prove that every AI app will.
