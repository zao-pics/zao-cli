import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("scripts/zao.mjs");

const MOCK_MODELS = [
  {
    id: "wan3.0-video",
    kind: "video",
    name: "Wan 3.0",
    capabilities: {
      resolutions: ["480p", "720p", "1080p"],
      aspectRatios: ["16:9", "9:16"],
      minDuration: 2,
      maxDuration: 30,
      defaultDuration: 5,
      audio: true,
      imageToVideo: true,
      endFrame: true,
      referenceToVideo: true,
    },
  },
  {
    id: "gpt-image-2.6",
    kind: "image",
    name: "GPT Image 2.6",
    capabilities: {
      sizes: [
        { size: "1024x1024", aspect: "1:1", tier: "1K" },
        { size: "2560x1440", aspect: "16:9", tier: "2K" },
      ],
      qualities: ["low", "medium", "high"],
      supports_edit: true,
      max_references: 16,
    },
  },
  {
    id: "zao-tts-v1",
    kind: "audio",
    name: "Zao TTS",
    capabilities: { audioKind: "tts" },
  },
  {
    id: "zao-sfx-v1",
    kind: "audio",
    name: "Zao SFX",
    capabilities: { audioKind: "sfx" },
  },
  {
    id: "zao-music-v1",
    kind: "audio",
    name: "Zao Music",
    capabilities: { audioKind: "music" },
  },
];

