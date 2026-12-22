# Ask an AI app about a room

**Pictures go to whichever AI app you connect.** That includes everything visible in a contact sheet. The app may send pictures to its provider and keep copies. Check [which rooms are available](rooms.md) with `./kumo rooms` before connecting. By default Kumo looks in Downloads.

[Build Kumo on the Mac](build.md) with Node.js 22 or newer. The app starts `./kumo mcp` on demand over standard input and output. It opens no network port. The five read-only tools accept room names or IDs and cannot write files or change settings.

## Connect one app

Run commands from the Kumo folder. For JSON, replace `/absolute/path/to/kumo` with the full path to the **executable** printed by `echo "$PWD/kumo"`. Keep existing servers when adding the Kumo entry.

| App | Setup |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/mcp) | Run `claude mcp add --scope user kumo -- "$PWD/kumo" mcp`. |
| [Codex](https://developers.openai.com/codex/mcp) | Run `codex mcp add kumo -- "$PWD/kumo" mcp`. |
| [Gemini CLI](https://geminicli.com/docs/cli/cli-reference/) | Run `gemini mcp add kumo "$PWD/kumo" mcp --scope user`. |
| [Claude Desktop](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers) | In Settings → Developer → Edit Config, add the entry below and fully quit and reopen Claude. |
| [Cursor](https://cursor.com/guides/coding-agent-mcp) | Add the entry below to `~/.cursor/mcp.json`. |

```json
{
  "mcpServers": {
    "kumo": { "command": "/absolute/path/to/kumo", "args": ["mcp"] }
  }
}
```

[ChatGPT Desktop](https://help.openai.com/en/articles/20001256-plugins-in-chatgpt) supports local apps in plugins. It does not use the Codex setup. Kumo ships a stdio server only.

If an app started from the Dock cannot find Node, set `env.PATH` in its server entry to include the folder containing Node 22 or newer. Kumo also checks standard Homebrew and nvm installations.

## Try it

Ask “How wide is the office desk? Will a 1.8 metre mat fit across it? Where and when did you last see my monitor?”

The app can list rooms, look over a contact sheet, zoom in and box a sighting, measure with marked close-ups, or repeat a measurement from its reference. Each measurement includes a command to open the answer in 3D with `./kumo open`. See [how to check the evidence](ask.md).

Claude Code and Codex CLI answered the questions using temporary connections to the synthetic office. Their installation commands were checked against CLI help. The other setups come from the linked documentation. Kumo uses the [official TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/v2/), sends a short text summary alongside structured data and limits each JPEG to 650,000 bytes before base64 encoding. This leaves room for metadata under the [reported 1 MB desktop limit](https://github.com/CursorTouch/Windows-MCP/issues/155). [Claude Code also limits tool output](https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings).
