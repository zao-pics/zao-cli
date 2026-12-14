import fs from "node:fs";
import path from "node:path";

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || "").trim());
}

function isExistingLocalFile(value) {
  if (!value || isHttpUrl(value)) return false;
  try {
    return fs.existsSync(path.resolve(value)) && fs.statSync(path.resolve(value)).isFile();
  } catch {
    return false;
  }
}

export function buildGenerationEnvelope(model, input, opts) {
  return {
    model,
    input,
    ...(opts.webhookUrl ? { webhook_url: opts.webhookUrl } : {}),
    ...(opts.webhookSecret ? { webhook_secret: opts.webhookSecret } : {}),
    ...(opts.maxCredits !== undefined ? { max_credits: Number(opts.maxCredits) } : {}),
  };
}

export async function submitGeneration(model, input, opts, ctx) {
  const { baseUrl, apiKey, clientName, buildHeaders } = ctx;
  const headers = buildHeaders(apiKey, clientName, {
    "Content-Type": "application/json",
    ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
  });
  const body = buildGenerationEnvelope(model, input, opts);
  const resp = await fetch(`${baseUrl}/v1/generations`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const payload = await resp.json().catch(() => null);
  const data = payload?.data;
  if (!resp.ok || !data?.id) {
    throw new Error(payload?.error?.message || `提交生成任务失败 (HTTP ${resp.status})`);
  }
  return { data, webhookSecret: payload?.webhook_secret };
}

export async function pollGeneration(baseUrl, apiKey, clientName, generationId, pollMs, timeoutMs, { buildHeaders, sleep }) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const resp = await fetch(`${baseUrl}/v1/generations/${encodeURIComponent(generationId)}`, {
      headers: buildHeaders(apiKey, clientName),
    });
    const payload = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(payload?.error?.message || `查询任务失败 (HTTP ${resp.status})`);
    }
    const data = payload?.data ?? payload;
    if (data?.status === "succeeded" || data?.status === "failed") {
      return data;
    }
    if (Date.now() >= deadline) {
      return data;
    }
    await sleep(pollMs);
  }
}

export async function handleVoicesCommand(opts, { baseUrl, apiKey, clientName, buildHeaders, parseBool }) {
  const url = new URL(`${baseUrl}/v1/voices`);
  if (opts.search) url.searchParams.set("search", opts.search);
  if (opts.language) url.searchParams.set("language", opts.language);
  if (opts.gender) url.searchParams.set("gender", opts.gender);
  if (opts.category) url.searchParams.set("category", opts.category);
  if (opts.favorites !== undefined) url.searchParams.set("favorites_only", String(parseBool(opts.favorites)));
  if (opts.page !== undefined) url.searchParams.set("page", String(Number(opts.page)));
  if (opts.pageSize !== undefined) url.searchParams.set("page_size", String(Number(opts.pageSize)));

  const resp = await fetch(url.toString(), {
    headers: buildHeaders(apiKey, clientName),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(data?.error?.message || `查询音色列表失败 (HTTP ${resp.status})`);
  }
  console.log(JSON.stringify(data, null, 2));
}

async function resolveDefaultAudioModel(audioKind, opts, ctx) {
  if (opts.model) return opts.model;
  const catalog = await ctx.fetchCatalog(ctx.baseUrl, ctx.apiKey, ctx.clientName);
  const hit = catalog.find(
    (m) =>
      m.kind === "audio" &&
      (m.capabilities?.audioKind === audioKind || m.capabilities?.audio_kind === audioKind),
  );
  if (!hit) {
    throw new Error(`当前造像服务没有可用的 ${audioKind} 音频模型，请通过 --model 指定。`);
  }
  return hit.id;
}

async function submitAndWaitAudio(audioKind, input, opts, ctx) {
  const model = await resolveDefaultAudioModel(audioKind, opts, ctx);
  const { data: created } = await submitGeneration(model, input, opts, ctx);

  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(
    ctx.baseUrl,
    ctx.apiKey,
    ctx.clientName,
    created.id,
    opts.pollIntervalMs,
    opts.timeoutMs,
    ctx,
  );
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "音频任务执行失败（积分已退回）");
  }
  if (settled.status !== "succeeded") {
    console.log(JSON.stringify({ ...settled, task_id: settled.id }, null, 2));
    return;
  }

  const audioUrl = settled?.output?.items?.[0]?.url;
  const savedPath = opts.out && audioUrl ? await ctx.downloadFile(audioUrl, opts.out) : undefined;
  console.log(
    JSON.stringify(
      {
        ...settled,
        task_id: settled.id,
        ...(audioUrl ? { audio_url: audioUrl } : {}),
        ...(savedPath ? { saved_path: savedPath } : {}),
      },
      null,
      2,
    ),
  );
}

