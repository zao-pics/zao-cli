#!/usr/bin/env node
// 造像 (Zao) 多模态 Agent Skill CLI v1.0.0（零外部依赖，需要 Node.js >= 18）
// 支持命令：models / account / quote (estimate) / upload / generate / edit / video / task
//          voices / speech / sfx / music / concat / overlay / smart-crop / login / logout / whoami

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleLoginCommand,
  handleLogoutCommand,
  handleWhoamiCommand,
  loadSavedCredentials,
  refreshCredentialsIfNeeded,
} from "./auth.mjs";
import {
  handleConcatCommand,
  handleMusicCommand,
  handleOverlayCommand,
  handleSfxCommand,
  handleSmartCropCommand,
  handleSpeechCommand,
  handleVoicesCommand,
  pollGeneration,
  submitGeneration,
} from "./commands.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, "config.json");

const EXT_TO_MEDIA = {
  ".png": { kind: "image", contentType: "image/png" },
  ".jpg": { kind: "image", contentType: "image/jpeg" },
  ".jpeg": { kind: "image", contentType: "image/jpeg" },
  ".webp": { kind: "image", contentType: "image/webp" },
  ".mp4": { kind: "video", contentType: "video/mp4" },
  ".mov": { kind: "video", contentType: "video/quicktime" },
  ".mp3": { kind: "audio", contentType: "audio/mpeg" },
  ".wav": { kind: "audio", contentType: "audio/wav" },
};

const BOOL_LITERALS = new Set(["true", "false", "1", "0", "yes", "no"]);

function loadBundledConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
  } catch {
    // Ignore malformed config.
  }
  return {};
}

function consumeOptionalBool(rest, idx) {
  const next = rest[idx + 1];
  if (next !== undefined && BOOL_LITERALS.has(String(next).trim().toLowerCase())) {
    return { value: next, advance: 1 };
  }
  return { value: "true", advance: 0 };
}