test("Agent Plugin CLI supports models filtering, account, async image generate, and omni-modal video", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-"));
  const requests = [];
  let uploadCount = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const isJson = String(req.headers["content-type"] || "").includes("application/json");
    const body = raw && isJson ? JSON.parse(raw) : null;
    requests.push({ method: req.method, url: req.url, client: req.headers["x-client"], body });

    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MOCK_MODELS }));
      return;
    }
    if (req.url === "/v1/account") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "account", credits: { unlimited: false, available: 500 }, credential: { scopes: ["image", "video"] } }));
      return;
    }
    if (req.url === "/v1/generations/quote" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { model: body.model, kind: "video", credits: 50, valid: true } }));
      return;
    }
    if (req.url === "/v1/uploads" && req.method === "POST") {
      uploadCount += 1;
      const ext = body.kind === "video" ? "mp4" : body.kind === "audio" ? "mp3" : "png";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        upload_url: `http://127.0.0.1:${port}/put/${uploadCount}`,
        method: "PUT",
        headers: { "Content-Type": body.content_type },
        file_url: `https://assets.example.com/u/${uploadCount}.${ext}`,
      }));
      return;
    }
    if (req.url?.startsWith("/put/") && req.method === "PUT") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.url === "/v1/generations" && req.method === "POST") {
      const isVideo = body.model === "wan3.0-video";
      const id = isVideo ? "vt1" : "it1";
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { id, object: "generation", model: body.model, kind: isVideo ? "video" : "image", status: "queued" } }));
      return;
    }
    if (req.url === "/v1/generations/it1" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: {
          id: "it1",
          object: "generation",
          model: "gpt-image-2.6",
          kind: "image",
          status: "succeeded",
          output: { items: [{ kind: "image", url: `http://127.0.0.1:${port}/asset/out.png`, content_type: "image/png" }] },
        },
      }));
      return;
    }
    if (req.url === "/v1/generations/vt1" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: {
          id: "vt1",
          object: "generation",
          model: "wan3.0-video",
          kind: "video",
          status: "succeeded",
          output: { items: [{ kind: "video", url: `http://127.0.0.1:${port}/asset/out.mp4`, content_type: "video/mp4" }] },
        },
      }));
      return;
    }
    if (req.url?.startsWith("/asset/")) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from("MOCK_MEDIA_BYTES"));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const run = (args) =>
    execFileAsync(process.execPath, [CLI_PATH, ...args, "--base-url", baseUrl, "--api-key", "sk-test", "--poll-ms", "20"]);

  try {
    // 1. models --kind video filters properly
    const { stdout: vModelsOut } = await run(["models", "--kind", "video"]);
    const vModels = JSON.parse(vModelsOut).models;
    assert.equal(vModels.length, 1);
    assert.equal(vModels[0].id, "wan3.0-video");

    // 2. account status
    const { stdout: acctOut } = await run(["account"]);
    assert.equal(JSON.parse(acctOut).credits.available, 500);

    const before = requests.length;
    for (const command of ["generate", "edit", "video", "speech", "sfx", "music", "concat", "overlay", "smart-crop"]) {
      await assert.rejects(run([command]), (error) => error.code === 5 && /--yes/.test(error.stderr));
    }
    assert.equal(requests.length, before, "no uploads or submissions without approval");

    // 3. generate skips video model placed first in catalog and uses POST /v1/generations
    const imgOutPath = path.join(tmpDir, "pic.png");
    const { stdout: genOut } = await run([
      "generate", "--yes", "--prompt", "red fox", "--aspect", "16:9", "--tier", "2K", "--out", imgOutPath, "--client", "Claude Code",
    ]);
    const genJson = JSON.parse(genOut);
    assert.equal(genJson.model, "gpt-image-2.6");
    assert.equal(genJson.status, "succeeded");
    assert.ok(fs.existsSync(imgOutPath));
    const genReq = requests.find((r) => r.url === "/v1/generations" && r.method === "POST" && r.body.model === "gpt-image-2.6");
    assert.equal(genReq.client, "Claude Code");
    assert.equal(genReq.body.input.size, "2560x1440");

    // 4. video omni-modal with local ref image/video/audio uploads and downloads mp4
    const refImg = path.join(tmpDir, "char.png");
    const refVid = path.join(tmpDir, "clip.mp4");
    const refAud = path.join(tmpDir, "bgm.mp3");
    const vidOutPath = path.join(tmpDir, "result.mp4");
    fs.writeFileSync(refImg, Buffer.from("PNG"));
    fs.writeFileSync(refVid, Buffer.from("MP4"));
    fs.writeFileSync(refAud, Buffer.from("MP3"));

    const { stdout: vidOut } = await run([
      "video", "--yes",
      "--prompt", "dance",
      "--resolution", "480p",
      "--duration", "5",
      "--audio", "true",
      "--ref-image", refImg,
      "--ref-video", refVid,
      "--ref-audio", refAud,
      "--out", vidOutPath,
    ]);
    const vidJson = JSON.parse(vidOut);
    assert.equal(vidJson.kind, "video");
    assert.equal(vidJson.status, "succeeded");
    assert.ok(fs.existsSync(vidOutPath));
    const vidReq = requests.find((r) => r.url === "/v1/generations" && r.method === "POST" && r.body.model === "wan3.0-video");
    assert.deepEqual(vidReq.body.input.reference_image_urls, ["https://assets.example.com/u/1.png"]);
    assert.deepEqual(vidReq.body.input.reference_video_urls, ["https://assets.example.com/u/2.mp4"]);
    assert.deepEqual(vidReq.body.input.reference_audio_urls, ["https://assets.example.com/u/3.mp3"]);

    // 5. task command retrieves generation via GET /v1/generations/{id}
    const { stdout: taskOut } = await run(["task", "vt1", "--no-wait"]);
    assert.equal(JSON.parse(taskOut).status, "succeeded");

    // 6. quote command calls POST /v1/generations/quote
    const { stdout: estOut } = await run(["quote", "--model", "wan3.0-video", "--resolution", "720p", "--duration", "5"]);
    assert.equal(JSON.parse(estOut).data.credits, 50);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Agent Plugin CLI supports audio (voices/speech/sfx/music), sandbox (concat/overlay/smart-crop), and idempotency/webhook flags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-m2-"));
  const requests = [];
  let uploadCount = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const isJson = String(req.headers["content-type"] || "").includes("application/json");
    const body = raw && isJson ? JSON.parse(raw) : null;
    requests.push({
      method: req.method,
      url: req.url,
      idempotencyKey: req.headers["idempotency-key"],
      body,
    });

    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MOCK_MODELS }));
      return;
    }
    if (req.url?.startsWith("/v1/voices")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "v_zh_studio", name: "Studio Voice", language: "zh" }],
          pagination: { page: 1, page_size: 10, total: 1, has_more: false },
        }),
      );
      return;
    }
    if (req.url === "/v1/generations" && req.method === "POST") {
      const idByModel = {
        "zao-tts-v1": "at_tts",
        "zao-sfx-v1": "at_sfx",
        "zao-music-v1": "at_music",
        "zao/concat": "vt_concat",
        "zao/render-overlay": "tl_overlay",
        "zao/smart-crop": "tl_crop",
      };
      const id = idByModel[body.model] || "gen_unknown";
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: { id, object: "generation", model: body.model, kind: body.model.startsWith("zao/") ? "tool" : "audio", status: "queued" },
        }),
      );
      return;
    }
    if (req.url?.startsWith("/v1/generations/") && req.method === "GET") {
      const id = req.url.split("/").pop();
      let items = [{ kind: "audio", url: `http://127.0.0.1:${port}/asset/${id}.mp3`, content_type: "audio/mpeg" }];
      let kind = "audio";
      if (id === "vt_concat") {
        kind = "tool";
        items = [{ kind: "video", url: `http://127.0.0.1:${port}/asset/final.mp4`, content_type: "video/mp4" }];
      } else if (id === "tl_overlay") {
        kind = "tool";
        items = [{ kind: "image", url: `http://127.0.0.1:${port}/asset/overlay.png`, content_type: "image/png", width: 1024, height: 1024 }];
      } else if (id === "tl_crop") {
        kind = "tool";
        items = [
          { kind: "image", aspect_ratio: "1:1", url: `http://127.0.0.1:${port}/asset/crop-1x1.png`, content_type: "image/png", width: 1024, height: 1024 },
          { kind: "image", aspect_ratio: "9:16", url: `http://127.0.0.1:${port}/asset/crop-9x16.png`, content_type: "image/png", width: 576, height: 1024 },
        ];
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: { id, object: "generation", kind, status: "succeeded", output: { items } },
        }),
      );
      return;
    }
    if (req.url === "/v1/uploads" && req.method === "POST") {
      uploadCount += 1;
      const ext = body.kind === "video" ? "mp4" : body.kind === "audio" ? "mp3" : "png";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          upload_url: `http://127.0.0.1:${port}/put/${uploadCount}`,
          method: "PUT",
          headers: { "Content-Type": body.content_type },
          file_url: `https://assets.example.com/u/${uploadCount}.${ext}`,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/put/") && req.method === "PUT") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.url?.startsWith("/asset/")) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from("MOCK_BYTES"));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const run = (args) =>
    execFileAsync(process.execPath, [CLI_PATH, ...args, "--base-url", baseUrl, "--api-key", "sk-test", "--poll-ms", "20"]);

  try {
    // 1. voices
    const { stdout: voicesOut } = await run(["voices", "--language", "zh", "--page-size", "10"]);
    assert.equal(JSON.parse(voicesOut).data[0].id, "v_zh_studio");
    assert.ok(requests.some((r) => r.url === "/v1/voices?language=zh&page_size=10"));

    // 2. speech + idempotency-key + webhook-url + --out
    const voOut = path.join(tmpDir, "vo.mp3");
    const { stdout: speechOut } = await run([
      "speech", "--yes",
      "--text",
      "Hello Zao",
      "--voice",
      "v_zh_studio",
      "--transcript",
      "--idempotency-key",
      "idem-speech-1",
      "--webhook-url",
      "https://hooks.example.com/zao",
      "--out",
      voOut,
    ]);
    assert.equal(JSON.parse(speechOut).status, "succeeded");
    assert.ok(fs.existsSync(voOut));
    const speechReq = requests.find((r) => r.url === "/v1/generations" && r.body?.model === "zao-tts-v1");
    assert.equal(speechReq.idempotencyKey, "idem-speech-1");
    assert.equal(speechReq.body.webhook_url, "https://hooks.example.com/zao");
    assert.equal(speechReq.body.input.with_transcript, true);

    // 3. sfx & music
    const sfxOut = path.join(tmpDir, "sfx.mp3");
    const { stdout: sfxStdout } = await run(["sfx", "--yes", "--prompt", "camera shutter", "--duration", "2", "--out", sfxOut]);
    assert.equal(JSON.parse(sfxStdout).id, "at_sfx");
    assert.ok(fs.existsSync(sfxOut));

    const musicOut = path.join(tmpDir, "bgm.mp3");
    const { stdout: musicStdout } = await run(["music", "--yes", "--prompt", "calm lofi", "--instrumental", "--out", musicOut]);
    assert.equal(JSON.parse(musicStdout).id, "at_music");
    assert.ok(fs.existsSync(musicOut));

    // 4. concat with clips, voiceover, bgm ducking, subtitles, and --out
    const concatOut = path.join(tmpDir, "final.mp4");
    const { stdout: concatStdout } = await run([
      "concat", "--yes",
      "--clip",
      "vt_1",
      "--clip",
      "vt_2",
      "--transition",
      "fade",
      "--voiceover",
      "at_tts",
      "--bgm",
      "at_music",
      "--bgm-ducking",
      "--subtitles",
      "at_tts",
      "--subtitle-style",
      "clean",
      "--idempotency-key",
      "idem-concat-1",
      "--webhook-url",
      "https://hooks.example.com/concat",
      "--out",
      concatOut,
    ]);
    assert.equal(JSON.parse(concatStdout).status, "succeeded");
    assert.ok(fs.existsSync(concatOut));
    const concatReq = requests.find((r) => r.url === "/v1/generations" && r.body?.model === "zao/concat");
    assert.equal(concatReq.idempotencyKey, "idem-concat-1");
    assert.equal(concatReq.body.webhook_url, "https://hooks.example.com/concat");
    assert.deepEqual(concatReq.body.input.clips, [{ generation_id: "vt_1" }, { generation_id: "vt_2" }]);
    assert.equal(concatReq.body.input.bgm.ducking, true);
    assert.deepEqual(concatReq.body.input.subtitles, { generation_id: "at_tts", style: "clean" });

    // 5. overlay with local image upload + all flags
    const heroImg = path.join(tmpDir, "hero.png");
    fs.writeFileSync(heroImg, Buffer.from("PNG"));
    const ovOut = path.join(tmpDir, "ov.png");
    const { stdout: ovStdout } = await run([
      "overlay", "--yes",
      "--image",
      heroImg,
      "--template",
      "ecom-hero-badge",
      "--title",
      "Ceramic Vase",
      "--subtitle",
      "Handcrafted",
      "--badge",
      "NEW",
      "--price",
      "$49",
      "--cta",
      "Buy Now",
      "--out",
      ovOut,
    ]);
    assert.equal(JSON.parse(ovStdout).object, "generation");
    assert.ok(fs.existsSync(ovOut));
    const ovReq = requests.find((r) => r.url === "/v1/generations" && r.body?.model === "zao/render-overlay");
    assert.equal(ovReq.body.input.image_url, "https://assets.example.com/u/1.png");
    assert.equal(ovReq.body.input.variants[0].headline, "Ceramic Vase");
    assert.equal(ovReq.body.input.variants[0].subheadline, "Handcrafted");
    assert.equal(ovReq.body.input.variants[0].badge, "NEW");
    assert.equal(ovReq.body.input.variants[0].price, "$49");
    assert.deepEqual(ovReq.body.input.variants[0].bullets, ["Buy Now"]);

    // 6. smart-crop with multiple aspects
    const cropsDir = path.join(tmpDir, "crops");
    const { stdout: cropStdout } = await run([
      "smart-crop", "--yes",
      "--image",
      "https://assets.example.com/u/1.png",
      "--aspect",
      "1:1,9:16",
      "--out",
      cropsDir,
    ]);
    const cropJson = JSON.parse(cropStdout);
    assert.equal(cropJson.saved_paths.length, 2);
    assert.ok(fs.existsSync(cropJson.saved_paths[0]));
    assert.ok(fs.existsSync(cropJson.saved_paths[1]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Agent Plugin CLI supports OAuth 2.1 PKCE S256 login (0600 credentials), automatic credential loading, whoami, and logout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-oauth-"));
  const credPath = path.join(tmpDir, "zao-creds", "credentials.json");
  let registeredClient = null;
  let issuedCode = null;
  let expectedChallenge = null;
  let expectedRedirectUri = null;
  let lastAuthHeader = null;

  const oauthServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");

    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${oauthPort}`,
          authorization_endpoint: `http://127.0.0.1:${oauthPort}/oauth/authorize`,
          token_endpoint: `http://127.0.0.1:${oauthPort}/api/oauth/token`,
          registration_endpoint: `http://127.0.0.1:${oauthPort}/api/oauth/register`,
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/register" && req.method === "POST") {
      const body = JSON.parse(raw);
      registeredClient = { client_id: "zx_client_test_cli", redirect_uris: body.redirect_uris };
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(registeredClient));
      return;
    }

    if (req.url?.startsWith("/oauth/authorize")) {
      const u = new URL(req.url, `http://127.0.0.1:${oauthPort}`);
      assert.equal(u.searchParams.get("response_type"), "code");
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      assert.equal(u.searchParams.get("client_id"), "zx_client_test_cli");
      expectedChallenge = u.searchParams.get("code_challenge");
      expectedRedirectUri = u.searchParams.get("redirect_uri");
      const state = u.searchParams.get("state");
      issuedCode = "zx_code_mock_123";
      const cb = new URL(expectedRedirectUri);
      cb.searchParams.set("code", issuedCode);
      cb.searchParams.set("state", state);
      res.writeHead(302, { Location: cb.toString() });
      res.end();
      return;
    }

    if (req.url === "/api/oauth/token" && req.method === "POST") {
      const params = new URLSearchParams(raw);
      assert.equal(params.get("grant_type"), "authorization_code");
      assert.equal(params.get("code"), issuedCode);
      assert.equal(params.get("client_id"), "zx_client_test_cli");
      assert.equal(params.get("redirect_uri"), expectedRedirectUri);
      const verifier = params.get("code_verifier") || "";
      const computed = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
      assert.equal(computed, expectedChallenge);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "zx_at_oauth_live_token",
          refresh_token: "zx_rt_oauth_refresh_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp image:generate video:generate audio:generate",
        }),
      );
      return;
    }

    if (req.url === "/v1/account" && req.method === "GET") {
      lastAuthHeader = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "account",
          credits: { unlimited: false, available: 888 },
          credential: { kind: "app", name: "Zao CLI" },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
  const { port: oauthPort } = oauthServer.address();
  const baseUrl = `http://127.0.0.1:${oauthPort}`;

  try {
    // Verify package.json bin entry points to zao.mjs
    const cliPkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    );
    assert.equal(cliPkg.bin.zao, "./scripts/zao.mjs");

    // 1. Run `zao login --no-browser` and follow the printed authorize URL to localhost callback
    const loginChild = spawn(
      process.execPath,
      [CLI_PATH, "login", "--base-url", baseUrl, "--no-browser", "--credentials", credPath, "--timeout-ms", "10000"],
      { env: { ...process.env, ZAO_API_KEY: "", ZAO_NO_BROWSER: "1" } },
    );

    let stdout = "";
    let stderr = "";
    let followedAuthUrl = false;
    loginChild.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    loginChild.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (!followedAuthUrl) {
        const match = stderr.match(/http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\S+/);
        if (match) {
          followedAuthUrl = true;
          fetch(match[0], { redirect: "follow" }).catch(() => {});
        }
      }
    });

    const exitCode = await new Promise((resolve) => loginChild.once("close", resolve));
    assert.equal(exitCode, 0, `login failed: ${stderr}`);
    const loginJson = JSON.parse(stdout);
    assert.equal(loginJson.logged_in, true);
    assert.equal(loginJson.client_id, "zx_client_test_cli");
    assert.equal(loginJson.credentials_path, credPath);
    assert.equal(loginJson.access_token, undefined); // Never leaks token to stdout

    // Check file permissions are 0600 on POSIX
    const stat = fs.statSync(credPath);
    assert.equal(stat.mode & 0o777, 0o600);

    // 2. `whoami` automatically reads saved credentials when ZAO_API_KEY is unset
    const { stdout: whoamiOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "whoami", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    const whoamiJson = JSON.parse(whoamiOut);
    assert.equal(whoamiJson.auth_source, "credentials");
    assert.equal(whoamiJson.account.credits.available, 888);
    assert.equal(lastAuthHeader, "Bearer zx_at_oauth_live_token");

    const { stdout: reused } = await execFileAsync(process.execPath, [
      CLI_PATH, "login", "--mcp", "--via", "grokbot", "--base-url", baseUrl,
      "--credentials", credPath, "--no-browser", "--timeout-ms", "2000",
    ], { env: { ...process.env, ZAO_API_KEY: "stale-env-key", ZAO_CLIENT: "" } });
    assert.equal(JSON.parse(reused).reused, true);
    assert.equal(JSON.parse(reused).mcp.status, "requires_host_action");
    assert.doesNotMatch(reused, /zx_at_|zx_rt_|stale-env-key/);
    assert.equal(lastAuthHeader, "Bearer zx_at_oauth_live_token");

    // Logging out a different origin must not remove the signed-in profile.
    const { stdout: otherOut } = await execFileAsync(process.execPath, [
      CLI_PATH, "logout", "--base-url", "https://unused.invalid", "--credentials", credPath,
    ]);
    assert.equal(JSON.parse(otherOut).removed, false);
    assert.ok(fs.existsSync(credPath));

    // 3. `logout` deletes saved credentials
    const { stdout: logoutOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "logout", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    assert.equal(JSON.parse(logoutOut).logged_out, true);
    assert.equal(fs.existsSync(credPath), false);

    // 4. Mismatched OAuth state on localhost callback MUST abort login without writing credentials
    const badLogin = spawn(
      process.execPath,
      [CLI_PATH, "login", "--base-url", baseUrl, "--no-browser", "--credentials", credPath, "--timeout-ms", "10000"],
      { env: { ...process.env, ZAO_API_KEY: "", ZAO_NO_BROWSER: "1" } },
    );
    let badStderr = "";
    let tamperedSent = false;
    badLogin.stderr.on("data", (chunk) => {
      badStderr += chunk.toString("utf8");
      if (!tamperedSent) {
        const match = badStderr.match(/http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\S+/);
        if (match) {
          tamperedSent = true;
          const u = new URL(match[0]);
          const cb = new URL(u.searchParams.get("redirect_uri"));
          cb.searchParams.set("code", "stolen_code");
          cb.searchParams.set("state", "tampered_state_value");
          fetch(cb.toString()).catch(() => {});
        }
      }
    });
    const badExit = await new Promise((resolve) => badLogin.once("close", resolve));
    assert.notEqual(badExit, 0);
    assert.match(badStderr, /state mismatch/i);
    assert.equal(fs.existsSync(credPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => oauthServer.close(resolve));
  }
});