export async function handleSpeechCommand(opts, ctx) {
  const text = (opts.text || opts.prompt || opts.positional[0] || "").trim();
  if (!text) throw new Error("speech 命令需要提供 --text（或位置参数）文本内容。");
  const voice = (opts.voice || "").trim();
  if (!voice) throw new Error("speech 命令需要提供 --voice <voice_id> 参数（可先运行 voices 查询）。");

  const input = {
    text,
    voice,
    ...(opts.speed !== undefined ? { speed: Number(opts.speed) } : {}),
    ...(opts.withTranscript !== undefined ? { with_transcript: ctx.parseBool(opts.withTranscript) } : {}),
  };
  await submitAndWaitAudio("tts", input, opts, ctx);
}

export async function handleSfxCommand(opts, ctx) {
  const prompt = (opts.prompt || opts.text || opts.positional[0] || "").trim();
  if (!prompt) throw new Error("sfx 命令需要提供 --prompt（或位置参数）音效描述。");

  const input = {
    prompt,
    ...(opts.duration !== undefined ? { duration_seconds: Number(opts.duration) } : {}),
    ...(opts.promptInfluence !== undefined ? { prompt_influence: Number(opts.promptInfluence) } : {}),
    ...(opts.loop !== undefined ? { loop: ctx.parseBool(opts.loop) } : {}),
    ...(opts.variant ? { variant: opts.variant } : {}),
  };
  await submitAndWaitAudio("sfx", input, opts, ctx);
}

export async function handleMusicCommand(opts, ctx) {
  const prompt = (opts.prompt || opts.positional[0] || "").trim();
  const mode = opts.mode || (opts.lyrics || opts.tags ? "custom" : "simple");
  if (mode === "simple" && !prompt) {
    throw new Error("music 命令在 simple 模式下需要提供 --prompt（或位置参数）描述。");
  }
  if (mode === "custom" && !opts.lyrics && !opts.tags) {
    throw new Error("music 命令在 custom 模式下需要提供 --lyrics 或 --tags。");
  }

  const input = {
    mode: mode === "description" ? "simple" : mode,
    ...(prompt ? { prompt } : {}),
    ...(opts.lyrics ? { lyrics: opts.lyrics } : {}),
    ...(opts.tags ? { tags: opts.tags } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.instrumental !== undefined ? { instrumental: ctx.parseBool(opts.instrumental) } : {}),
  };
  await submitAndWaitAudio("music", input, opts, ctx);
}

async function resolveClipOrTrackRef(raw, expectedKind, ctx) {
  const trimmed = String(raw || "").trim();
  if (isHttpUrl(trimmed)) {
    return { url: trimmed };
  }
  if (isExistingLocalFile(trimmed)) {
    const fileUrl = await ctx.uploadMediaToStorage(ctx.baseUrl, ctx.apiKey, ctx.clientName, trimmed, expectedKind);
    return { url: fileUrl };
  }
  return { generation_id: trimmed };
}