export function parseArgs(argv) {
  const [command = "models", ...rest] = argv;
  const opts = {
    command,
    positional: [],
    images: [],
    refs: [],
    products: [],
    refImages: [],
    refVideos: [],
    refAudios: [],
    clips: [],
    bullets: [],
    aspects: [],
    wait: true,
    pollIntervalMs: 2500,
    timeoutMs: 900_000,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const next = rest[i + 1];
    if (arg === "--prompt" && next !== undefined) {
      opts.prompt = next;
      i++;
    } else if (arg === "--text" && next !== undefined) {
      opts.text = next;
      i++;
    } else if (arg === "--model" && next !== undefined) {
      opts.model = next;
      i++;
    } else if (arg === "--kind" && next !== undefined) {
      opts.kind = next;
      i++;
    } else if (arg === "--size" && next !== undefined) {
      opts.size = next;
      i++;
    } else if (arg === "--aspect" && next !== undefined) {
      opts.aspect = next;
      opts.aspects.push(next);
      i++;
    } else if ((arg === "--tier" || arg === "--resolution") && next !== undefined) {
      opts.resolution = next;
      i++;
    } else if (arg === "--quality" && next !== undefined) {
      opts.quality = next;
      i++;
    } else if (arg === "--background" && next !== undefined) {
      opts.background = next;
      i++;
    } else if (arg === "--format" && next !== undefined) {
      opts.format = next;
      i++;
    } else if (arg === "--duration" && next !== undefined) {
      opts.duration = next;
      i++;
    } else if (arg === "--audio" && next !== undefined) {
      opts.audio = next;
      i++;
    } else if (arg === "--seed" && next !== undefined) {
      opts.seed = next;
      i++;
    } else if ((arg === "--image" || arg === "--ref") && next !== undefined) {
      opts.images.push(next);
      i++;
    } else if (arg === "--first-frame" && next !== undefined) {
      opts.firstFrame = next;
      i++;
    } else if (arg === "--last-frame" && next !== undefined) {
      opts.lastFrame = next;
      i++;
    } else if (arg === "--ref-image" && next !== undefined) {
      opts.refImages.push(next);
      i++;
    } else if (arg === "--ref-video" && next !== undefined) {
      opts.refVideos.push(next);
      i++;
    } else if (arg === "--ref-audio" && next !== undefined) {
      opts.refAudios.push(next);
      i++;
    } else if (arg === "--ref-count" && next !== undefined) {
      opts.refCount = next;
      i++;
    } else if (arg === "--ref-video-sec" && next !== undefined) {
      opts.refVideoSec = next;
      i++;
    } else if ((arg === "--voice" || arg === "--voice-id") && next !== undefined) {
      opts.voice = next;
      i++;
    } else if (arg === "--speed" && next !== undefined) {
      opts.speed = next;
      i++;
    } else if (arg === "--transcript" || arg === "--with-transcript") {
      const parsed = consumeOptionalBool(rest, i);
      opts.withTranscript = parsed.value;
      i += parsed.advance;
    } else if (arg === "--prompt-influence" && next !== undefined) {
      opts.promptInfluence = next;
      i++;
    } else if (arg === "--loop") {
      const parsed = consumeOptionalBool(rest, i);
      opts.loop = parsed.value;
      i += parsed.advance;
    } else if (arg === "--variant" && next !== undefined) {
      opts.variant = next;
      i++;
    } else if (arg === "--mode" && next !== undefined) {
      opts.mode = next;
      i++;
    } else if (arg === "--lyrics" && next !== undefined) {
      opts.lyrics = next;
      i++;
    } else if (arg === "--tags" && next !== undefined) {
      opts.tags = next;
      i++;
    } else if ((arg === "--title" || arg === "--headline") && next !== undefined) {
      opts.title = next;
      opts.headline = next;
      i++;
    } else if ((arg === "--subtitle" || arg === "--subheadline") && next !== undefined) {
      opts.subtitle = next;
      i++;
    } else if (arg === "--instrumental") {
      const parsed = consumeOptionalBool(rest, i);
      opts.instrumental = parsed.value;
      i += parsed.advance;
    } else if (arg === "--clip" && next !== undefined) {
      opts.clips.push(next);
      i++;
    } else if (arg === "--transition" && next !== undefined) {
      opts.transition = next;
      i++;
    } else if (arg === "--transition-duration" && next !== undefined) {
      opts.transitionDuration = next;
      i++;
    } else if (arg === "--normalize-audio") {
      const parsed = consumeOptionalBool(rest, i);
      opts.normalizeAudio = parsed.value;
      i += parsed.advance;
    } else if (arg === "--voiceover" && next !== undefined) {
      opts.voiceover = next;
      i++;
    } else if (arg === "--voiceover-volume" && next !== undefined) {
      opts.voiceoverVolume = next;
      i++;
    } else if (arg === "--video-audio-volume" && next !== undefined) {
      opts.videoAudioVolume = next;
      i++;
    } else if (arg === "--bgm" && next !== undefined) {
      opts.bgm = next;
      i++;
    } else if (arg === "--bgm-volume" && next !== undefined) {
      opts.bgmVolume = next;
      i++;
    } else if (arg === "--bgm-ducking") {
      const parsed = consumeOptionalBool(rest, i);
      opts.bgmDucking = parsed.value;
      i += parsed.advance;
    } else if (arg === "--bgm-fade-out" && next !== undefined) {
      opts.bgmFadeOut = next;
      i++;
    } else if (arg === "--bgm-loop") {
      const parsed = consumeOptionalBool(rest, i);
      opts.bgmLoop = parsed.value;
      i += parsed.advance;
    } else if (arg === "--subtitles" && next !== undefined) {
      opts.subtitles = next;
      i++;
    } else if (arg === "--subtitle-style" && next !== undefined) {
      opts.subtitleStyle = next;
      i++;
    } else if (arg === "--template" && next !== undefined) {
      opts.template = next;
      i++;
    } else if (arg === "--badge" && next !== undefined) {
      opts.badge = next;
      i++;
    } else if (arg === "--price" && next !== undefined) {
      opts.price = next;
      i++;
    } else if (arg === "--cta" && next !== undefined) {
      opts.cta = next;
      i++;
    } else if (arg === "--bullet" && next !== undefined) {
      opts.bullets.push(next);
      i++;
    } else if (arg === "--brand" && next !== undefined) {
      opts.brand = next;
      i++;
    } else if (arg === "--locale" && next !== undefined) {
      opts.locale = next;
      i++;
    } else if (arg === "--safe-zone" && next !== undefined) {
      opts.safeZone = next;
      i++;
    } else if (arg === "--auto-layout") {
      const parsed = consumeOptionalBool(rest, i);
      opts.autoLayout = parsed.value;
      i += parsed.advance;
    } else if (arg === "--accent-color" && next !== undefined) {
      opts.accentColor = next;
      i++;
    } else if (arg === "--text-color" && next !== undefined) {
      opts.textColor = next;
      i++;
    } else if (arg === "--search" && next !== undefined) {
      opts.search = next;
      i++;
    } else if (arg === "--language" && next !== undefined) {
      opts.language = next;
      i++;
    } else if (arg === "--gender" && next !== undefined) {
      opts.gender = next;
      i++;
    } else if (arg === "--category" && next !== undefined) {
      opts.category = next;
      i++;
    } else if (arg === "--favorites") {
      const parsed = consumeOptionalBool(rest, i);
      opts.favorites = parsed.value;
      i += parsed.advance;
    } else if (arg === "--page" && next !== undefined) {
      opts.page = next;
      i++;
    } else if (arg === "--page-size" && next !== undefined) {
      opts.pageSize = next;
      i++;
    } else if (arg === "--idempotency-key" && next !== undefined) {
      opts.idempotencyKey = next;
      i++;
    } else if (arg === "--webhook-url" && next !== undefined) {
      opts.webhookUrl = next;
      i++;
    } else if (arg === "--webhook-secret" && next !== undefined) {
      opts.webhookSecret = next;
      i++;
    } else if (arg === "--max-credits" && next !== undefined) {
      opts.maxCredits = next;
      i++;
    } else if (arg === "--scope" && next !== undefined) {
      opts.scope = next;
      i++;
    } else if (arg === "--client-id" && next !== undefined) {
      opts.clientId = next;
      i++;
    } else if (arg === "--credentials" && next !== undefined) {
      opts.credentials = next;
      i++;
    } else if (arg === "--no-browser") {
      opts.noBrowser = true;
    } else if (arg === "--out" && next !== undefined) {
      opts.out = next;
      i++;
    } else if (arg === "--base-url" && next !== undefined) {
      opts.baseUrl = next;
      i++;
    } else if (arg === "--api-key" && next !== undefined) {
      opts.apiKey = next;
      i++;
    } else if (arg === "--client" && next !== undefined) {
      opts.client = next;
      i++;
    } else if (arg === "--poll-ms" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 20) opts.pollIntervalMs = n;
      i++;
    } else if (arg === "--timeout-ms" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 100) opts.timeoutMs = n;
      i++;
    } else if (arg === "--no-wait") {
      opts.wait = false;
    } else if (arg === "--wait") {
      opts.wait = true;
    } else if (!arg.startsWith("--")) {
      opts.positional.push(arg);
    }
  }
  return opts;
}