test("Agent Plugin CLI executes normally when invoked through npm/npx bin symlinks (BASE-3)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-symlink-"));
  const directLink = path.join(tmpDir, "zao-bin");
  const chainedLink = path.join(tmpDir, "zao-bin-chained");
  fs.symlinkSync(CLI_PATH, directLink);
  fs.symlinkSync(directLink, chainedLink);

  const server = http.createServer((req, res) => {
    if (req.url === "/v1/account") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "account",
          credits: { unlimited: false, available: 321, next_expiry: null },
          credential: {
            id: "k1",
            name: "CLI",
            kind: "app",
            scopes: ["image", "video", "audio"],
            monthly_cap: null,
            period_used: 0,
            period_remaining: null,
          },
          limits: { max_concurrent_tasks: 3, running_tasks: 0 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Valid command via direct and chained symlinks executes runCli()
    for (const binPath of [directLink, chainedLink]) {
      const { stdout } = await execFileAsync(process.execPath, [
        binPath,
        "account",
        "--base-url",
        baseUrl,
        "--api-key",
        "sk-test",
      ]);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.credits.available, 321);
    }

    // 2. Unknown command via symlink exits non-zero with error message (not silent exit 0)
    await assert.rejects(
      execFileAsync(process.execPath, [
        directLink,
        "unknown-command",
        "--base-url",
        baseUrl,
        "--api-key",
        "sk-test",
      ]),
      (err) => {
        assert.notEqual(err.code, 0);
        assert.match(String(err.stderr), /未知命令/);
        return true;
      },
    );

    // 3. Importing zao.mjs as a module must NOT auto-execute runCli()
    const { stdout: importStdout, stderr: importStderr } = await execFileAsync(process.execPath, [
      "-e",
      `import(${JSON.stringify(pathToFileURL(CLI_PATH).href)}).then((m) => { if (typeof m.runCli !== "function") process.exit(2); })`,
    ]);
    assert.equal(importStdout, "");
    assert.equal(importStderr, "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Agent Plugin CLI adapts quote parameters per modality (SFX/TTS/Music/Image/Video) and keeps overlay --cta with --subtitle/--bullet (BASE-7)", async () => {
  const quoteBodies = [];
  const genBodies = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;

    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MOCK_MODELS }));
      return;
    }

    if (req.url === "/v1/generations/quote" && req.method === "POST") {
      quoteBodies.push(body);
      if (body.model === "zao-sfx-v1") {
        assert.equal(body.input.duration, undefined, "SFX quote must send duration_seconds, not duration");
        assert.equal(body.input.duration_seconds, 3.5);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { model: body.model, kind: "audio", credits: 28, valid: true } }));
        return;
      }
      if (body.model === "wan3.0-video") {
        assert.equal(body.input.reference_video_seconds, undefined, "Strict /v1/generations/quote rejects unknown reference_video_seconds");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              model: body.model,
              kind: "video",
              credits: 50,
              valid: true,
              breakdown: {
                per_second_units: 10,
                output_seconds: 5,
                reference_video_billed_seconds: 0,
                total_billed_seconds: 5,
              },
              notes: ["包含参考视频但未传 reference_video_seconds：实际提交时会将参考视频总时长向上取整按同每秒单价叠加计费。"],
              account: {
                unlimited: false,
                available_credits: 80,
                monthly_cap: null,
                monthly_remaining: null,
                affordable: true,
                missing_scopes: [],
              },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { model: body.model, kind: "image", credits: 30, valid: true } }));
      return;
    }

    if (req.url === "/v1/generations" && req.method === "POST") {
      genBodies.push(body);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { id: "ov_base7", object: "generation", model: body.model, kind: "tool", status: "queued" } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const run = (args) =>
    execFileAsync(process.execPath, [CLI_PATH, ...args, "--base-url", baseUrl, "--api-key", "sk-test"]);

  try {
    // 1. SFX quote maps --duration -> duration_seconds and forwards prompt_influence/loop/variant
    const { stdout: sfxOut } = await run([
      "quote",
      "--model",
      "zao-sfx-v1",
      "--prompt",
      "camera shutter",
      "--duration",
      "3.5",
      "--prompt-influence",
      "0.6",
      "--loop",
      "--variant",
      "v3",
    ]);
    assert.equal(JSON.parse(sfxOut).data.credits, 28);
    assert.deepEqual(quoteBodies[0], {
      model: "zao-sfx-v1",
      input: {
        prompt: "camera shutter",
        duration_seconds: 3.5,
        prompt_influence: 0.6,
        variant: "v3",
        loop: true,
      },
    });

    // 2. TTS quote forwards --text, --voice, --speed, --transcript
    await run([
      "quote",
      "--model",
      "zao-tts-v1",
      "--text",
      "Hello Zao",
      "--voice",
      "v_zh_studio",
      "--speed",
      "1.1",
      "--transcript",
    ]);
    assert.deepEqual(quoteBodies[1], {
      model: "zao-tts-v1",
      input: {
        text: "Hello Zao",
        voice: "v_zh_studio",
        speed: 1.1,
        with_transcript: true,
      },
    });

    // 3. Music quote forwards --mode, --lyrics, --tags, --title, --instrumental
    await run([
      "quote",
      "--model",
      "zao-music-v1",
      "--mode",
      "custom",
      "--lyrics",
      "[Verse] Dawn light",
      "--tags",
      "acoustic,warm",
      "--title",
      "Morning",
      "--instrumental",
    ]);
    assert.deepEqual(quoteBodies[2], {
      model: "zao-music-v1",
      input: {
        mode: "custom",
        lyrics: "[Verse] Dawn light",
        tags: "acoustic,warm",
        title: "Morning",
        instrumental: true,
      },
    });

    // 4. Image quote forwards --ref-count as valid placeholder images[]
    await run(["quote", "--model", "gpt-image-2.6", "--resolution", "2K", "--ref-count", "3"]);
    assert.equal(quoteBodies[3].input.images.length, 3);
    assert.equal(quoteBodies[3].input.resolution, "2K");
    assert.ok(quoteBodies[3].input.prompt.length > 0);

    // 5. Video quote forwards --ref-count + --ref-video-sec and reconciles billed reference seconds
    const { stdout: vidOut } = await run([
      "quote",
      "--model",
      "wan3.0-video",
      "--resolution",
      "720p",
      "--duration",
      "5",
      "--ref-count",
      "2",
      "--ref-video-sec",
      "3.2",
    ]);
    assert.equal(quoteBodies[4].input.reference_image_urls.length, 2);
    assert.equal(quoteBodies[4].input.reference_video_urls.length, 1);
    const vidParsed = JSON.parse(vidOut);
    // 5s output + ceil(3.2s)=4s ref video = 9s * 10 = 90 credits (exceeds 80 available -> affordable=false)
    assert.equal(vidParsed.data.credits, 90);
    assert.equal(vidParsed.data.breakdown.reference_video_billed_seconds, 4);
    assert.equal(vidParsed.data.breakdown.total_billed_seconds, 9);
    assert.equal(vidParsed.data.account.affordable, false);
    assert.equal(vidParsed.data.notes, undefined);

    // 6. Overlay preserves --cta alongside --subtitle and --bullet
    await run([
      "overlay", "--yes",
      "--image",
      "https://assets.example.com/hero.png",
      "--title",
      "Ceramic Vase",
      "--subtitle",
      "Handcrafted stoneware",
      "--bullet",
      "Free shipping",
      "--cta",
      "Shop Now",
      "--no-wait",
    ]);
    assert.deepEqual(genBodies[0].input.variants[0].bullets, ["Free shipping", "Shop Now"]);
    assert.equal(genBodies[0].input.variants[0].subheadline, "Handcrafted stoneware");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test("Zao CLI: --help, --version, balance, status, and single-flight refresh lock prevent token replay under concurrency", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-v06-lock-"));
  const credPath = path.join(tmpDir, "zao", "credentials.json");
  let refreshCalls = 0;
  let usedOldRefresh = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");

    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${port}`,
          authorization_endpoint: `http://127.0.0.1:${port}/oauth/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/api/oauth/token`,
          registration_endpoint: `http://127.0.0.1:${port}/api/oauth/register`,
          revocation_endpoint: `http://127.0.0.1:${port}/api/oauth/revoke`,
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/token" && req.method === "POST") {
      const params = new URLSearchParams(raw);
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      if (params.get("refresh_token") === "zx_rt_initial") {
        if (usedOldRefresh) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token has already been used" }));
          return;
        }
        usedOldRefresh = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "zx_at_rotated_fresh",
            refresh_token: "zx_rt_rotated_2",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp image:generate video:generate audio:generate",
          }),
        );
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }

    if (req.url === "/v1/account" && req.method === "GET") {
      if (req.headers.authorization !== "Bearer zx_at_rotated_fresh") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "expired" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "account",
          user: { id: "u_lock", email: "lock@example.com" },
          credits: { unlimited: false, available: 0, next_expiry: null },
          credential: {
            id: "k_lock",
            name: "Zao CLI",
            kind: "app",
            scopes: ["image", "video", "audio"],
            monthly_cap: 500,
            period_used: 100,
            period_remaining: 400,
          },
          limits: { max_concurrent_tasks: 3, running_tasks: 0 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. --help, empty argv, and --version
    const { stdout: helpOut } = await execFileAsync(process.execPath, [CLI_PATH, "--help"]);
    assert.match(helpOut, /call <tool>/);
    const { stdout: emptyOut } = await execFileAsync(process.execPath, [CLI_PATH]);
    assert.match(emptyOut, /Usage:/);
    const { stdout: verOut } = await execFileAsync(process.execPath, [CLI_PATH, "--version"]);
    assert.equal(verOut.trim(), "0.7.0");
    assert.match(helpOut, /login --mcp --via grokbot/);

    // 2. Seed expired credentials and fire 5 concurrent `whoami` calls
    fs.mkdirSync(path.dirname(credPath), { recursive: true });
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        version: 1,
        base_url: baseUrl,
        client_id: "zx_client_lock",
        access_token: "zx_at_expired",
        refresh_token: "zx_rt_initial",
        token_type: "Bearer",
        expires_at: Date.now() - 10_000,
      }),
      { mode: 0o600 },
    );

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        execFileAsync(
          process.execPath,
          [CLI_PATH, "whoami", "--base-url", baseUrl, "--credentials", credPath],
          { env: { ...process.env, ZAO_API_KEY: "" } },
        ),
      ),
    );
    assert.equal(refreshCalls, 1, "Single-flight refresh lock must hit /api/oauth/token exactly once");
    for (const r of results) {
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.user.email, "lock@example.com");
      assert.equal(parsed.account.credits.available, 0);
    }

    // 3. balance prints top-up URL when available is 0, and --json outputs structured payload
    const { stdout: balHuman } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "balance", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    assert.match(balHuman, /lock@example\.com/);
    assert.match(balHuman, new RegExp(`${baseUrl}/pricing`));

    const { stdout: balJson } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "balance", "--json", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    assert.equal(JSON.parse(balJson).topup_url, `${baseUrl}/pricing`);

    // 4. status works offline with local credentials file
    const { stdout: statusJson } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "status", "--json", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    const st = JSON.parse(statusJson);
    assert.equal(st.signed_in, true);
    assert.equal(st.has_refresh_token, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Zao CLI: detached login worker survives timeout and rejoins; rejects tampered iss; supports --manual + revoke", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-v06-login-"));
  const credPath = path.join(tmpDir, "zao", "credentials.json");
  let registerCount = 0;
  let lastClientName = "";
  const revokedTokens = [];
  const issuedCodes = new Map();

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");

    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${port}`,
          authorization_endpoint: `http://127.0.0.1:${port}/oauth/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/api/oauth/token`,
          registration_endpoint: `http://127.0.0.1:${port}/api/oauth/register`,
          revocation_endpoint: `http://127.0.0.1:${port}/api/oauth/revoke`,
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/register" && req.method === "POST") {
      registerCount += 1;
      const body = JSON.parse(raw);
      lastClientName = body.client_name;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: `zx_client_${registerCount}`, redirect_uris: body.redirect_uris }));
      return;
    }

    if (req.url?.startsWith("/oauth/authorize")) {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      const code = `zx_code_${crypto.randomBytes(4).toString("hex")}`;
      issuedCodes.set(code, {
        clientId: u.searchParams.get("client_id"),
        redirectUri: u.searchParams.get("redirect_uri"),
        challenge: u.searchParams.get("code_challenge"),
      });
      const cb = new URL(u.searchParams.get("redirect_uri"));
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", u.searchParams.get("state") || "");
      cb.searchParams.set("iss", u.searchParams.get("tamper_iss") ? "https://evil.example" : `http://127.0.0.1:${port}`);
      res.writeHead(302, { Location: cb.toString() });
      res.end();
      return;
    }

    if (req.url === "/api/oauth/token" && req.method === "POST") {
      const params = new URLSearchParams(raw);
      const record = issuedCodes.get(params.get("code"));
      assert.ok(record, "expected known auth code");
      assert.equal(params.get("client_id"), record.clientId);
      assert.equal(params.get("redirect_uri"), record.redirectUri);
      const computed = crypto.createHash("sha256").update(params.get("code_verifier") || "", "ascii").digest("base64url");
      assert.equal(computed, record.challenge);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: `zx_at_${params.get("code")}`,
          refresh_token: `zx_rt_${params.get("code")}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp image:generate video:generate audio:generate",
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/revoke" && req.method === "POST") {
      const params = new URLSearchParams(raw);
      revokedTokens.push(params.get("token"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ revoked: true }));
      return;
    }

    if (req.url === "/v1/account") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "account",
          user: { id: "u_manual", email: "manual@example.com" },
          credits: { unlimited: false, available: 420, next_expiry: null },
          credential: { id: "k1", name: lastClientName, kind: "app", scopes: ["image"], monthly_cap: null, period_used: 0, period_remaining: null },
          limits: { max_concurrent_tasks: 2, running_tasks: 0 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. First `zao login` times out quickly, leaving background worker alive
    const timedOut = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI_PATH, "login", "--base-url", baseUrl, "--no-browser", "--no-skill", "--credentials", credPath, "--timeout-ms", "450"],
        { env: { ...process.env, ZAO_API_KEY: "", ZAO_NO_BROWSER: "1", CLAUDECODE: "1" } },
      );
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.once("close", (code) => resolve({ code, stderr }));
    });
    assert.notEqual(timedOut.code, 0);
    assert.equal(lastClientName, "Zao for Claude Code");
    const urlMatch = timedOut.stderr.match(/http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\S+/);
    assert.ok(urlMatch, `expected authorize URL in stderr: ${timedOut.stderr}`);

    // User finishes approving in browser AFTER foreground timed out
    await fetch(urlMatch[0], { redirect: "follow" });

    // Second `zao login` adopts completed result without registering a second client
    const { stdout: rejoinOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "login", "--base-url", baseUrl, "--no-browser", "--no-skill", "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "", ZAO_NO_BROWSER: "1" } },
    );
    const rejoinJson = JSON.parse(rejoinOut);
    assert.equal(rejoinJson.logged_in, true);
    assert.equal(rejoinJson.rejoined, true);
    assert.equal(rejoinJson.user.email, "manual@example.com");
    assert.equal(registerCount, 1);

    // 2. Tampered `iss` on callback must be rejected
    const badIss = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI_PATH, "login", "--force", "--base-url", baseUrl, "--no-browser", "--no-skill", "--credentials", credPath, "--timeout-ms", "5000"],
        { env: { ...process.env, ZAO_API_KEY: "", ZAO_NO_BROWSER: "1" } },
      );
      let stderr = "";
      let triggered = false;
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
        if (!triggered) {
          const m = stderr.match(/http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\S+/);
          if (m) {
            triggered = true;
            fetch(`${m[0]}&tamper_iss=1`, { redirect: "follow" }).catch(() => {});
          }
        }
      });
      child.once("close", (code) => resolve({ code, stderr }));
    });
    assert.notEqual(badIss.code, 0);
    assert.match(badIss.stderr, /issuer mismatch/i);

    // 3. Remote --manual / --complete (via stdin) / logout server revoke
    const { stdout: manualOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "login", "--manual", "--mcp", "--via", "grokbot", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    const manual = JSON.parse(manualOut);
    assert.equal(manual.status, "pending");
    assert.equal(manual.mode, "manual");
    assert.equal(lastClientName, "Zao for Grok Bot");
    assert.match(manual.complete_command, /--mcp --via grokbot$/);
    const manualAuthUrl = new URL(manual.url);
    assert.equal(manualAuthUrl.searchParams.get("redirect_uri"), `${baseUrl}/oauth/cli-callback`);

    // Simulate user approving in remote browser (capture redirect query params)
    const approveRes = await fetch(manual.url, { redirect: "manual" });
    const loc = new URL(approveRes.headers.get("location"));
    const code = loc.searchParams.get("code");
    const state = loc.searchParams.get("state");
    assert.ok(code && state);

    // Tampered state in zao_auth_ payload must fail
    const badHandoff = `zao_auth_${Buffer.from(JSON.stringify({ code, state: "wrong_state" }), "utf8").toString("base64url")}`;
    const badComplete = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI_PATH, "login", "--complete", "--request", manual.request_id, "--base-url", baseUrl, "--no-skill", "--credentials", credPath],
        { env: { ...process.env, ZAO_API_KEY: "" } },
      );
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.stdin.end(`${badHandoff}\n`);
      child.once("close", (exitCode) => resolve({ exitCode, stderr }));
    });
    assert.notEqual(badComplete.exitCode, 0);
    assert.match(badComplete.stderr, /state mismatch/i);

    // Valid handoff completes login
    const goodHandoff = `zao_auth_${Buffer.from(JSON.stringify({ code, state }), "utf8").toString("base64url")}`;
    const goodComplete = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI_PATH, "login", "--complete", "--request", manual.request_id, "--base-url", baseUrl, "--mcp", "--via", "grokbot", "--credentials", credPath],
        { env: { ...process.env, ZAO_API_KEY: "" } },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.stdin.end(`${goodHandoff}\n`);
      child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
    });
    assert.equal(goodComplete.exitCode, 0, goodComplete.stderr);
    const completedJson = JSON.parse(goodComplete.stdout);
    assert.equal(completedJson.logged_in, true);
    assert.equal(completedJson.mode, "manual");
    assert.equal(completedJson.user.email, "manual@example.com");
    assert.equal(completedJson.mcp.host, "grokbot");
    assert.equal(completedJson.mcp.status, "requires_host_action");
    assert.equal(completedJson.skill, undefined);
    assert.equal(fs.existsSync(path.join(path.dirname(credPath), "mcp.json")), false);
    assert.doesNotMatch(JSON.stringify(completedJson.mcp), /zx_at_|zx_rt_/);

    // One file may hold multiple servers. Only revoke and remove this server.
    const saved = JSON.parse(fs.readFileSync(credPath, "utf8"));
    saved.profiles["https://other.invalid"] = { access_token: "other-login", client_id: "other-client" };
    fs.writeFileSync(credPath, JSON.stringify(saved));
    const { stdout: logoutOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "logout", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...process.env, ZAO_API_KEY: "" } },
    );
    const logoutJson = JSON.parse(logoutOut);
    assert.equal(logoutJson.logged_out, true);
    assert.equal(logoutJson.server_revoked, true);
    assert.ok(revokedTokens.some((t) => String(t).startsWith("zx_rt_")));
    assert.ok(!revokedTokens.includes("other-login"));
    const remaining = JSON.parse(fs.readFileSync(credPath, "utf8"));
    assert.equal(remaining.base_url, "https://other.invalid");
    assert.equal(remaining.access_token, "other-login");
    assert.deepEqual(Object.keys(remaining.profiles), ["https://other.invalid"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Zao CLI: tools, call (--yes exit code 5 guardrail, auto-download + .gitignore, 401 refresh retry), Skill/MCP auto-install & user protection, mcp-headers, and mcp-serve", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-cli-v06-mcp-"));
  const workDir = path.join(tmpDir, "workspace");
  const fakeHome = path.join(tmpDir, "home");
  const credPath = path.join(tmpDir, "cfg", "credentials.json");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  let createTasksCalls = 0;
  let mcpAuthAttempts = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");

    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${port}`,
          authorization_endpoint: `http://127.0.0.1:${port}/oauth/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/api/oauth/token`,
          registration_endpoint: `http://127.0.0.1:${port}/api/oauth/register`,
          revocation_endpoint: `http://127.0.0.1:${port}/api/oauth/revoke`,
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/token" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "zx_at_refreshed_mcp",
          refresh_token: "zx_rt_refreshed_mcp",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );
      return;
    }

    if (req.url === "/api/oauth/revoke" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ revoked: true }));
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      const msg = JSON.parse(raw);
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              serverInfo: { name: "zao-mcp", version: "1.0.0" },
              instructions: "Always estimate_cost before create_tasks.",
            },
          }),
        );
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                { name: "get_account", description: "Check account credits", inputSchema: { type: "object", properties: {} } },
                { name: "create_tasks", description: "Batch generate media", inputSchema: { type: "object", properties: { tasks: { type: "array" } } } },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === "tools/call") {
        mcpAuthAttempts += 1;
        if (req.headers.authorization === "Bearer zx_at_stale_mcp") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "expired" } }));
          return;
        }
        if (msg.params.name === "get_account") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ credits: { available: 999 } }) }],
                structuredContent: { credits: { available: 999 }, user: { email: "mock@example.com" } },
              },
            }),
          );
          return;
        }
        if (["sandbox_exec", "analyze_media"].includes(msg.params.name)) {
          assert.equal(msg.params.arguments.confirmed, undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "free" }] } }));
          return;
        }
        if (msg.params.name === "create_tasks") {
          assert.equal(msg.params.arguments.confirmed, true);
          createTasksCalls += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: "Generated 1 image." }],
                structuredContent: {
                  view: "media_studio",
                  tasks: [
                    {
                      task_id: "t1",
                      status: "succeeded",
                      image_url: `http://127.0.0.1:${port}/media/poster.png`,
                    },
                  ],
                },
              },
            }),
          );
          return;
        }
      }
    }

    if (req.url === "/media/poster.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from("FAKE_PNG_BYTES_1234"));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Seed credentials with stale access token (not expired by local clock, triggers server 401 retry)
    fs.mkdirSync(path.dirname(credPath), { recursive: true });
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        version: 1,
        base_url: baseUrl,
        client_id: "zx_client_mcp",
        access_token: "zx_at_stale_mcp",
        refresh_token: "zx_rt_initial_mcp",
        token_type: "Bearer",
        expires_at: Date.now() + 30 * 60_000,
      }),
      { mode: 0o600 },
    );

    const env = { ...process.env, ZAO_API_KEY: "", ZAO_HOME_DIR: fakeHome };

    // 1. `zao tools` lists server instructions & tools; `zao tools create_tasks` shows schema
    const { stdout: toolsOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "tools", "--base-url", baseUrl, "--credentials", credPath],
      { env },
    );
    assert.match(toolsOut, /Always estimate_cost before create_tasks/);
    assert.match(toolsOut, /create_tasks/);

    const { stdout: oneToolOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "tools", "create_tasks", "--base-url", baseUrl, "--credentials", credPath],
      { env },
    );
    assert.match(oneToolOut, /\[requires --yes\]/);

    // 2. `zao call create_tasks` without --yes exits with code 5 and makes 0 server calls
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [CLI_PATH, "call", "create_tasks", '{"tasks":[]}', "--base-url", baseUrl, "--credentials", credPath],
        { env, cwd: workDir },
      ),
      (err) => {
        assert.equal(err.code, 5);
        assert.match(String(err.stderr), /--yes/);
        return true;
      },
    );
    assert.equal(createTasksCalls, 0);

    // 3. `zao call get_account` hits 401 -> single-flight refresh -> succeeds on retry
    const { stdout: acctCallOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "call", "get_account", "{}", "--base-url", baseUrl, "--credentials", credPath],
      { env, cwd: workDir },
    );
    assert.match(acctCallOut, /999/);
    assert.equal(mcpAuthAttempts, 2);

    const { stdout: checkOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "check", "--via", "grokbot", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, ZAO_API_KEY: "stale-env-key" } },
    );
    const check = JSON.parse(checkOut);
    assert.equal(check.auth_source, "credentials");
    assert.equal(check.credits.available, 999);
    assert.equal(check.registration.status, "verify_in_bot");
    assert.ok(check.tools.includes("create_tasks"));
    assert.doesNotMatch(checkOut, /zx_at_|zx_rt_|stale-env-key/);
    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, "call", "analyze_media", '{"profile":"qa","confirmed":true}', "--base-url", baseUrl, "--credentials", credPath], { env }),
      (err) => err.code === 5,
    );

    for (const [name, args] of [
      ["analyze_media", { image_url: "https://example.com/test.png" }],
      ["sandbox_exec", { close_session: true, session_id: "test" }],
    ]) {
      const { stdout } = await execFileAsync(process.execPath,
        [CLI_PATH, "call", name, JSON.stringify(args), "--base-url", baseUrl, "--credentials", credPath], { env });
      assert.match(stdout, /free/);
    }

    // 4. `zao call create_tasks --yes` executes and auto-downloads output into ./zao-outputs/ with .gitignore
    const { stdout: createOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "call", "create_tasks", '{"tasks":[]}', "--yes", "--base-url", baseUrl, "--credentials", credPath],
      { env, cwd: workDir },
    );
    assert.equal(createTasksCalls, 1);
    assert.match(createOut, /Saved: .*zao-outputs[\\/]poster\.png/);
    assert.equal(fs.readFileSync(path.join(workDir, "zao-outputs", ".gitignore"), "utf8"), "*\n");
    assert.equal(fs.readFileSync(path.join(workDir, "zao-outputs", "poster.png"), "utf8"), "FAKE_PNG_BYTES_1234");

    // 5. `zao mcp-headers` outputs exact single-line JSON with refreshed Bearer token
    const { stdout: headersOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "mcp-headers", "--base-url", baseUrl, "--credentials", credPath],
      { env },
    );
    const headersObj = JSON.parse(headersOut.trim());
    assert.equal(headersObj.Authorization, "Bearer zx_at_refreshed_mcp");
    assert.equal(headersObj["X-Client"], "Zao MCP (CLI)");

    // 6. Grok Bot starts the exact connector returned by the CLI.
    const { stdout: grokOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "mcp", "install", "--via", "grokbot", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, CURSOR_AGENT: "1" } },
    );
    const grok = JSON.parse(grokOut);
    assert.equal(grok.status, "requires_host_action");
    assert.equal(grok.host, "grokbot");
    assert.equal(grok.transport, "stdio");
    assert.equal(grok.command, process.execPath);
    assert.deepEqual(grok.args.slice(1), ["mcp-serve", "--base-url", baseUrl, "--credentials", credPath, "--via", "grokbot"]);
    assert.equal(fs.existsSync(path.join(fakeHome, ".cursor")), false);
    const bridgeOut = await new Promise((resolve, reject) => {
      const child = spawn(grok.command, grok.args, { env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.once("close", (code) => {
        if (code !== 0) reject(new Error(`mcp-serve exited ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      child.stdin.end();
    });
    const bridgeMsgs = bridgeOut.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(bridgeMsgs.length, 2);
    assert.equal(bridgeMsgs[0].result.serverInfo.name, "zao-mcp");
    assert.equal(bridgeMsgs[1].result.tools.length, 2);

    // 7. Managed Skill & MCP install + user-owned protection
    // Pre-create user-owned Cursor MCP entry (using exact server name) and user-owned Codex SKILL.md
    const serverName = JSON.parse(
      (
        await execFileAsync(
          process.execPath,
          [CLI_PATH, "mcp", "install", "--via", "antigravity", "--base-url", baseUrl, "--credentials", credPath],
          { env },
        )
      ).stdout,
    ).name;

    const agyMcpPath = path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json");
    const agySkillPath = path.join(fakeHome, ".gemini", "antigravity", "skills", "zao", "SKILL.md");
    assert.ok(fs.existsSync(agyMcpPath));
    assert.ok(fs.existsSync(agySkillPath));
    const agyMcpJson = JSON.parse(fs.readFileSync(agyMcpPath, "utf8"));
    assert.equal(agyMcpJson.mcpServers[serverName].args[1], "mcp-serve");

    // Create user-owned Cursor mcp.json entry with same serverName -> must be skipped!
    const cursorMcpPath = path.join(fakeHome, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorMcpPath), { recursive: true });
    const userCursorEntry = { type: "http", url: "https://custom.example/mcp" };
    fs.writeFileSync(cursorMcpPath, JSON.stringify({ mcpServers: { [serverName]: userCursorEntry } }, null, 2));

    const { stdout: cursorInstallOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "mcp", "install", "--via", "cursor", "--base-url", baseUrl, "--credentials", credPath],
      { env },
    );
    assert.equal(JSON.parse(cursorInstallOut).status, "skipped_user_owned");
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorMcpPath, "utf8")).mcpServers[serverName], userCursorEntry);

    // Create user-owned Codex SKILL.md (without managed marker) + fake codex binary -> MCP installed, user SKILL preserved!
    const codexSkillPath = path.join(fakeHome, ".agents", "skills", "zao", "SKILL.md");
    fs.mkdirSync(path.dirname(codexSkillPath), { recursive: true });
    fs.writeFileSync(codexSkillPath, "# My Custom User Skill\n");

    const fakeCodexBin = path.join(tmpDir, "fake-codex.mjs");
    const codexLogPath = path.join(tmpDir, "codex-calls.log");
    fs.writeFileSync(
      fakeCodexBin,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "mcp" && args[1] === "get") {
  const added = fs.readFileSync(${JSON.stringify(codexLogPath)}, "utf8").trim().split("\\n")
    .map(line => JSON.parse(line)).find(call => call[1] === "add");
  if (!added) process.exit(1);
  const command = process.env.USER_CHANGED ? "user-command" : added[4];
  console.log(JSON.stringify({ name: args[2], transport: {command, args: added.slice(5)} }));
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const { stdout: codexInstallOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "mcp", "install", "--via", "codex", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, ZAO_CODEX_BIN: fakeCodexBin } },
    );
    assert.equal(JSON.parse(codexInstallOut).status, "installed");
    assert.equal(fs.readFileSync(codexSkillPath, "utf8"), "# My Custom User Skill\n");
    const codexCalls = fs.readFileSync(codexLogPath, "utf8");
    assert.match(codexCalls, /mcp-serve/);

    const checkCodex = (changed) => execFileAsync(process.execPath,
      [CLI_PATH, "check", "--via", "codex", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, ZAO_CODEX_BIN: fakeCodexBin, USER_CHANGED: changed } });
    assert.equal(JSON.parse((await checkCodex("")).stdout).registration.status, "registered");
    await assert.rejects(checkCodex("1"), (err) => JSON.parse(err.stdout).registration.status === "unverified");

    // Fake claude binary -> verifies headersHelper registration
    const fakeClaudeBin = path.join(tmpDir, "fake-claude.mjs");
    const claudeLogPath = path.join(tmpDir, "claude-calls.log");
    fs.writeFileSync(
      fakeClaudeBin,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(claudeLogPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "mcp" && args[1] === "get") {
  const calls = fs.readFileSync(${JSON.stringify(claudeLogPath)}, "utf8").trim().split("\\n");
  if (calls.length === 1) process.exit(1); // Not registered yet on first check
  console.log("URL: ${baseUrl}/mcp");
  console.log("Status: Connected");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const { stdout: claudeInstallOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "mcp", "install", "--via", "claude-code", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, ZAO_CLAUDE_BIN: fakeClaudeBin } },
    );
    assert.equal(JSON.parse(claudeInstallOut).status, "installed");
    const claudeCalls = fs.readFileSync(claudeLogPath, "utf8");
    assert.match(claudeCalls, /add-json/);
    assert.match(claudeCalls, /headersHelper/);
    assert.match(claudeCalls, /mcp-headers/);

    // 8. Logout removes managed Antigravity MCP & managed skills while leaving user-owned files intact
    await execFileAsync(
      process.execPath,
      [CLI_PATH, "logout", "--base-url", baseUrl, "--credentials", credPath],
      { env: { ...env, ZAO_CLAUDE_BIN: fakeClaudeBin, ZAO_CODEX_BIN: fakeCodexBin, USER_CHANGED: "1" } },
    );
    assert.doesNotMatch(fs.readFileSync(codexLogPath, "utf8"), /"remove"/);
    assert.equal(JSON.parse(fs.readFileSync(agyMcpPath, "utf8")).mcpServers[serverName], undefined);
    assert.equal(fs.existsSync(agySkillPath), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorMcpPath, "utf8")).mcpServers[serverName], userCursorEntry);
    assert.equal(fs.readFileSync(codexSkillPath, "utf8"), "# My Custom User Skill\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});
