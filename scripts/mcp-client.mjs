import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { CLI_VERSION, inspectRegistration } from "./agent-setup.mjs";
import { CliError, ensureDirSecure, EXIT } from "./lock.mjs";

/**
 * MCP tools that spend credits or run billable cloud media processing.
 * Calling any of these via `zao call` requires explicit `--yes` (otherwise exits with code 5).
 */
export const BILLABLE_MCP_TOOLS = new Set([
  "create_tasks",
  "analyze_media",
  "remove_background",
  "upscale_image",
  "concat_videos",
  "render_overlay",
  "sandbox_exec",
]);

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_DOWNLOAD_FILES = 20;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function serverAllowsLoopbackDownloads(baseUrl) {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function parseSseJsonRpc(text, targetId) {
  let fallback = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        const hit = parsed.find((m) => m && m.id === targetId);
        if (hit) return hit;
        if (!fallback && parsed[0]) fallback = parsed[0];
      } else if (parsed && typeof parsed === "object") {
        if (parsed.id === targetId) return parsed;
        if (!fallback) fallback = parsed;
      }
    } catch {
      // Skip non-JSON SSE data events.
    }
  }
  return fallback;
}

async function parseMcpResponseBody(resp, targetId) {
  const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
  const text = await resp.text();
  if (!text.trim()) return null;
  if (contentType.includes("text/event-stream")) {
    return parseSseJsonRpc(text, targetId);
  }
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.find((m) => m && m.id === targetId) ?? parsed[0] ?? null;
    }
    return parsed;
  } catch {
    return parseSseJsonRpc(text, targetId);
  }
}

function mcpEndpointUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  return clean.endsWith("/mcp") ? clean : `${clean}/mcp`;
}

export async function sendMcpRpc(method, params, ctx, { allowAnonymous = false, timeoutMs = 90_000 } = {}) {
  const url = mcpEndpointUrl(ctx.baseUrl);
  const id = crypto.randomInt(1, 1_000_000_000);
  const rpcBody = JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  });

  let activeToken = ctx.apiKey || "";
  if (!activeToken && !allowAnonymous) {
    throw new CliError(
      "尚未登录造像：请先运行 `zao login`，或通过 ZAO_API_KEY / --api-key 配置凭据。",
      EXIT.AUTH_REQUIRED,
      "auth_required",
    );
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = ctx.buildHeaders(activeToken, ctx.clientName, {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    });

    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers,
        body: rpcBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new CliError(`连接造像 MCP 超时（${Math.round(timeoutMs / 1000)}s）。`, EXIT.ERROR, "timeout");
      }
      throw new CliError(`无法连接造像 MCP (${url})：${err?.message || err}`, EXIT.ERROR, "network_error");
    }

    if (resp.status === 401) {
      if (attempt === 0 && typeof ctx.forceRefreshToken === "function") {
        const refreshed = await ctx.forceRefreshToken();
        if (refreshed) {
          activeToken = refreshed;
          ctx.apiKey = refreshed;
          continue;
        }
      }
      throw new CliError(
        "造像认证已过期或无效，请重新运行 `zao login` 完成授权。",
        EXIT.AUTH_REQUIRED,
        "unauthorized",
      );
    }

    if (resp.status === 429) {
      const retryAfter = resp.headers.get("retry-after");
      throw new CliError(
        `请求过于频繁（HTTP 429）${retryAfter ? `，请等待 ${retryAfter} 秒后重试` : "，请稍后重试"}。`,
        EXIT.RATE_LIMITED,
        "rate_limited",
      );
    }

    const parsed = await parseMcpResponseBody(resp, id);
    if (!resp.ok) {
      const msg = parsed?.error?.message || `MCP 请求失败 (HTTP ${resp.status})`;
      throw new CliError(msg, EXIT.ERROR, "mcp_http_error");
    }
    if (!parsed) {
      throw new CliError("造像 MCP 返回了空响应。", EXIT.ERROR, "mcp_empty_response");
    }
    if (parsed.error) {
      const code = parsed.error.code === -32001 ? EXIT.AUTH_REQUIRED : EXIT.ERROR;
      throw new CliError(parsed.error.message || "MCP 调用返回错误。", code, "mcp_rpc_error");
    }
    return parsed.result;
  }
  throw new CliError("造像认证失败，请重新运行 `zao login`。", EXIT.AUTH_REQUIRED, "unauthorized");
}

