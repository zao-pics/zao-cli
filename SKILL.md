---
name: zao-cli
description: Zero-dependency CLI & MCP bridge for Zao (造像) — browser OAuth 2.1 PKCE login (with background helper & remote --manual mode), auto Skill & MCP registration (`zao login --mcp`), live MCP tools (`zao tools` / `zao call`), and /v1/generations automation.
---

# Zao CLI (`@zao-pics/cli`)

Connect any shell-capable AI coding agent (Claude Code, Codex, Cursor, Antigravity, OpenClaw) or terminal workflow to **Zao (造像)** in one step.

## Install & Sign In

```bash
npm i -g @zao-pics/cli@latest
zao login --mcp    # OAuth 2.1 PKCE browser sign-in + auto Skill + optional MCP registration
zao whoami         # Verify signed-in account email, scopes, and credits
zao balance        # Human-readable balance, monthly cap, and top-up link
zao tools          # Inspect all live Zao MCP tools & operating rules
```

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
zao mcp status                      # Show CLI-managed MCP registrations
zao mcp remove                      # Remove CLI-managed MCP registrations (run before uninstalling)
zao logout                          # Revoke OAuth tokens on server and remove local credentials/MCP/skill
```

Or use an application API key created in `/developer/keys`:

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

# Billable / processing tools require explicit --yes (otherwise exit code 5)
zao call create_tasks '{"tasks":[{"kind":"image","prompt":"minimalist ceramic vase","aspect_ratio":"16:9","resolution":"2K"}]}' --yes
zao call wait_tasks '{"task_ids":["<task_id>"],"wait_seconds":25}'
```

Finished media URLs returned by `zao call` are saved automatically to `./zao-outputs/` (with `.gitignore` set to `*` on creation; pass `--no-download` to disable).

## Direct REST Shortcut Commands

```bash
zao models --kind all
zao quote --model seedance-2.5 --resolution 720p --duration 5
zao upload ./hero.png
zao generate --prompt "minimalist studio ceramic vase, soft daylight" --aspect 16:9 --resolution 2K --out hero.png
zao edit --prompt "change studio backdrop to warm sandstone" --image ./hero.png --out hero-v2.png
zao video --prompt "slow camera push-in across ceramic vase" --first-frame ./hero.png --resolution 720p --duration 5 --out clip.mp4
zao voices --language zh --page-size 10
zao speech --text "欢迎使用造像多模态平台" --voice <voice_id> --transcript --out vo.mp3
zao sfx --prompt "crisp studio shutter click" --duration 2 --out sfx.mp3
zao music --prompt "warm minimalist acoustic background music" --instrumental --out bgm.mp3
zao overlay --image ./hero.png --template ecom-hero-badge --title "Ceramic Vase" --subtitle "Handcrafted stoneware" --badge "NEW" --price "$49" --cta "Shop Now" --out hero-card.png
zao smart-crop --image ./hero.png --aspect 1:1,9:16,16:9 --out ./crops/
zao concat --clip <vid_task_1> --clip <vid_task_2> --transition fade --voiceover <tts_task_id> --bgm <music_task_id> --bgm-ducking --subtitles <tts_task_id> --subtitle-style clean --out final.mp4
zao task <generation_id> --out clip.mp4
```

All billable REST POST commands support `--idempotency-key <key>`, `--max-credits <n>`, and `--webhook-url <https://...>`. Exit codes: `0` ok, `1` error, `2` usage, `3` not signed in, `4` rate limited, `5` confirmation required (`--yes`).