export async function handleConcatCommand(opts, ctx) {
  const rawClips = opts.clips.length > 0 ? opts.clips : opts.positional;
  if (rawClips.length === 0) {
    throw new Error("concat 命令需要至少一个 --clip <generation_id|url|file> 参数。");
  }

  const clips = [];
  for (const clip of rawClips) {
    clips.push(await resolveClipOrTrackRef(clip, "video", ctx));
  }

  const input = {
    clips,
    ...(opts.transition ? { transition: opts.transition } : {}),
    ...(opts.transitionDuration !== undefined ? { transition_duration_sec: Number(opts.transitionDuration) } : {}),
    ...(opts.normalizeAudio !== undefined ? { normalize_audio: ctx.parseBool(opts.normalizeAudio) } : {}),
  };

  if (opts.voiceover) {
    const voRef = await resolveClipOrTrackRef(opts.voiceover, "audio", ctx);
    input.voiceover = {
      ...voRef,
      ...(opts.voiceoverVolume !== undefined ? { volume: Number(opts.voiceoverVolume) } : {}),
      ...(opts.videoAudioVolume !== undefined ? { video_audio_volume: Number(opts.videoAudioVolume) } : {}),
    };
  }

  if (opts.bgm) {
    const bgmRef = await resolveClipOrTrackRef(opts.bgm, "audio", ctx);
    input.bgm = {
      ...bgmRef,
      ...(opts.bgmVolume !== undefined ? { volume: Number(opts.bgmVolume) } : {}),
      ...(opts.bgmDucking !== undefined ? { ducking: ctx.parseBool(opts.bgmDucking) } : {}),
      ...(opts.bgmFadeOut !== undefined ? { fade_out_sec: Number(opts.bgmFadeOut) } : {}),
      ...(opts.bgmLoop !== undefined ? { loop: ctx.parseBool(opts.bgmLoop) } : {}),
    };
  }

  if (opts.subtitles) {
    const trimmedSub = opts.subtitles.trim();
    if (isHttpUrl(trimmedSub)) {
      input.subtitles = { url: trimmedSub, ...(opts.subtitleStyle ? { style: opts.subtitleStyle } : {}) };
    } else if (isExistingLocalFile(trimmedSub)) {
      const srtText = fs.readFileSync(path.resolve(trimmedSub), "utf8");
      input.subtitles = { srt_text: srtText, ...(opts.subtitleStyle ? { style: opts.subtitleStyle } : {}) };
    } else {
      input.subtitles = { generation_id: trimmedSub, ...(opts.subtitleStyle ? { style: opts.subtitleStyle } : {}) };
    }
  }

  const { data: created } = await submitGeneration("zao/concat", input, opts, ctx);

  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(
    ctx.baseUrl,
    ctx.apiKey,
    ctx.clientName,
    created.id,
    opts.pollIntervalMs,
    opts.timeoutMs,
    ctx,
  );
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "视频拼接任务执行失败");
  }
  const videoUrl = settled?.output?.items?.[0]?.url;
  const savedPath = opts.out && videoUrl ? await ctx.downloadFile(videoUrl, opts.out) : undefined;
  console.log(
    JSON.stringify(
      {
        ...settled,
        task_id: settled.id,
        ...(videoUrl ? { video_url: videoUrl } : {}),
        ...(savedPath ? { saved_path: savedPath } : {}),
      },
      null,
      2,
    ),
  );
}

async function resolveImageSource(raw, ctx) {
  const trimmed = String(raw || "").trim();
  if (isHttpUrl(trimmed)) {
    return { image_url: trimmed };
  }
  if (isExistingLocalFile(trimmed)) {
    const fileUrl = await ctx.uploadMediaToStorage(ctx.baseUrl, ctx.apiKey, ctx.clientName, trimmed, "image");
    return { image_url: fileUrl };
  }
  return { generation_id: trimmed };
}

