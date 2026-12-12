# pocket-opencode

A Telegram bot daemon that runs on your Windows PC and lets you drive the local [opencode](https://opencode.ai) agent from your phone: send prompts, switch models/agents/projects, watch responses stream into a single Telegram message, approve tool permissions, and inspect diffs — using Telegram long polling and loopback connections on the PC.

## How it works

```
Telegram (your phone)
   │  long polling
   ▼
pocket-opencode daemon (Bun + grammY + SQLite)
   │  HTTP + SSE (127.0.0.1)
   ▼
opencode serve --port 4096
   ▼
your projects
```

## Requirements

- [Bun](https://bun.sh) 1.4.5
- [OpenCode CLI 2.2.1](https://github.com/anomalyco/opencode/releases/tag/v2.2.1). Put it on PATH or set `POCKET_OPENCODE_BINARY` to its full executable path.
- A Telegram bot token (create a bot via [@BotFather](https://t.me/BotFather))
- Your Telegram user ID (get it from [@userinfobot](https://t.me/userinfobot))

## Setup

1. `bun install`
2. `Copy-Item config.example.json config.json` (PowerShell) and fill in:
   - your bot token from @BotFather
   - your numeric Telegram user ID in `"allow"`
   - your project name/path in `"projects"`
3. `bun run start`

The daemon prints a **6-digit pairing code** at startup. Each allowlisted account pairs once by sending `/pair <code>` in a private chat with the bot. If OpenCode is already running with a password, set `OPENCODE_PASSWORD` before starting the bot. The daemon reports credential mismatches and leaves the existing process running.

## Configuration

`config.example.json` is the template — copy it to `config.json` and replace the placeholders:

```json
{
  "telegram_token": "123456:REPLACE_WITH_YOUR_TELEGRAM_BOT_TOKEN",
  "opencode_port": 4096,
  "db_path": "pocket.db",
  "allow": [111111111],
  "projects": [
    { "name": "myproject", "path": "C:/code/myproject" }
  ]
}
```

- `telegram_token` — the token @BotFather gave you when you created the bot.
- `allow` — array of Telegram user IDs allowed to talk to the bot. **Your** numeric ID comes from @userinfobot. This is the hard allowlist: nobody else is processed.
- `projects` — real folders on this PC; add more entries to switch between them with `/cd`.
- `opencode_port` / `db_path` — optional; defaults shown.

`config.json` is gitignored — your token never gets committed.

## Commands

| Command | Action |
|---------|--------|
| *(plain text)* | send a prompt to opencode in the active project |
| `/status` | active project, session, model/agent/thinking overrides, opencode health |
| `/new` | start a fresh opencode session |
| `/model` | pick a model (inline keyboard) |
| `/agent` | pick an agent (inline keyboard) |
| `/think <low\|medium\|high\|max>` | store a thinking-level preference |
| `/cd` | switch to a configured project |
| `/project`, `/session` | browse projects or sessions |
| `/stop` | abort the current run |
| `/undo` | revert opencode's last change |
| `/diff` | show changed files (+additions/-deletions) |

## Streaming

The bot follows OpenCode's `/api/event` stream. It matches a queued input to its original Telegram chat before relaying text or permission requests. It edits the original reply and sends additional messages if the final text exceeds Telegram's message limit.

## Thinking levels

`/think` stores your preference and shows it in `/status`. OpenCode controls the active model variant.

## Security notes

- Only paired private chats with allowlisted Telegram accounts can use the bot. Grant access only to people you trust with the OpenCode installation and its sessions.
- A permission decision must come from the same account, chat, and message that received the request.
- opencode is talked to over `127.0.0.1` only; nothing listens on external interfaces.
- `config.json` (contains your bot token) is gitignored; `*.db` state files too.

## Run

```
bun run start
```

Ctrl+C stops the daemon gracefully (bot stops, SQLite closes).


## Tests

Run `bun test` and `bun run typecheck`. The integration test drives the bot with two paired Telegram accounts, a local server that speaks the OpenCode 2.2.1 API, and an intercepted Telegram API. It checks the final edited text and its chat and message IDs.

The optional Rust manager is separate from the Telegram bot. Run its tests with `cargo test --locked --manifest-path rust/Cargo.toml`. If you run the manager, set a nonempty `POCKET_MANAGER_TOKEN` and send it as a Bearer token. The manager binds to loopback and stops only the OpenCode child it started. Its prompt endpoint returns the queued input acknowledgment; clients can follow OpenCode's event stream for results.