function oneLine(text, max = 100) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export async function handleCheckCommand(ctx, host) {
  const account = await sendMcpRpc("tools/call", { name: "get_account", arguments: {} }, ctx);
  const data = account?.structuredContent;
  if (account?.isError || !data?.credits) {
    throw new CliError("无法通过 get_account 验证造像账户，请检查授权。", EXIT.ERROR, "account_check_failed");
  }
  const list = await sendMcpRpc("tools/list", {}, ctx);
  const tools = (list?.tools ?? []).map((tool) => tool.name);
  if (!tools.includes("get_account")) {
    throw new CliError("MCP 工具列表缺少 get_account。", EXIT.ERROR, "tools_check_failed");
  }
  const registration = await inspectRegistration(host, ctx.baseUrl, ctx.savedCreds?.path);
  console.log(JSON.stringify({
    auth_source: ctx.authSource,
    user: data.user,
    credits: data.credits,
    scopes: data.credential?.scopes,
    tools,
    registration,
  }, null, 2));
  if (["disabled", "unverified", "cli_not_found"].includes(registration.status)) {
    process.exitCode = EXIT.ERROR;
  }
}

export async function handleToolsCommand(opts, ctx) {
  const [initResult, listResult] = await Promise.all([
    sendMcpRpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zao-cli", version: ctx.cliVersion || CLI_VERSION },
      },
      ctx,
      { allowAnonymous: true, timeoutMs: 30_000 },
    ).catch(() => null),
    sendMcpRpc("tools/list", {}, ctx, { allowAnonymous: true, timeoutMs: 30_000 }),
  ]);

  const tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
  const instructions = typeof initResult?.instructions === "string" ? initResult.instructions : "";
  const targetName = (opts.positional[0] || "").trim();

  if (targetName) {
    const tool = tools.find((item) => item.name === targetName);
    if (!tool) {
      const available = tools.map((item) => item.name).join(", ");
      throw new CliError(
        `未找到 MCP 工具 "${targetName}"。可用工具：${available}`,
        EXIT.USAGE,
        "unknown_tool",
      );
    }
    const requiresConfirm = BILLABLE_MCP_TOOLS.has(tool.name);
    if (opts.json) {
      console.log(JSON.stringify({ ...tool, requires_yes: requiresConfirm }, null, 2));
      return;
    }

    const lines = [
      `${tool.name}${requiresConfirm ? "  [requires --yes]" : ""}`,
      "",
      tool.description || "",
      "",
      "Input schema:",
      JSON.stringify(tool.inputSchema ?? { type: "object", properties: {} }, null, 2),
      "",
      `Run: zao call ${tool.name} '<json>'${requiresConfirm ? " --yes" : ""}`,
    ];
    console.log(lines.join("\n"));
    return;
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          base_url: ctx.baseUrl,
          mcp_url: mcpEndpointUrl(ctx.baseUrl),
          instructions,
          billable_tools_require_yes: [...BILLABLE_MCP_TOOLS],
          tools,
        },
        null,
        2,
      ),
    );
    return;
  }

  const lines = [
    `Zao MCP (${mcpEndpointUrl(ctx.baseUrl)}) — ${tools.length} tools`,
    "",
  ];
  if (instructions) {
    lines.push("Notes for agents:");
    lines.push(`  ${instructions}`);
    lines.push("");
  }
  lines.push(
    "Spending rule: Always run `zao call estimate_cost ...` and get explicit user approval before calling billable tools (`--yes` required; missing `--yes` exits with code 5).",
  );
  lines.push("");
  lines.push("Tools:");
  for (const tool of tools) {
    const tag = BILLABLE_MCP_TOOLS.has(tool.name) ? " [--yes]" : "";
    lines.push(`  ${tool.name.padEnd(24)} ${oneLine(tool.description, 88)}${tag}`);
  }
  lines.push("");
  lines.push("Inspect one tool:  zao tools <tool_name>");
  lines.push("Call a tool:       zao call <tool_name> '<json>' [--yes]");
  console.log(lines.join("\n"));
}