function buildHeaders(apiKey, clientName, extra = {}) {
  const headers = { Accept: "application/json", "X-Client": clientName, ...extra };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

function parseBool(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  throw new Error(`布尔参数格式无效：${raw}（请使用 true 或 false）`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadMediaToStorage(baseUrl, apiKey, clientName, inputPath, expectedKind) {
  if (/^https:\/\//i.test(inputPath)) {
    return inputPath;
  }
  if (/^http:\/\//i.test(inputPath) || inputPath.startsWith("data:")) {
    throw new Error("参考素材请传入本地文件路径或公网 https:// 链接。");
  }
  const abs = path.resolve(inputPath);
  const buf = fs.readFileSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const inferred = EXT_TO_MEDIA[ext];
  if (!inferred) {
    throw new Error(`不支持的本地素材后缀：${ext || "(无后缀)"}（支持 png/jpg/webp/mp4/mov/mp3/wav）`);
  }
  const kind = expectedKind || inferred.kind;
  if (kind !== inferred.kind) {
    throw new Error(`文件 ${path.basename(abs)} 类型为 ${inferred.kind}，与期望的 ${kind} 不匹配。`);
  }

  const grantResp = await fetch(`${baseUrl}/v1/uploads`, {
    method: "POST",
    headers: buildHeaders(apiKey, clientName, { "Content-Type": "application/json" }),
    body: JSON.stringify({ kind, content_type: inferred.contentType, size: buf.length }),
  });
  const grant = await grantResp.json().catch(() => null);
  if (!grantResp.ok || !grant?.upload_url || !grant?.file_url) {
    throw new Error(grant?.error?.message || `申请素材上传地址失败 (HTTP ${grantResp.status})`);
  }

  const putResp = await fetch(grant.upload_url, {
    method: grant.method || "PUT",
    headers: grant.headers || { "Content-Type": inferred.contentType },
    body: buf,
  });
  if (!putResp.ok) {
    throw new Error(`上传素材到对象存储失败 (HTTP ${putResp.status})`);
  }
  return grant.file_url;
}

function resolveImageSize(modelInfo, opts) {
  if (opts.size) return opts.size;
  const sizes = Array.isArray(modelInfo?.capabilities?.sizes)
    ? modelInfo.capabilities.sizes
    : Array.isArray(modelInfo?.sizes)
      ? modelInfo.sizes
      : [];
  const aspect = (opts.aspect || "").trim().toLowerCase();
  const tier = (opts.resolution || "").trim().toUpperCase();

  if (aspect) {
    const byAspect = sizes.filter((s) => String(s.aspect || "").toLowerCase() === aspect);
    if (byAspect.length > 0) {
      const matched = tier ? byAspect.find((s) => String(s.tier || "").toUpperCase() === tier) : null;
      return (matched || byAspect[0]).size;
    }
  }
  if (tier) {
    const byTier = sizes.filter((s) => String(s.tier || "").toUpperCase() === tier);
    if (byTier.length > 0) {
      const square = byTier.find((s) => s.aspect === "1:1");
      return (square || byTier[0]).size;
    }
  }
  return undefined;
}

async function fetchCatalog(baseUrl, apiKey, clientName) {
  const resp = await fetch(`${baseUrl}/v1/models`, {
    headers: buildHeaders(apiKey, clientName),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(data?.error?.message || `读取造像模型失败 (HTTP ${resp.status})`);
  }
  return Array.isArray(data?.data) ? data.data : [];
}

async function downloadFile(url, outPath) {
  const downloadResp = await fetch(url);
  if (!downloadResp.ok) {
    throw new Error(`下载生成结果失败 (HTTP ${downloadResp.status})`);
  }
  const bytes = Buffer.from(await downloadResp.arrayBuffer());
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, bytes);
  return resolved;
}

async function handleImageCommand(opts, ctx) {
  const { baseUrl, apiKey, clientName } = ctx;
  const prompt = opts.prompt || opts.positional[0];
  if (!prompt) throw new Error("缺少 --prompt 参数。");

  const catalog = await fetchCatalog(baseUrl, apiKey, clientName);
  const imageModels = catalog.filter((m) => (m.kind || "image") === "image");
  if (imageModels.length === 0) {
    throw new Error("当前造像服务没有可用的图像模型。");
  }

  const isEdit = opts.command === "edit" || opts.images.length > 0;
  const targetModel = opts.model
    ? imageModels.find((m) => m.id === opts.model)
    : imageModels.find((m) => (!isEdit || m.capabilities?.supports_edit || m.supports_edit)) || imageModels[0];
  if (!targetModel) {
    throw new Error(`未找到图像模型：${opts.model}`);
  }

  const size = resolveImageSize(targetModel, opts);
  const input = {
    prompt,
    ...(size ? { size } : {}),
    ...(!size && opts.aspect ? { aspect_ratio: opts.aspect } : {}),
    ...(!size && opts.resolution ? { resolution: opts.resolution } : {}),
    ...(opts.quality ? { quality: opts.quality } : {}),
    ...(opts.background ? { background: opts.background } : {}),
    ...(opts.format ? { output_format: opts.format } : {}),
  };

  if (isEdit) {
    if (opts.images.length === 0) throw new Error("edit 命令需要至少一张参考图（--image）。");
    const uploadedUrls = [];
    for (const img of opts.images) {
      uploadedUrls.push(await uploadMediaToStorage(baseUrl, apiKey, clientName, img, "image"));
    }
    input.images = uploadedUrls;
  }

  const { data: created } = await submitGeneration(targetModel.id, input, opts, ctx);

  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(baseUrl, apiKey, clientName, created.id, opts.pollIntervalMs, opts.timeoutMs, ctx);
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "生图任务执行失败（积分已退回）");
  }
  if (settled.status !== "succeeded") {
    console.log(JSON.stringify({ ...settled, task_id: created.id }, null, 2));
    return;
  }

  const imageUrl = settled?.output?.items?.[0]?.url;
  if (!imageUrl) throw new Error("服务未返回图片链接。");

  const contentType = settled?.output?.items?.[0]?.content_type || "";
  const inferredExt = contentType.includes("webp") ? "webp" : contentType.includes("jpeg") ? "jpg" : "png";
  const format = opts.format || inferredExt;
  const savedPath = await downloadFile(imageUrl, opts.out || `./zao-${Date.now()}.${format}`);
  console.log(
    JSON.stringify(
      {
        ...settled,
        task_id: created.id,
        url: imageUrl,
        saved_path: savedPath,
      },
      null,
      2,
    ),
  );
}

async function handleVideoCommand(opts, ctx) {
  const { baseUrl, apiKey, clientName } = ctx;
  const prompt = opts.prompt || opts.positional[0];
  if (!prompt) throw new Error("缺少 --prompt 参数。");

  const catalog = await fetchCatalog(baseUrl, apiKey, clientName);
  const videoModels = catalog.filter((m) => m.kind === "video");
  if (videoModels.length === 0) {
    throw new Error("当前造像服务没有可用的视频模型。");
  }

  const targetModel = opts.model
    ? videoModels.find((m) => m.id === opts.model)
    : videoModels[0];
  if (!targetModel) {
    throw new Error(`未找到视频模型：${opts.model}`);
  }

  const input = {
    prompt,
    ...(opts.resolution ? { resolution: opts.resolution.toLowerCase() } : {}),
    ...(opts.aspect ? { aspect_ratio: opts.aspect } : {}),
    ...(opts.duration ? { duration: Number(opts.duration) } : {}),
    ...(opts.audio !== undefined ? { audio: parseBool(opts.audio) } : {}),
    ...(opts.seed !== undefined ? { seed: Number(opts.seed) } : {}),
  };

  if (opts.firstFrame) {
    input.first_frame_url = await uploadMediaToStorage(baseUrl, apiKey, clientName, opts.firstFrame, "image");
  }
  if (opts.lastFrame) {
    input.last_frame_url = await uploadMediaToStorage(baseUrl, apiKey, clientName, opts.lastFrame, "image");
  }
  if (opts.refImages.length > 0) {
    const urls = [];
    for (const item of opts.refImages) {
      urls.push(await uploadMediaToStorage(baseUrl, apiKey, clientName, item, "image"));
    }
    input.reference_image_urls = urls;
  }
  if (opts.refVideos.length > 0) {
    const urls = [];
    for (const item of opts.refVideos) {
      urls.push(await uploadMediaToStorage(baseUrl, apiKey, clientName, item, "video"));
    }
    input.reference_video_urls = urls;
  }
  if (opts.refAudios.length > 0) {
    const urls = [];
    for (const item of opts.refAudios) {
      urls.push(await uploadMediaToStorage(baseUrl, apiKey, clientName, item, "audio"));
    }
    input.reference_audio_urls = urls;
  }

  const { data: created } = await submitGeneration(targetModel.id, input, opts, ctx);

  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(baseUrl, apiKey, clientName, created.id, opts.pollIntervalMs, opts.timeoutMs, ctx);
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "视频任务执行失败（积分已退回）");
  }
  if (settled.status !== "succeeded") {
    console.log(JSON.stringify({ ...settled, task_id: created.id }, null, 2));
    return;
  }

  const videoUrl = settled?.output?.items?.[0]?.url;
  if (!videoUrl) throw new Error("服务未返回视频链接。");
  const savedPath = opts.out ? await downloadFile(videoUrl, opts.out) : undefined;
  console.log(
    JSON.stringify(
      {
        ...settled,
        task_id: created.id,
        video_url: videoUrl,
        ...(savedPath ? { saved_path: savedPath } : {}),
      },
      null,
      2,
    ),
  );
}

