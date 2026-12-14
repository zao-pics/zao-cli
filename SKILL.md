---
name: zao-cli
description: Command-line utility for automating Zao (造像) unified /v1/generations gateway (image, video, audio, and built-in zao/* tools), OAuth PKCE login, cost quotes, and presigned uploads from shell scripts, CI pipelines, or headless terminals when Remote MCP is unavailable.
---

# Zao CLI (`zao` / `zao.mjs`)

Use this skill only in **terminal, CI, or local script environments** where Zao Remote MCP is not connected. In interactive chat clients (Claude, Cursor, ChatGPT, Codex), prefer the `zao` Remote MCP skill instead.

## Authentication & Configuration

Sign in interactively via browser OAuth 2.1 PKCE (saves tokens to `~/.config/zao/credentials.json` with `0600` permissions):

```bash
zao login
zao whoami
zao logout
```

Or configure an application API key created in Zao (`/developer/keys`) via environment variables or `scripts/config.json`:

```bash
export ZAO_BASE_URL="https://zao.pics"
export ZAO_API_KEY="<your-app-api-key>"
```

## Common Commands

```bash
# Inspect live models (image / video / audio / tool), account balance, and credit quote
zao models --kind all
zao account
zao quote --model seedance-2.5 --resolution 720p --duration 5

# Async image generation / edit (auto-uploads local --image/--ref files via /v1/uploads)
zao generate --prompt "minimalist studio ceramic vase, soft daylight" --aspect 16:9 --resolution 2K --out hero.png
zao edit --prompt "change studio backdrop to warm sandstone" --image ./hero.png --out hero-v2.png

# Async video generation (T2V / I2V / R2V)
zao video --prompt "slow camera push-in across ceramic vase" --first-frame ./hero.png --resolution 720p --duration 5 --out clip.mp4

# Audio: voice library, TTS speech (with optional SRT), sound effects, and music
zao voices --language zh --page-size 10
zao speech --text "欢迎使用造像多模态平台" --voice <voice_id> --transcript --out vo.mp3
zao sfx --prompt "crisp studio shutter click" --duration 2 --out sfx.mp3
zao music --prompt "warm minimalist acoustic background music" --instrumental --out bgm.mp3

# Deterministic media sandbox (0 extra generation credits for subscribers)
zao overlay --image ./hero.png --template ecom-hero-badge --title "Ceramic Vase" --subtitle "Handcrafted stoneware" --badge "NEW" --price "$49" --cta "Shop Now" --out hero-card.png
zao smart-crop --image ./hero.png --aspect 1:1,9:16,16:9 --out ./crops/
zao concat --clip <vid_task_1> --clip <vid_task_2> --transition fade --voiceover <tts_task_id> --bgm <music_task_id> --bgm-ducking --subtitles <tts_task_id> --subtitle-style clean --out final.mp4

# Poll an async generation
zao task <generation_id> --out clip.mp4
```

## Reliability Flags (Billable POST Commands)

All billable POST commands (`generate`, `edit`, `video`, `speech`, `sfx`, `music`, `concat`, `overlay`, `smart-crop`) submit to `POST /v1/generations` and support:

- `--idempotency-key <key>`: Sends `Idempotency-Key` header for safe retries without double billing.
- `--max-credits <n>`: Caps maximum allowed credit cost (422 before queueing if exceeded).
- `--webhook-url <https://...>`: Registers an async `generation.*` webhook callback URL (with optional `--webhook-secret <secret>`).

Always run `quote` first and verify your credential has the required `image` / `video` / `audio` scope and `monthly_cap` budget before executing batch scripts.
