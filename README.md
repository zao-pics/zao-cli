# `@zao-pics/cli`

Zero-dependency CLI & MCP bridge for **Zao (造像)** multimodal AI — browser OAuth 2.1 PKCE login (with background helper & remote `--manual` flow), automatic Agent Skill & MCP registration (`zao login --mcp`), Grok Bot connector handoff, full access to all 21 live MCP tools (`zao tools` / `zao call`), image/video/audio generation, and deterministic media sandbox.

[Website](https://zao.pics) · [Connect MCP](https://zao.pics/plugins) · [API Docs](https://zao.pics/docs) · [TypeScript SDK](https://github.com/zao-pics/zao-sdk) · [Agent Plugin](https://github.com/zao-pics/zao-agent-plugin)

## Installation

```bash
npm install -g @zao-pics/cli@latest
```

Requires Node.js >= 18.

## Quick Start (for Claude Code, Codex, Grok Bot, or Terminal)

```bash
zao login --mcp --via codex   # OAuth 2.1 PKCE browser sign-in + managed Skill + MCP setup (claude-code/codex/grokbot)
zao check --via codex         # Verify account, live MCP tools/list, and host registration
zao whoami                    # Show signed-in account email, scopes, and credits
zao balance                   # Human-readable credit balance, monthly cap, and top-up link
zao tools                     # List all live Zao MCP tools & agent operating rules
```

### Remote / SSH / Container Sign-In

```bash
zao login --manual
# Open the printed URL in any browser, approve access, copy the authorization code, then:
echo "<code_from_browser>" | zao login --complete --request <request_id>
```

### MCP & Skill Management

```bash
zao status                          # Local-only sign-in, skill, and MCP registration status
zao mcp install [--via <host>]      # Register Zao MCP reusing CLI credentials (claude-code/codex/grokbot/cursor/antigravity)
zao mcp status                      # List CLI-managed MCP registrations
zao mcp remove                      # Remove CLI-managed MCP registrations (run before uninstalling)
zao logout                          # Revoke OAuth tokens on server and remove local credentials/MCP/skill
```

`zao login` and `zao mcp install` never overwrite user-authored skills or manually configured MCP entries.

Or configure an application API key created at `https://zao.pics/developer/keys`:

```bash
export ZAO_API_KEY="<your-api-key>"
```

## Full MCP Access (`zao tools` & `zao call`)

```bash
# Discover tools and inspect one tool schema
zao tools
zao tools create_tasks

# Load methodology skills (0 credits)
zao call search_skills '{}'
zao call load_skill '{"skill_id":"video-director"}'

# Quote credits before spending (0 credits)
zao call estimate_cost '{"tasks":[{"kind":"image","prompt":"minimalist studio ceramic vase","aspect_ratio":"16:9","resolution":"2K"}]}'
zao call estimate_cost '{"tool":"analyze_media","analysis_mode":"qa"}'

# Show the quote, wait for explicit user approval, then pass --yes (missing --yes exits with code 5)
zao call create_tasks '{"tasks":[{"kind":"image","prompt":"minimalist studio ceramic vase","aspect_ratio":"16:9","resolution":"2K"}]}' --yes
zao call wait_tasks '{"task_ids":["<task_id>"],"wait_seconds":25}'
```

Finished outputs from `zao call` are saved automatically to `./zao-outputs/` (with `.gitignore` set to `*` on creation; pass `--no-download` to disable).

## Direct REST Shortcut Commands

Generation and processing shortcuts require explicit `--yes` (missing `--yes` exits with code 5):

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

All billable REST POST commands support `--idempotency-key <key>`, `--max-credits <n>`, and `--webhook-url <https://...>`.

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General / server error |
| `2` | Invalid arguments / usage |
| `3` | Not signed in / auth expired |
| `4` | Rate limited |
| `5` | Explicit confirmation required (`--yes`) |

## Testing

```bash
npm test
```

## License

[Apache-2.0](./LICENSE)