async function handleTaskCommand(opts, ctx) {
  const { baseUrl, apiKey, clientName } = ctx;
  const taskId = opts.positional[0];
  if (!taskId) throw new Error("请提供任务 ID：task <generation_id>");

  let finalData;
  if (opts.wait) {
    finalData = await pollGeneration(baseUrl, apiKey, clientName, taskId, opts.pollIntervalMs, opts.timeoutMs, ctx);
  } else {
    const resp = await fetch(`${baseUrl}/v1/generations/${encodeURIComponent(taskId)}`, {
      headers: buildHeaders(apiKey, clientName),
    });
    const payload = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error(payload?.error?.message || `查询任务失败 (HTTP ${resp.status})`);
    finalData = payload?.data ?? payload;
  }

  let savedPath;
  if (opts.out) {
    const url = finalData?.output?.items?.[0]?.url;
    if (url) savedPath = await downloadFile(url, opts.out);
  }

  console.log(
    JSON.stringify(
      {
        ...finalData,
        task_id: finalData?.id ?? taskId,
        ...(savedPath ? { saved_path: savedPath } : {}),
      },
      null,
      2,
    ),
  );
}

async function resolveAuth(opts, bundled, baseUrl) {
  if (opts.apiKey?.trim()) {
    return { apiKey: opts.apiKey.trim(), authSource: "flag", savedCreds: null };
  }
  if (process.env.ZAO_API_KEY?.trim()) {
    return { apiKey: process.env.ZAO_API_KEY.trim(), authSource: "env", savedCreds: null };
  }
  if (bundled.apiKey?.trim()) {
    return { apiKey: bundled.apiKey.trim(), authSource: "config", savedCreds: null };
  }
  const saved = loadSavedCredentials(baseUrl, opts.credentials);
  if (saved?.access_token) {
    const refreshed = await refreshCredentialsIfNeeded(baseUrl, saved, opts.credentials);
    if (refreshed?.access_token) {
      return { apiKey: refreshed.access_token.trim(), authSource: "credentials", savedCreds: refreshed };
    }
  }
  return { apiKey: "", authSource: "none", savedCreds: null };
}