async function readStdinText(maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new CliError("stdin payload exceeds 2 MB limit.", EXIT.USAGE, "stdin_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function parseCallArgs(rawSpec) {
  if (!rawSpec || !String(rawSpec).trim()) return {};
  const trimmed = String(rawSpec).trim();
  let jsonText;
  if (trimmed === "-") {
    jsonText = await readStdinText();
  } else if (trimmed.startsWith("@")) {
    const filePath = path.resolve(trimmed.slice(1));
    if (!fs.existsSync(filePath)) {
      throw new CliError(`参数文件不存在：${filePath}`, EXIT.USAGE, "missing_args_file");
    }
    jsonText = fs.readFileSync(filePath, "utf8");
  } else {
    jsonText = trimmed;
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new CliError(
      `工具参数必须为合法 JSON 对象（或 @file.json / -）：${err?.message || err}`,
      EXIT.USAGE,
      "invalid_json_args",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("工具参数顶层必须为 JSON 对象（例如 '{}'）。", EXIT.USAGE, "invalid_json_args");
  }
  return parsed;
}

function collectDownloadCandidates(result) {
  const seen = new Set();
  const candidates = [];
  const push = (url, kind, suggestedExt) => {
    if (typeof url !== "string") return;
    const trimmed = url.trim();
    if (!trimmed || seen.has(trimmed)) return;
    if (!/^https?:\/\//i.test(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ url: trimmed, kind: kind || "media", suggestedExt });
  };

  const sc = result?.structuredContent;
  if (sc && typeof sc === "object") {
    if (Array.isArray(sc.tasks)) {
      for (const task of sc.tasks) {
        if (!task || typeof task !== "object") continue;
        if (task.status && task.status !== "succeeded") continue;
        push(task.image_url, "image", ".png");
        push(task.video_url, "video", ".mp4");
        push(task.audio_url, "audio", ".mp3");
        push(task.audio_clip2_url, "audio", ".mp3");
        push(task.srt_url, "subtitle", ".srt");
      }
    }
    if (Array.isArray(sc.items)) {
      for (const item of sc.items) {
        if (!item || typeof item !== "object") continue;
        push(item.url, item.kind || "media");
      }
    }
    if (typeof sc.url === "string") {
      push(sc.url, sc.kind || "media");
    }
  }
  return candidates.slice(0, MAX_DOWNLOAD_FILES);
}

function resolveOutputDir() {
  const cwd = process.cwd();
  const home = os.homedir();
  const rootDir = path.parse(cwd).root;
  const allowProjectDir = cwd !== rootDir && cwd !== home;

  if (allowProjectDir) {
    const projectOut = path.join(cwd, "zao-outputs");
    try {
      const existed = fs.existsSync(projectOut);
      if (existed) {
        const stat = fs.lstatSync(projectOut);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          fs.accessSync(projectOut, fs.constants.W_OK);
          return projectOut;
        }
      } else {
        fs.mkdirSync(projectOut, { recursive: true });
        try {
          fs.writeFileSync(path.join(projectOut, ".gitignore"), "*\n", { flag: "wx" });
        } catch {
          // Best-effort .gitignore creation.
        }
        return projectOut;
      }
    } catch {
      // Fall through to Downloads / tmpdir.
    }
  }

  const downloads = path.join(home, "Downloads");
  if (fs.existsSync(downloads)) {
    const dlOut = path.join(downloads, "zao");
    try {
      fs.mkdirSync(dlOut, { recursive: true });
      return dlOut;
    } catch {
      // Fall through to tmpdir.
    }
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const tmpOut = path.join(os.tmpdir(), `zao-${uid}`);
  ensureDirSecure(tmpOut);
  return tmpOut;
}

function sanitizeFilename(urlStr, fallbackExt = ".bin") {
  let base = "output";
  try {
    const parsed = new URL(urlStr);
    const seg = parsed.pathname.split("/").filter(Boolean).pop() || "";
    const cleaned = seg.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
    if (cleaned) base = cleaned;
  } catch {
    // Keep fallback name.
  }
  if (!path.extname(base) && fallbackExt) {
    base = `${base}${fallbackExt}`;
  }
  return base;
}

function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

async function saveMediaOutputs(candidates, baseUrl, emitLine) {
  if (candidates.length === 0) return [];
  const allowLoopback = serverAllowsLoopbackDownloads(baseUrl);
  const outDir = resolveOutputDir();
  const saved = [];

  for (const item of candidates) {
    let parsedUrl;
    try {
      parsedUrl = new URL(item.url);
    } catch {
      continue;
    }
    const isHttps = parsedUrl.protocol === "https:";
    const isAllowedHttp = parsedUrl.protocol === "http:" && allowLoopback && isLoopbackHost(parsedUrl.hostname);
    if (!isHttps && !isAllowedHttp) {
      emitLine(`Not saved: ${item.url} (disallowed protocol/host)`);
      continue;
    }

    try {
      const resp = await fetch(item.url, { signal: AbortSignal.timeout(45_000) });
      if (!resp.ok) {
        emitLine(`Not saved: ${item.url} (HTTP ${resp.status})`);
        continue;
      }
      const bytes = Buffer.from(await resp.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_DOWNLOAD_BYTES) {
        emitLine(`Not saved: ${item.url} (empty or exceeds size cap)`);
        continue;
      }

      const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
      let ext = item.suggestedExt || "";
      if (!ext) {
        if (contentType.includes("png")) ext = ".png";
        else if (contentType.includes("webp")) ext = ".webp";
        else if (contentType.includes("jpeg") || contentType.includes("jpg")) ext = ".jpg";
        else if (contentType.includes("mp4")) ext = ".mp4";
        else if (contentType.includes("mpeg") || contentType.includes("mp3")) ext = ".mp3";
        else if (contentType.includes("wav")) ext = ".wav";
        else if (contentType.includes("subrip") || contentType.includes("srt")) ext = ".srt";
      }

      const baseName = sanitizeFilename(item.url, ext);
      const parsedName = path.parse(baseName);
      let target = path.join(outDir, baseName);
      let suffix = 2;
      while (fs.existsSync(target)) {
        const existing = fs.readFileSync(target);
        if (existing.length === bytes.length && existing.equals(bytes)) {
          break;
        }
        target = path.join(outDir, `${parsedName.name}-${suffix}${parsedName.ext}`);
        suffix += 1;
      }
      if (!fs.existsSync(target)) {
        fs.writeFileSync(target, bytes);
      }
      saved.push({ path: target, kind: item.kind, size: bytes.length });
      emitLine(`Saved: ${target} (${item.kind}, ${formatBytes(bytes.length)})`);
    } catch (err) {
      emitLine(`Not saved: ${item.url} (${err?.message || err})`);
    }
  }
  return saved;
}

export async function handleCallCommand(opts, ctx) {
  const toolName = (opts.positional[0] || "").trim();
  if (!toolName) {
    throw new CliError(
      "用法：zao call <tool_name> ['<json>' | @file.json | -] [--yes] [--json] [--no-download]",
      EXIT.USAGE,
      "missing_tool_name",
    );
  }

  const rawSpec = opts.args ?? opts.positional[1];
  const toolArgs = await parseCallArgs(rawSpec);

  // Only skip the CLI gate for unambiguously free requests. Never forward
  // a JSON confirmation without --yes, even if the caller supplies it.
  const keys = Object.keys(toolArgs);
  const imageProbe = toolName === "analyze_media" && keys.length === 1 && keys[0] === "image_url";
  const closeOnly = toolName === "sandbox_exec" && toolArgs.close_session === true &&
    keys.every((key) => key === "close_session" || key === "session_id");
  const needsApproval = BILLABLE_MCP_TOOLS.has(toolName) && !imageProbe && !closeOnly;
  if (needsApproval && !opts.yes) {
    const hint =
      toolName === "create_tasks"
        ? "请先运行 `zao call estimate_cost '<同构 tasks JSON>'` 预估积分，向用户说明费用并获得明确同意后，再追加 `--yes` 执行。"
        : `工具 \`${toolName}\` 可能消耗造像积分或执行云端媒体处理。请先向用户确认，再追加 \`--yes\` 执行。`;
    throw new CliError(hint, EXIT.NEEDS_CONFIRMATION, "confirmation_required");
  }

  const timeoutMs = Math.max(30_000, Math.min(opts.timeoutMs || 90_000, 300_000));
  const result = await sendMcpRpc(
    "tools/call",
    { name: toolName, arguments: needsApproval ? { ...toolArgs, confirmed: true } : toolArgs },
    ctx,
    { allowAnonymous: false, timeoutMs },
  );

  const candidates = opts.noDownload ? [] : collectDownloadCandidates(result);
  const savedLines = [];
  if (candidates.length > 0) {
    await saveMediaOutputs(candidates, ctx.baseUrl, (line) => savedLines.push(line));
  }

  if (opts.json) {
    for (const line of savedLines) {
      console.error(line);
    }
    console.log(JSON.stringify(result, null, 2));
    if (result?.isError) {
      process.exitCode = EXIT.ERROR;
    }
    return;
  }

  const contentBlocks = Array.isArray(result?.content) ? result.content : [];
  const textBlocks = contentBlocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);

  if (textBlocks.length > 0) {
    console.log(textBlocks.join("\n\n"));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
  for (const line of savedLines) {
    console.log(line);
  }
  if (result?.isError) {
    process.exitCode = EXIT.ERROR;
  }
}

/**
 * Zero-dependency MCP stdio <-> Streamable HTTP bridge (`zao mcp-serve`).
 * Allows Cursor, Codex, Antigravity, Windsurf, OpenClaw, and Claude Desktop to use Zao's
 * full Remote MCP server while reusing the CLI's locked OAuth credentials with zero second sign-in.
 */
export async function handleMcpServeCommand(opts, ctx) {
  const endpoint = mcpEndpointUrl(ctx.baseUrl);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const writeStdout = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const handleLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      writeStdout({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      return;
    }

    const isBatch = Array.isArray(message);
    const hasResponseId = isBatch
      ? message.some((m) => m && typeof m === "object" && m.id !== undefined)
      : Boolean(message && typeof message === "object" && message.id !== undefined);
    const reqId = !isBatch && message && typeof message === "object" ? (message.id ?? null) : null;

    let token = "";
    try {
      token = await ctx.getFreshAccessToken();
    } catch (err) {
      if (hasResponseId) {
        writeStdout({
          jsonrpc: "2.0",
          id: reqId,
          error: {
            code: -32001,
            message: err?.message || "Zao CLI is not signed in. Run `zao login` first.",
          },
        });
      }
      return;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: ctx.buildHeaders(token, ctx.clientName || "Zao MCP (CLI)", {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          }),
          body: JSON.stringify(message),
          signal: AbortSignal.timeout(120_000),
        });

        if (resp.status === 401 && attempt === 0 && typeof ctx.forceRefreshToken === "function") {
          const refreshed = await ctx.forceRefreshToken();
          if (refreshed) {
            token = refreshed;
            continue;
          }
        }

        if (!hasResponseId || resp.status === 202 || resp.status === 204) {
          return;
        }

        const parsed = await parseMcpResponseBody(resp, reqId);
        if (parsed) {
          writeStdout(parsed);
        } else {
          writeStdout({
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: resp.status === 401 ? -32001 : -32603,
              message:
                resp.status === 401
                  ? "Zao authorization expired. Run `zao login` and reconnect."
                  : `Zao MCP HTTP ${resp.status}`,
            },
          });
        }
        return;
      } catch (err) {
        if (hasResponseId) {
          writeStdout({
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32603,
              message: `Zao MCP bridge error: ${err?.message || err}`,
            },
          });
        }
        return;
      }
    }
  };

  const pending = new Set();
  await new Promise((resolve) => {
    rl.on("line", (line) => {
      const task = handleLine(line).finally(() => pending.delete(task));
      pending.add(task);
    });
    rl.on("close", () => {
      Promise.allSettled([...pending]).then(resolve);
    });
  });
}
