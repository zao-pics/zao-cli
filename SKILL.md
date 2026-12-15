---
name: zao-cli
description: Zero-dependency CLI & MCP bridge for Zao (造像) — browser OAuth 2.1 PKCE login (with background helper & remote --manual mode), auto Skill & MCP registration (`zao login --mcp`), live MCP tools (`zao tools` / `zao call`), and /v1/generations automation.
---

# Zao CLI (`@zao-pics/cli`)

Connect any shell-capable AI coding agent (Claude Code, Codex, Grok Bot) or terminal workflow to **Zao (造像)** in one step.

## Install & Sign In

```bash
npm i -g @zao-pics/cli@latest
zao login --mcp --via codex
zao check --via codex
```

Replace `codex` with `claude-code` or `grokbot` as appropriate. Keep the same `--via` for CLI fallback to use the signed-in account. Repeated setup reuses a valid sign-in for the same server. To switch accounts, use `zao login --mcp --force --via <host>`. Check the returned registration status. Only a native `get_account` call verifies that the connector is loaded in this conversation. Never generate a sample during setup.

### Grok Bot

Run `zao login --mcp --via grokbot` on the Bot computer and let the user approve sign-in in that computer’s browser. Credentials and Command connectors are shared with other Bots on the same account. Never paste secrets into chat.

When `mcp.status` is `requires_host_action`, ask Grok Bot to add a Command MCP connector using the returned `mcp.name`, `mcp.command`, and `mcp.args`. Preserve the argument array. Reuse an existing matching connector. Verify by calling its `get_account` tool. Use `zao call get_account --via grokbot` while waiting for the connector to load.

Run `zao mcp install --via grokbot` to retrieve the settings again after login. Grok Bot manages connector status and removal separately from `zao mcp status` and `zao logout`.

### Remote / SSH / Container Sign-In

```bash
zao login --manual
# Open the printed URL in any browser, approve access, copy the authorization code, then:
echo "<code_from_browser>" | zao login --complete --request <request_id>
```

### Manage Credentials, Skills & MCP Registrations

```bash
zao status                          # Local-only status (no network call)
zao mcp install [--via <host>]      # Register Zao MCP reusing CLI login (claude-code/codex/cursor/antigravity)
zao mcp status                      # Show CLI-managed MCP registrations for this server
zao mcp remove                      # Remove CLI-managed MCP registrations (run before uninstalling)
zao logout                          # Revoke this server’s OAuth tokens and remove its managed setup
```

For automation without `--via` or `--credentials`, you may use an application API key created in `/developer/keys`:

```bash
export ZAO_BASE_URL="https://zao.pics"
export ZAO_API_KEY="<your-app-api-key>"
```

## Full MCP Access via CLI (`zao tools` & `zao call`)

`zao tools` and `zao call` talk directly to `https://zao.pics/mcp`, giving immediate access to all 21 MCP tools (including dynamic methodology skills, Zao Drive, Video X-Ray `analyze_media`, `sandbox_exec`, `remove_background`, `upscale_image`, and batch `create_tasks`).

```bash
# Discover tools and inspect one tool schema
zao tools
zao tools create_tasks

# Load creative methodology skills (0 credits)
zao call search_skills '{}'
zao call load_skill '{"skill_id":"video-director"}'

# Quote credits before spending (0 credits)
zao call estimate_cost '{"tasks":[{"kind":"image","prompt":"minimalist ceramic vase","aspect_ratio":"16:9","resolution":"2K"}]}'

# Processing quotes use tool, plus analysis_mode (probe, video, qa) for analyze_media.
zao call estimate_cost '{"tool":"analyze_media","analysis_mode":"qa"}'

# Show the quote, wait for explicit user approval, then use --yes. Requote after changes.
zao call create_tasks '{"tasks":[{"kind":"image","prompt":"minimalist ceramic vase","aspect_ratio":"16:9","resolution":"2K"}]}' --yes
zao call wait_tasks '{"task_ids":["<task_id>"],"wait_seconds":25}'
```

Finished media URLs returned by `zao call` are saved automatically to `./zao-outputs/` (with `.gitignore` set to `*` on creation; pass `--no-download` to disable).

## Direct REST Shortcut Commands

Use these only after approval for the quoted operation. Prefer native MCP when connected. Pass `confirmed: true` to the native tool only after approval. CLI generation and processing require `--yes` and exit with code 5 without it.

```bash
zao models --kind all
zao quote --model seedance-2.5 --resolution 720p --duration 5
zao upload ./hero.png
zao generate --prompt "minimalist studio ceramic vase, soft daylight" --aspect 16:9 --resolution 2K --out hero.png --yes
zao edit --prompt "change studio backdrop to warm sandstone" --image ./hero.png --out hero-v2.png --yes
zao video --prompt "slow camera push-in across ceramic vase" --first-frame ./hero.png --resolution 720p --duration 5 --out clip.mp4 --yes
zao voices --language zh --page-size 10
zao speech --text "欢迎使用造像多模态平台" --voice <voice_id> --transcript --out vo.mp3 --yes
zao sfx --prompt "crisp studio shutter click" --duration 2 --out sfx.mp3 --yes
zao music --prompt "warm minimalist acoustic background music" --instrumental --out bgm.mp3 --yes
zao overlay --image ./hero.png --template ecom-hero-badge --title "Ceramic Vase" --subtitle "Handcrafted stoneware" --badge "NEW" --price "$49" --cta "Shop Now" --out hero-card.png --yes
zao smart-crop --image ./hero.png --aspect 1:1,9:16,16:9 --out ./crops/ --yes
zao concat --clip <vid_task_1> --clip <vid_task_2> --transition fade --voiceover <tts_task_id> --bgm <music_task_id> --bgm-ducking --subtitles <tts_task_id> --subtitle-style clean --out final.mp4 --yes
zao task <generation_id> --out clip.mp4
```

All billable REST POST commands support `--idempotency-key <key>`, `--max-credits <n>`, and `--webhook-url <https://...>`. Exit codes: `0` ok, `1` error, `2` usage, `3` not signed in, `4` rate limited, `5` confirmation required (`--yes`).
