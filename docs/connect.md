# Ask an AI app about a room

[Build Kumo](build.md) on your Mac, then run commands from the Kumo folder. **Pictures go to the connected app**, which may send them to its provider or keep copies. Check [which rooms it can see](rooms.md) with `./kumo rooms` first.

| App | Setup |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/mcp) | Run `claude mcp add --scope user kumo -- "$PWD/kumo" mcp`. |
| [ChatGPT desktop, Codex CLI and IDE extension](https://learn.chatgpt.com/docs/extend/mcp) | Run `codex mcp add kumo -- "$PWD/kumo" mcp` once. All three share this configuration on the same Codex host. |
| [Gemini CLI](https://geminicli.com/docs/cli/cli-reference/) | Run `gemini mcp add kumo "$PWD/kumo" mcp --scope user`. |
| [Claude Desktop](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers) | In Settings → Developer → Edit Config, add the entry below and fully quit and reopen Claude. |
| [Cursor](https://cursor.com/guides/coding-agent-mcp) | Add the entry below to `~/.cursor/mcp.json`. |

For Claude Desktop and Cursor, replace `/absolute/path/to/kumo` with the executable path printed by `echo "$PWD/kumo"`. Keep any existing servers.

```json
{
  "mcpServers": {
    "kumo": { "command": "/absolute/path/to/kumo", "args": ["mcp"] }
  }
}
```

## Try it

Ask “Draw my office to scale, show me two useful perspectives and tell me what you couldn’t see.” The reply should hold a plan, two views and the gaps. See [what it can draw from](ask.md#ask-for-a-drawing).

Or ask “How wide is the office desk? Will a 1.8 metre mat fit across it? Where and when did you last see my monitor?”

For a [private 3D home](home.md#follow-a-point-to-a-photograph-or-a-model), set `page: true` on `draw_home`. Add `previews: true` to embed reduced camera views, including areas outside the cutaway. **Copy for agent** on a point gives the exact `lookCloser`, `findAngles` and `buildDetail` arguments to pass to `look_closer`, `find_angles` and `build_detail`. They read the original recordings.

For a [whole home in 3D](model.md), ask “Show me the office from the stairs and tell me what the depth camera saw.” Use `build_home_model` with connected rooms, then `inspect_home_model` with the returned ID and a viewpoint. Use `probes` to follow a surface back to its original photo and depth. Append `view.probes[].fragment` for a hit to [the matching offline page URL](model.md#open-the-surface-an-agent-picked) to show the person exactly where you looked. For a second check, `check_home_model` shows [the saved surface beside a reserved camera view](model.md#check-the-model-against-reserved-views). Use `shown.sample.fragment` to open the model at that ring.

To see whether the home and a second model share an error, set `closeUp: true` on `check_home_model`. Check `closeUp.status`, then read [the comparison at the mark](model.md#compare-a-close-up-at-the-mark) in `closeUp.point`. Its `confidence` comes from the depth camera. Check [other reserved views](model.md#can-another-unused-view-check-the-mark) in `closeUp.crossCheck`. The three counts in `within3cm` use the same samples. A null count means there was no comparison. Keep `closeUp.otherViews` separate because those frames helped build the close-up. Pass a sample's `lookCloser` from either group to `look_closer` for the source photograph. Read `byConfidence` for the totals at each sensor level.

For the 3D file, pass `shown.sample.measured.buildDetail` from `check_home_model` to `build_detail` when present. It sets `holdOut: true` for a [close-up checked against the same camera](detail.md#check-the-same-point-in-a-close-up). Match `anchor.depthId` to the original reading and compare the patch counts, including gaps.

For a [textured model](detail.md), ask “Build a close 3D view of the back of the desk, show me another angle and check the cables in the source photos.” Use `build_detail` with `scope: "room"` to see the space around the camera. Supply `withRoom` in room scope to [check a second walk](detail.md#fill-in-a-room-from-a-second-walk) and add the surfaces it sees. Read `point.photo.recordingId` with the frame number. Omit `scope` for a close-up of the selected point. Request `page: true` for an offline page containing the full original pictures.

If a part is hard to see, ask “Look for a clearer camera angle in my other recording.” `find_angles` returns [marked photo crops](detail.md#find-another-camera-angle) with their original coordinates. Check the subject in the pictures before using a suggested point.

The app starts Kumo on demand over standard input and output. It opens no network port. Its tools work with room names and IDs and never change a scan. [Proposals](proposals.md) are kept apart from it. A measurement includes a command you can run to see it in the room in 3D. See [how to check the evidence](ask.md).

The running server reopens each file and checks its identity, size, modification time and change time. It still lists the watched folders and reads your room names on every lookup. A missing file cannot supply a cached answer.

Kumo can reuse up to 12 complete KUMO/1 indexes, three recent scans and one [combined home](home.md) for up to ten minutes after use. The shared index list skips videos, partial scans and indexes that take more than 4 MiB of reads to build. It keeps frame and mesh metadata in memory and closes the files. Entries can expire earlier if the heap and array buffers together exceed 2 GB.

## Where the pictures go

A picture in a tool result reaches the app, but many apps do not show it to you. Claude Code gives it to the model, and its reply is text only. So Kumo also keeps each picture as a file and the app puts it in the reply as a Markdown image. An app that shows local images shows it in the conversation. Others show its name or path, which you can open on the Mac that runs Kumo.

The files are in `~/Library/Caches/Kumo/pictures/`, or in `pictures` inside `KUMO_HOME` when that is set. Only your account can read them. Kumo makes the folder and chooses the names, so an app cannot write anywhere else. If something else is already there, such as a link or a folder Kumo did not make, Kumo leaves it alone and the picture comes without a file. It removes a picture 30 days after it was last made, the next time it keeps one. Until then, treat them like the scan. You can delete them at any time.

## If something is missing

If no rooms appear, put a `.kumo` scan in Downloads or another watched folder. If the app cannot find Node.js 22 or newer, include its bin folder in the server’s `env.PATH`. Kumo checks standard Homebrew and nvm installations.

Claude Code answered the drawing request, and Claude Code and Codex CLI answered the other questions, with temporary connections to the synthetic office. Their setup commands were checked against CLI help. The other setups, including ChatGPT desktop, were checked against documentation only.
