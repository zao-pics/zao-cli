# `@zao-pics/cli`

Zero-dependency command-line utility for **Zao (造像)** unified `/v1/generations` multimodal AI API — image generation & editing, video generation (T2V / I2V / R2V), audio (TTS with SRT, SFX, Music), deterministic media sandbox (`overlay`, `smart-crop`, `concat`), cost quotes, presigned uploads, and OAuth 2.1 PKCE login.

[Website](https://zao.pics) · [API Docs](https://zao.pics/docs) · [TypeScript SDK](https://github.com/zao-pics/zao-sdk) · [Agent Plugin](https://github.com/zao-pics/zao-agent-plugin)

## Installation

```bash
npm install -g @zao-pics/cli
```

Or run directly with `npx`:

```bash
npx @zao-pics/cli --help
```

Requires Node.js >= 18.

## Authentication

Sign in interactively via browser OAuth 2.1 PKCE (stores credentials in `~/.config/zao/credentials.json` with `0600` permissions):

```bash
zao login
zao whoami
zao logout
```

Or use an API key created at `https://zao.pics/developer/keys`:

```bash
export ZAO_API_KEY="<your-api-key>"
```

## Common Commands

```bash
# Discover live models, check account balance, and get a free credit quote
zao models --kind all
zao account
zao quote --model seedance-2.5 --resolution 720p --duration 5

# Image generation and editing (auto-uploads local files via /v1/uploads)
zao generate --prompt "minimalist studio ceramic vase, soft daylight" --aspect 16:9 --resolution 2K --out hero.png
zao edit --prompt "change studio backdrop to warm sandstone" --image ./hero.png --out hero-v2.png

# Video generation (T2V / I2V / R2V)
zao video --prompt "slow camera push-in across ceramic vase" --first-frame ./hero.png --resolution 720p --duration 5 --out clip.mp4

# Audio: voices, TTS speech (with optional SRT), sound effects, and music
zao voices --language zh --page-size 10
zao speech --text "欢迎使用造像多模态平台" --voice <voice_id> --transcript --out vo.mp3
zao sfx --prompt "crisp studio shutter click" --duration 2 --out sfx.mp3
zao music --prompt "warm minimalist acoustic background music" --instrumental --out bgm.mp3

# Deterministic media sandbox tools
zao overlay --image ./hero.png --template ecom-hero-badge --title "Ceramic Vase" --subtitle "Handcrafted stoneware" --badge "NEW" --price "$49" --cta "Shop Now" --out hero-card.png
zao smart-crop --image ./hero.png --aspect 1:1,9:16,16:9 --out ./crops/
zao concat --clip <vid_task_1> --clip <vid_task_2> --transition fade --voiceover <tts_task_id> --bgm <music_task_id> --bgm-ducking --subtitles <tts_task_id> --subtitle-style clean --out final.mp4

# Poll and download an existing task
zao task <generation_id> --out clip.mp4
```

## Reliability Flags

All billable POST commands support:

- `--idempotency-key <key>`: Safe retries without duplicate billing
- `--max-credits <n>`: Rejects with HTTP 422 before queueing if quote exceeds limit
- `--webhook-url <https://...>`: Async `generation.*` webhook callback (with optional `--webhook-secret <secret>`)

## Testing

```bash
npm test
```

## License

[Apache-2.0](./LICENSE)