export async function handleOverlayCommand(opts, ctx) {
  const imageInput = opts.images[0] || opts.positional[0];
  if (!imageInput) {
    throw new Error("overlay 命令需要提供底图 --image <file|url|generation_id>。");
  }
  const headline = (opts.title || opts.headline || "").trim();
  if (!headline) {
    throw new Error("overlay 命令需要提供主标题 --title <text>。");
  }

  const source = await resolveImageSource(imageInput, ctx);
  const bullets = opts.bullets.map((b) => String(b).trim()).filter(Boolean).slice(0, 3);
  const cta = (opts.cta || "").trim();
  if (cta && !bullets.includes(cta)) {
    if (bullets.length < 3) {
      bullets.push(cta);
    } else {
      bullets[2] = cta;
    }
  }

  const variant = {
    headline,
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.subtitle ? { subheadline: opts.subtitle } : {}),
    ...(opts.badge ? { badge: opts.badge } : {}),
    ...(opts.price ? { price: opts.price } : {}),
    ...(bullets.length > 0 ? { bullets } : {}),
    ...(opts.brand ? { brand_name: opts.brand } : {}),
    ...(opts.accentColor ? { accent_color: opts.accentColor } : {}),
    ...(opts.textColor ? { text_color: opts.textColor } : {}),
  };

  const input = {
    ...source,
    ...(opts.template ? { template: opts.template } : {}),
    ...(opts.safeZone ? { safe_zone: opts.safeZone } : {}),
    ...(opts.autoLayout !== undefined ? { auto_layout: ctx.parseBool(opts.autoLayout) } : {}),
    ...(opts.format ? { format: opts.format } : {}),
    variants: [variant],
  };

  const { data: created } = await submitGeneration("zao/render-overlay", input, opts, ctx);
  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(
    ctx.baseUrl,
    ctx.apiKey,
    ctx.clientName,
    created.id,
    opts.pollIntervalMs,
    opts.timeoutMs,
    ctx,
  );
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "执行文字叠层合成失败");
  }

  const firstUrl = settled?.output?.items?.[0]?.url;
  const savedPath = opts.out && firstUrl ? await ctx.downloadFile(firstUrl, opts.out) : undefined;
  console.log(JSON.stringify({ ...settled, ...(savedPath ? { saved_path: savedPath } : {}) }, null, 2));
}

export async function handleSmartCropCommand(opts, ctx) {
  const imageInput = opts.images[0] || opts.positional[0];
  if (!imageInput) {
    throw new Error("smart-crop 命令需要提供底图 --image <file|url|generation_id>。");
  }

  const source = await resolveImageSource(imageInput, ctx);
  const aspects = opts.aspects
    .flatMap((a) => String(a).split(","))
    .map((s) => s.trim())
    .filter(Boolean);

  const input = {
    ...source,
    ...(aspects.length > 0 ? { aspect_ratios: aspects } : {}),
    ...(opts.format ? { format: opts.format } : {}),
  };

  const { data: created } = await submitGeneration("zao/smart-crop", input, opts, ctx);
  if (!opts.wait) {
    console.log(JSON.stringify({ ...created, task_id: created.id }, null, 2));
    return;
  }

  const settled = await pollGeneration(
    ctx.baseUrl,
    ctx.apiKey,
    ctx.clientName,
    created.id,
    opts.pollIntervalMs,
    opts.timeoutMs,
    ctx,
  );
  if (settled.status === "failed") {
    throw new Error(settled?.error?.message || "执行智能裁切失败");
  }

  const items = settled?.output?.items ?? [];
  const savedPaths = [];
  if (opts.out && Array.isArray(items) && items.length > 0) {
    if (items.length === 1) {
      savedPaths.push(await ctx.downloadFile(items[0].url, opts.out));
    } else {
      const parsedOut = path.parse(opts.out);
      const ext = parsedOut.ext || `.${opts.format || "png"}`;
      for (const item of items) {
        const tag = String(item.aspect_ratio || "crop").replace(":", "x");
        const target = parsedOut.ext
          ? path.join(parsedOut.dir || ".", `${parsedOut.name}-${tag}${ext}`)
          : path.join(opts.out, `crop-${tag}${ext}`);
        savedPaths.push(await ctx.downloadFile(item.url, target));
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        ...settled,
        ...(savedPaths.length === 1 ? { saved_path: savedPaths[0] } : {}),
        ...(savedPaths.length > 1 ? { saved_paths: savedPaths } : {}),
      },
      null,
      2,
    ),
  );
}