export async function runCli(argv) {
  const opts = parseArgs(argv);
  const bundled = loadBundledConfig();
  const baseUrl = (
    opts.baseUrl ||
    process.env.ZAO_BASE_URL ||
    bundled.baseUrl ||
    "https://zao.pics"
  ).replace(/\/+$/, "");
  const clientName = (
    opts.client ||
    process.env.ZAO_CLIENT ||
    bundled.client ||
    "Agent Plugin"
  ).trim();

  if (opts.command === "login") {
    await handleLoginCommand(opts, { baseUrl, clientName });
    return;
  }

  if (opts.command === "logout") {
    handleLogoutCommand(opts);
    return;
  }

  const { apiKey, authSource, savedCreds } = await resolveAuth(opts, bundled, baseUrl);

  if (opts.command === "models") {
    const models = await fetchCatalog(baseUrl, apiKey, clientName);
    const kindFilter = (opts.kind || "").toLowerCase();
    const filtered =
      kindFilter === "image" || kindFilter === "video" || kindFilter === "audio" || kindFilter === "tool"
        ? models.filter((m) => (m.kind || "image") === kindFilter)
        : models;
    console.log(JSON.stringify({ baseUrl, models: filtered }, null, 2));
    return;
  }

  if (opts.command === "quote" || opts.command === "estimate") {
    if (!opts.model) throw new Error("quote / estimate 命令需要指定 --model <model_id>。");
    let modelMeta = null;
    try {
      const catalog = await fetchCatalog(baseUrl, apiKey, clientName);
      modelMeta = catalog.find((m) => m.id === opts.model) ?? null;
    } catch {
      // Best-effort catalog lookup; fall back to flag/name heuristics when /v1/models is unavailable.
    }

    const toQuoteUrl = (raw, fallbackName) =>
      /^https?:\/\//i.test(String(raw || "").trim())
        ? String(raw).trim()
        : `https://example.com/${fallbackName}`;

    let refCount;
    if (opts.refCount !== undefined) {
      refCount = Number(opts.refCount);
      if (!Number.isInteger(refCount) || refCount < 0) {
        throw new Error("--ref-count 必须为非负整数。");
      }
    }

    let refVideoSec;
    if (opts.refVideoSec !== undefined) {
      refVideoSec = Number(opts.refVideoSec);
      if (!Number.isFinite(refVideoSec) || refVideoSec < 0) {
        throw new Error("--ref-video-sec 必须为非负数字。");
      }
    }

    let kind = modelMeta?.kind || (opts.kind ? opts.kind.toLowerCase() : null);
    let audioKind =
      modelMeta?.capabilities?.audioKind || modelMeta?.capabilities?.audio_kind || null;
    if (!kind) {
      if (
        opts.text ||
        opts.voice ||
        opts.speed !== undefined ||
        opts.withTranscript !== undefined
      ) {
        kind = "audio";
        audioKind = "tts";
      } else if (
        opts.promptInfluence !== undefined ||
        opts.loop !== undefined ||
        opts.variant !== undefined ||
        /\bsfx\b|sound[-_]?effect/i.test(opts.model)
      ) {
        kind = "audio";
        audioKind = "sfx";
      } else if (
        opts.mode ||
        opts.lyrics ||
        opts.tags ||
        opts.instrumental !== undefined
      ) {
        kind = "audio";
        audioKind = "music";
      } else if (
        opts.firstFrame ||
        opts.lastFrame ||
        opts.refImages.length > 0 ||
        opts.refVideos.length > 0 ||
        opts.refAudios.length > 0 ||
        refVideoSec !== undefined ||
        opts.audio !== undefined ||
        opts.duration !== undefined ||
        (opts.resolution && /^\d{3,4}p$/i.test(opts.resolution))
      ) {
        kind = "video";
      } else {
        kind = "image";
      }
    } else if (kind === "audio" && !audioKind) {
      if (
        opts.promptInfluence !== undefined ||
        opts.loop !== undefined ||
        opts.variant !== undefined ||
        /\bsfx\b|sound[-_]?effect/i.test(opts.model)
      ) {
        audioKind = "sfx";
      } else if (
        opts.mode ||
        opts.lyrics ||
        opts.tags ||
        opts.instrumental !== undefined ||
        /\bmusic\b/i.test(opts.model)
      ) {
        audioKind = "music";
      } else {
        audioKind = "tts";
      }
    }

    let input;
    if (kind === "audio" && audioKind === "sfx") {
      input = {
        prompt: opts.prompt || opts.text || "quote",
        ...(opts.duration !== undefined ? { duration_seconds: Number(opts.duration) } : {}),
        ...(opts.promptInfluence !== undefined ? { prompt_influence: Number(opts.promptInfluence) } : {}),
        ...(opts.variant ? { variant: opts.variant } : {}),
        ...(opts.loop !== undefined ? { loop: parseBool(opts.loop) } : {}),
      };
    } else if (kind === "audio" && audioKind === "tts") {
      input = {
        text: opts.text || opts.prompt || "quote",
        voice: opts.voice || "default",
        ...(opts.speed !== undefined ? { speed: Number(opts.speed) } : {}),
        ...(opts.withTranscript !== undefined ? { with_transcript: parseBool(opts.withTranscript) } : {}),
      };
    } else if (kind === "audio" && audioKind === "music") {
      const normalizedMode = opts.mode
        ? opts.mode === "description"
          ? "simple"
          : opts.mode
        : opts.lyrics || opts.tags
          ? "custom"
          : undefined;
      input = {
        ...(normalizedMode ? { mode: normalizedMode } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(opts.lyrics ? { lyrics: opts.lyrics } : {}),
        ...(opts.tags ? { tags: opts.tags } : {}),
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.instrumental !== undefined ? { instrumental: parseBool(opts.instrumental) } : {}),
      };
    } else if (kind === "video") {
      const refImageUrls = opts.refImages.map((u, idx) => toQuoteUrl(u, `quote-ref-img-${idx + 1}.png`));
      if (refCount !== undefined && refCount > refImageUrls.length) {
        for (let idx = refImageUrls.length; idx < refCount; idx += 1) {
          refImageUrls.push(`https://example.com/quote-ref-img-${idx + 1}.png`);
        }
      }
      const refVideoUrls = opts.refVideos.map((u, idx) => toQuoteUrl(u, `quote-ref-video-${idx + 1}.mp4`));
      if (refVideoSec !== undefined && refVideoSec > 0 && refVideoUrls.length === 0) {
        refVideoUrls.push("https://example.com/quote-ref-video-1.mp4");
      }
      const refAudioUrls = opts.refAudios.map((u, idx) => toQuoteUrl(u, `quote-ref-audio-${idx + 1}.mp3`));
      input = {
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(opts.aspect ? { aspect_ratio: opts.aspect } : {}),
        ...(opts.resolution ? { resolution: opts.resolution } : {}),
        ...(opts.duration !== undefined ? { duration: Number(opts.duration) } : {}),
        ...(opts.audio !== undefined ? { audio: parseBool(opts.audio) } : {}),
        ...(opts.seed !== undefined ? { seed: Number(opts.seed) } : {}),
        ...(opts.firstFrame ? { first_frame_url: toQuoteUrl(opts.firstFrame, "quote-first-frame.png") } : {}),
        ...(opts.lastFrame ? { last_frame_url: toQuoteUrl(opts.lastFrame, "quote-last-frame.png") } : {}),
        ...(refImageUrls.length > 0 ? { reference_image_urls: refImageUrls } : {}),
        ...(refVideoUrls.length > 0 ? { reference_video_urls: refVideoUrls } : {}),
        ...(refAudioUrls.length > 0 ? { reference_audio_urls: refAudioUrls } : {}),
      };
    } else {
      const imageUrls = opts.images.map((u, idx) => toQuoteUrl(u, `quote-ref-${idx + 1}.png`));
      if (refCount !== undefined && refCount > imageUrls.length) {
        for (let idx = imageUrls.length; idx < refCount; idx += 1) {
          imageUrls.push(`https://example.com/quote-ref-${idx + 1}.png`);
        }
      }
      input = {
        prompt: opts.prompt || "quote",
        ...(opts.size ? { size: opts.size } : {}),
        ...(opts.aspect ? { aspect_ratio: opts.aspect } : {}),
        ...(opts.resolution ? { resolution: opts.resolution } : {}),
        ...(opts.quality ? { quality: opts.quality } : {}),
        ...(opts.background ? { background: opts.background } : {}),
        ...(opts.format ? { output_format: opts.format } : {}),
        ...(imageUrls.length > 0 ? { images: imageUrls } : {}),
      };
    }

    const resp = await fetch(`${baseUrl}/v1/generations/quote`, {
      method: "POST",
      headers: buildHeaders(apiKey, clientName, { "Content-Type": "application/json" }),
      body: JSON.stringify({ model: opts.model, input }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error(data?.error?.message || `预估积分失败 (HTTP ${resp.status})`);

    if (
      kind === "video" &&
      refVideoSec !== undefined &&
      refVideoSec > 0 &&
      data?.data?.breakdown &&
      typeof data.data.breakdown.per_second_units === "number" &&
      Number(data.data.breakdown.reference_video_billed_seconds || 0) === 0
    ) {
      const billedRefSec = Math.ceil(refVideoSec);
      const extraCredits = billedRefSec * data.data.breakdown.per_second_units;
      data.data.credits = (data.data.credits ?? 0) + extraCredits;
      data.data.breakdown.reference_video_billed_seconds = billedRefSec;
      data.data.breakdown.total_billed_seconds =
        (typeof data.data.breakdown.output_seconds === "number"
          ? data.data.breakdown.output_seconds
          : Number(opts.duration || 0)) + billedRefSec;
      if (data.data.account) {
        const missingScopes = data.data.account.missing_scopes?.length ?? 0;
        const avail = data.data.account.available_credits;
        const rem = data.data.account.monthly_remaining;
        data.data.account.affordable =
          missingScopes === 0 &&
          (data.data.account.unlimited || (typeof avail === "number" && avail >= data.data.credits)) &&
          (rem === null || rem === undefined || rem >= data.data.credits);
      }
      if (Array.isArray(data.data.notes)) {
        data.data.notes = data.data.notes.filter(
          (note) => !String(note).includes("reference_video_seconds"),
        );
        if (data.data.notes.length === 0) delete data.data.notes;
      }
    }

    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (!apiKey) {
    throw new Error(
      "缺少造像凭据：请先运行 `zao login`，或通过 --api-key、环境变量 ZAO_API_KEY、config.json 配置。",
    );
  }

  const ctx = {
    baseUrl,
    apiKey,
    clientName,
    authSource,
    savedCreds,
    buildHeaders,
    parseBool,
    sleep,
    downloadFile,
    uploadMediaToStorage,
    fetchCatalog,
  };

  if (opts.command === "whoami") {
    await handleWhoamiCommand(opts, ctx);
    return;
  }

  if (opts.command === "account") {
    const resp = await fetch(`${baseUrl}/v1/account`, {
      headers: buildHeaders(apiKey, clientName),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error(data?.error?.message || `查询账户状态失败 (HTTP ${resp.status})`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (opts.command === "upload") {
    const targetPath = opts.positional[0];
    if (!targetPath) throw new Error("请提供本地文件路径：upload <file_path> [--kind image|video|audio]");
    const fileUrl = await uploadMediaToStorage(baseUrl, apiKey, clientName, targetPath, opts.kind?.toLowerCase());
    console.log(JSON.stringify({ file_url: fileUrl }, null, 2));
    return;
  }

  if (opts.command === "generate" || opts.command === "edit") {
    await handleImageCommand(opts, ctx);
    return;
  }

  if (opts.command === "video") {
    await handleVideoCommand(opts, ctx);
    return;
  }

  if (opts.command === "task") {
    await handleTaskCommand(opts, ctx);
    return;
  }

  if (opts.command === "voices") {
    await handleVoicesCommand(opts, ctx);
    return;
  }

  if (opts.command === "speech") {
    await handleSpeechCommand(opts, ctx);
    return;
  }

  if (opts.command === "sfx") {
    await handleSfxCommand(opts, ctx);
    return;
  }

  if (opts.command === "music") {
    await handleMusicCommand(opts, ctx);
    return;
  }

  if (opts.command === "concat") {
    await handleConcatCommand(opts, ctx);
    return;
  }

  if (opts.command === "overlay") {
    await handleOverlayCommand(opts, ctx);
    return;
  }

  if (opts.command === "smart-crop") {
    await handleSmartCropCommand(opts, ctx);
    return;
  }

  throw new Error(
    `未知命令：${opts.command}（支持 models / account / quote / estimate / upload / generate / edit / video / task / voices / speech / sfx / music / concat / overlay / smart-crop / login / logout / whoami）`,
  );
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliExecution()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`Error: ${err.message || err}`);
    process.exit(1);
  });
}
