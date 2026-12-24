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

Ask “How wide is the office desk? Will a 1.8 metre mat fit across it? Where and when did you last see my monitor?”

The app starts Kumo on demand over standard input and output. It opens no network port. Its tools work with room names and IDs and only read the scan. A measurement includes a command you can run to see it in the room in 3D. See [how to check the evidence](ask.md).

If no rooms appear, put a `.kumo` scan in Downloads or another watched folder. If the app cannot find Node.js 22 or newer, include its bin folder in the server’s `env.PATH`. Kumo checks standard Homebrew and nvm installations.

Claude Code and Codex CLI answered the questions with temporary connections to the synthetic office. Their setup commands were checked against CLI help. The other setups, including ChatGPT desktop, were checked against documentation only.
