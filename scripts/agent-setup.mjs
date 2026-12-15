import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CliError,
  ensureDirSecure,
  EXIT,
  readJsonSafe,
  withFileLock,
  writeFileAtomic,
  writeJsonAtomic,
} from "./lock.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CANONICAL_ZAO_SCRIPT = (() => {
  const scriptPath = path.join(__dirname, "zao.mjs");
  try {
    return fs.realpathSync(scriptPath);
  } catch {
    return path.resolve(scriptPath);
  }
})();

export const CLI_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.6.0";
  } catch {
    return "0.6.0";
  }
})();

export const SUPPORTED_HOSTS = new Set(["claude-code", "codex", "cursor", "antigravity", "other"]);
export const MANAGED_SKILL_MARKER_PREFIX = "<!-- managed-by: @zao-pics/cli";

function resolveHomeDir(env = process.env) {
  return env.ZAO_HOME_DIR || env.HOME || os.homedir();
}

export function normalizeBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function detectAgentHost(opts = {}, env = process.env) {
  const explicit = String(opts.via || "").trim().toLowerCase();
  if (explicit) {
    if (!SUPPORTED_HOSTS.has(explicit)) {
      throw new CliError(
        `不支持的 --via 宿主：${explicit}（可选：claude-code / codex / cursor / antigravity / other）`,
        EXIT.USAGE,
        "invalid_host",
      );
    }
    return { host: explicit, explicit: true };
  }

  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT) {
    return { host: "claude-code", explicit: false };
  }
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) {
    return { host: "codex", explicit: false };
  }
  if (
    env.CURSOR_TRACE_ID ||
    env.CURSOR_AGENT ||
    String(env.TERM_PROGRAM || "").toLowerCase() === "cursor"
  ) {
    return { host: "cursor", explicit: false };
  }
  if (env.ANTIGRAVITY_AGENT || env.AGY_SESSION_ID || env.ANTIGRAVITY_WORKSPACE) {
    return { host: "antigravity", explicit: false };
  }
  return { host: "other", explicit: false };
}

export function defaultClientNameForHost(host) {
  if (host === "claude-code") return "Zao for Claude Code";
  if (host === "codex") return "Zao for Codex";
  if (host === "cursor") return "Zao for Cursor";
  if (host === "antigravity") return "Zao for Antigravity";
  return "Zao CLI";
}

export function mcpServerNameForBaseUrl(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (clean === "https://zao.pics" || clean === "https://www.zao.pics") return "zao";
  try {
    const parsed = new URL(clean);
    const slug = parsed.host
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    const hash = crypto.createHash("sha256").update(clean).digest("hex").slice(0, 6);
    return `zao-${slug || "custom"}-${hash}`;
  } catch {
    return "zao";
  }
}

export function getSkillFilePath(host, env = process.env) {
  const home = resolveHomeDir(env);
  if (host === "claude-code") {
    const claudeDir =
      env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)
        ? env.CLAUDE_CONFIG_DIR
        : path.join(home, ".claude");
    return path.join(claudeDir, "skills", "zao", "SKILL.md");
  }
  if (host === "codex") {
    return path.join(home, ".agents", "skills", "zao", "SKILL.md");
  }
  if (host === "cursor") {
    return path.join(home, ".cursor", "skills", "zao", "SKILL.md");
  }
  if (host === "antigravity") {
    return path.join(home, ".gemini", "antigravity", "skills", "zao", "SKILL.md");
  }
  return null;
}

function getSkillsRegistryPath(configDir) {
  return path.join(configDir, "skills.json");
}

function getMcpRegistryPath(configDir) {
  return path.join(configDir, "mcp.json");
}

function getMcpLockPath(configDir) {
  return path.join(configDir, "mcp.lock");
}

export function buildManagedSkillContent({ baseUrl, hasMcpRegistration = false }) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const baseFlag = cleanBase !== "https://zao.pics" ? ` --base-url ${cleanBase}` : "";
  const lines = [
    "---",
    "name: zao",
    "description: Use Zao (造像) to generate and edit images, videos, speech/SFX/music audio, reuse Zao Drive assets, run video X-Ray QA, and apply deterministic post-processing.",
    "---",
    `${MANAGED_SKILL_MARKER_PREFIX} v${CLI_VERSION} -->`,
    "",
    "# Zao (造像) Multimodal Creative Studio",
    "",
  ];

  if (hasMcpRegistration) {
    lines.push(
      "Zao MCP is registered for new sessions. **Prefer Zao MCP tools first** (`get_account`, `list_models`, `list_voices`, `search_skills`, `load_skill`, `estimate_cost`, `create_tasks`, `wait_tasks`, `analyze_media`, `render_overlay`, `concat_videos`, `remove_background`, `upscale_image`).",
      "",
      `Use the \`zao\` CLI when Zao MCP tools are not loaded in the current session, to upload local files, to download media locally, or to sign in again (\`zao login --mcp${baseFlag}\`).`,
      "",
    );
  } else {
    lines.push(
      `Use the \`zao\` CLI connected to \`${cleanBase}\` to access all Zao multimodal creation and post-processing tools:`,
      "",
    );
  }

  lines.push(
    "## Operating Rules",
    "",
    `1. **Inspect before creating (0 credits)**: Run \`zao whoami${baseFlag}\`, \`zao balance${baseFlag}\`, and \`zao tools${baseFlag}\` to see the signed-in account, credit balance, and live tool schemas.`,
    `2. **Load methodology for complex projects**: Call \`zao call search_skills '{}'\` and \`zao call load_skill '{"skill_id":"..."}'\` for commercial reels, poster series, or video remakes.`,
    `3. **Always quote before spending**: Run \`zao call estimate_cost '{"tasks":[...]}'${baseFlag}\`, show the exact credit cost to the user, and wait for explicit confirmation before passing \`--yes\` to billable tools (\`create_tasks\`, \`remove_background\`, \`upscale_image\`, \`concat_videos\`, \`render_overlay\`, \`sandbox_exec\`).`,
    `4. **Local files & outputs**: Upload local files via \`zao upload <path>${baseFlag}\` (returns \`file_url\`). Finished outputs from \`zao call\` are saved automatically to \`./zao-outputs/\` (ignored by git).`,
    `5. **Re-authenticate if needed**: If a command exits with code 3 (auth expired), run \`zao login${hasMcpRegistration ? " --mcp" : ""}${baseFlag}\`.`,
    "",
  );
  return lines.join("\n");
}

function isManagedSkillFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const text = fs.readFileSync(filePath, "utf8");
    return text.includes(MANAGED_SKILL_MARKER_PREFIX);
  } catch {
    return false;
  }
}

export function installManagedSkill({ host, baseUrl, configDir, hasMcpRegistration = false, env = process.env }) {
  const skillPath = getSkillFilePath(host, env);
  if (!skillPath) {
    return { status: "skipped_unsupported_host", host, path: null };
  }

  if (fs.existsSync(skillPath) && !isManagedSkillFile(skillPath)) {
    return { status: "skipped_user_owned", host, path: skillPath };
  }

  const content = buildManagedSkillContent({ baseUrl, hasMcpRegistration });
  const prev = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : null;
  if (prev !== content) {
    writeFileAtomic(skillPath, content, 0o644);
  }

  const registryPath = getSkillsRegistryPath(configDir);
  const existingReg = readJsonSafe(registryPath, { version: 1, files: {} });
  const files = existingReg?.files && typeof existingReg.files === "object" ? { ...existingReg.files } : {};
  files[skillPath] = {
    host,
    cliVersion: CLI_VERSION,
    baseUrl: normalizeBaseUrl(baseUrl),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(registryPath, { version: 1, files }, 0o600);

  return { status: prev === content ? "unchanged" : "installed", host, path: skillPath };
}

export function removeManagedSkills(configDir) {
  const registryPath = getSkillsRegistryPath(configDir);
  const reg = readJsonSafe(registryPath, null);
  const files = reg?.files && typeof reg.files === "object" ? reg.files : {};
  const removed = [];
  const kept = {};

  for (const [skillPath, meta] of Object.entries(files)) {
    if (path.basename(skillPath) !== "SKILL.md") continue;
    if (!fs.existsSync(skillPath)) {
      continue;
    }
    if (!isManagedSkillFile(skillPath)) {
      kept[skillPath] = meta;
      continue;
    }
    try {
      fs.unlinkSync(skillPath);
      removed.push(skillPath);
      const parentDir = path.dirname(skillPath);
      if (path.basename(parentDir) === "zao") {
        try {
          if (fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
          }
        } catch {
          // Ignore non-empty directory.
        }
      }
    } catch {
      kept[skillPath] = meta;
    }
  }

  if (Object.keys(kept).length === 0) {
    try {
      if (fs.existsSync(registryPath)) fs.unlinkSync(registryPath);
    } catch {
      // Ignore.
    }
  } else {
    writeJsonAtomic(registryPath, { version: 1, files: kept }, 0o600);
  }
  return { removed, kept: Object.keys(kept) };
}

export function listManagedSkills(configDir) {
  const reg = readJsonSafe(getSkillsRegistryPath(configDir), null);
  const files = reg?.files && typeof reg.files === "object" ? reg.files : {};
  return Object.entries(files).map(([filePath, meta]) => ({
    path: filePath,
    exists: fs.existsSync(filePath),
    managed: isManagedSkillFile(filePath),
    ...meta,
  }));
}

function shellQuoteArg(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_./:@=-]+$/.test(s)) return s;
  return `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
}

function buildHeadersHelperCommand(baseUrl, credentialsPath) {
  return [
    shellQuoteArg(process.execPath),
    shellQuoteArg(CANONICAL_ZAO_SCRIPT),
    "mcp-headers",
    "--base-url",
    shellQuoteArg(normalizeBaseUrl(baseUrl)),
    "--credentials",
    shellQuoteArg(path.resolve(credentialsPath)),
  ].join(" ");
}

function buildStdioBridgeEntry(baseUrl, credentialsPath) {
  return {
    command: process.execPath,
    args: [
      CANONICAL_ZAO_SCRIPT,
      "mcp-serve",
      "--base-url",
      normalizeBaseUrl(baseUrl),
      "--credentials",
      path.resolve(credentialsPath),
    ],
  };
}

function entrySignature(entry) {
  return crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

function getJsonMcpConfigPath(host, env = process.env) {
  const home = resolveHomeDir(env);
  if (host === "cursor") return path.join(home, ".cursor", "mcp.json");
  if (host === "antigravity") return path.join(home, ".gemini", "antigravity", "mcp_config.json");
  return null;
}

async function runBin(bin, args, timeoutMs = 20_000) {
  return execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
}

export async function installManagedMcp({
  host,
  baseUrl,
  credentialsPath,
  configDir,
  env = process.env,
}) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const absCreds = path.resolve(credentialsPath);
  const serverName = mcpServerNameForBaseUrl(cleanBase);
  const mcpUrl = `${cleanBase}/mcp`;

  if (!["claude-code", "codex", "cursor", "antigravity"].includes(host)) {
    return {
      status: "skipped_unsupported_host",
      host,
      name: serverName,
      message: `当前宿主 (${host}) 未自动注册 MCP；可使用 \`zao tools\` / \`zao call\`，或指定 \`--via claude-code|codex|cursor|antigravity\`。`,
    };
  }

  return withFileLock(
    getMcpLockPath(configDir),
    async () => {
      const regPath = getMcpRegistryPath(configDir);
      const reg = readJsonSafe(regPath, { version: 1, entries: {} });
      const entries = reg?.entries && typeof reg.entries === "object" ? { ...reg.entries } : {};
      const entryKey = `${host}:${serverName}`;
      const existingManaged = entries[entryKey] ?? null;

      if (host === "claude-code") {
        const claudeBin = env.ZAO_CLAUDE_BIN || "claude";
        const mcpConfigObj = {
          type: "http",
          url: mcpUrl,
          headersHelper: buildHeadersHelperCommand(cleanBase, absCreds),
        };
        const signature = entrySignature(mcpConfigObj);

        // Check if user already has an unmanaged entry with the same name.
        let alreadyExistsInClaude = false;
        try {
          await runBin(claudeBin, ["mcp", "get", serverName], 15_000);
          alreadyExistsInClaude = true;
        } catch (err) {
          if (err?.code === "ENOENT") {
            return {
              status: "skipped_cli_not_found",
              host,
              name: serverName,
              message: "未找到 `claude` 命令，已跳过自动注册 Claude Code MCP。",
            };
          }
          // Non-zero exit from `claude mcp get` means not registered yet.
        }

        if (alreadyExistsInClaude && !existingManaged) {
          return {
            status: "skipped_user_owned",
            host,
            name: serverName,
            message: `Claude Code 中已存在非本 CLI 创建的 MCP "${serverName}"，已原样保留。`,
          };
        }

        if (alreadyExistsInClaude && existingManaged) {
          if (existingManaged.signature === signature) {
            return { status: "unchanged", host, name: serverName, url: mcpUrl };
          }
          await runBin(claudeBin, ["mcp", "remove", "-s", "user", serverName], 15_000).catch(() => {});
        }

        try {
          await runBin(
            claudeBin,
            ["mcp", "add-json", "-s", "user", serverName, JSON.stringify(mcpConfigObj)],
            20_000,
          );
        } catch (err) {
          return {
            status: "failed",
            host,
            name: serverName,
            message: `向 Claude Code 注册 MCP 失败：${err?.stderr?.trim() || err?.message || err}`,
          };
        }

        if (env.ZAO_SKIP_MCP_VERIFY !== "1") {
          try {
            const { stdout: getOut } = await runBin(claudeBin, ["mcp", "get", serverName], 35_000);
            if (/failed|error|disconnected/i.test(getOut) && !/connected/i.test(getOut)) {
              throw new Error(getOut.trim() || "MCP health check did not report Connected");
            }
          } catch (err) {
            await runBin(claudeBin, ["mcp", "remove", "-s", "user", serverName], 15_000).catch(() => {});
            if (existingManaged?.config) {
              await runBin(
                claudeBin,
                ["mcp", "add-json", "-s", "user", serverName, JSON.stringify(existingManaged.config)],
                15_000,
              ).catch(() => {});
            }
            return {
              status: "rollback",
              host,
              name: serverName,
              message: `Claude Code MCP 连通性校验未通过，已自动回滚（CLI 命令仍可正常使用）：${err?.message || err}`,
            };
          }
        }

        entries[entryKey] = {
          host,
          name: serverName,
          transport: "http-headers-helper",
          baseUrl: cleanBase,
          url: mcpUrl,
          credentialsPath: absCreds,
          config: mcpConfigObj,
          signature,
          updatedAt: new Date().toISOString(),
        };
        writeJsonAtomic(regPath, { version: 1, entries }, 0o600);
        return { status: "installed", host, name: serverName, url: mcpUrl };
      }

      if (host === "codex") {
        const codexBin = env.ZAO_CODEX_BIN || "codex";
        const bridge = buildStdioBridgeEntry(cleanBase, absCreds);
        const signature = entrySignature(bridge);

        let alreadyExistsInCodex = false;
        try {
          await runBin(codexBin, ["mcp", "get", serverName], 15_000);
          alreadyExistsInCodex = true;
        } catch (err) {
          if (err?.code === "ENOENT") {
            return {
              status: "skipped_cli_not_found",
              host,
              name: serverName,
              message: "未找到 `codex` 命令，已跳过自动注册 Codex MCP。",
            };
          }
        }

        if (alreadyExistsInCodex && !existingManaged) {
          return {
            status: "skipped_user_owned",
            host,
            name: serverName,
            message: `Codex 中已存在非本 CLI 创建的 MCP "${serverName}"，已原样保留。`,
          };
        }

        if (alreadyExistsInCodex && existingManaged) {
          if (existingManaged.signature === signature) {
            return { status: "unchanged", host, name: serverName, url: mcpUrl };
          }
          await runBin(codexBin, ["mcp", "remove", serverName], 15_000).catch(() => {});
        }

        try {
          await runBin(codexBin, ["mcp", "add", serverName, "--", bridge.command, ...bridge.args], 20_000);
        } catch (err) {
          return {
            status: "failed",
            host,
            name: serverName,
            message: `向 Codex 注册 MCP 失败：${err?.stderr?.trim() || err?.message || err}`,
          };
        }

        entries[entryKey] = {
          host,
          name: serverName,
          transport: "stdio-bridge",
          baseUrl: cleanBase,
          url: mcpUrl,
          credentialsPath: absCreds,
          config: bridge,
          signature,
          updatedAt: new Date().toISOString(),
        };
        writeJsonAtomic(regPath, { version: 1, entries }, 0o600);
        return { status: "installed", host, name: serverName, url: mcpUrl };
      }

      // JSON-file hosts: cursor & antigravity
      const configPath = getJsonMcpConfigPath(host, env);
      const bridge = buildStdioBridgeEntry(cleanBase, absCreds);
      const signature = entrySignature(bridge);

      let doc = {};
      if (fs.existsSync(configPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("root is not a JSON object");
          }
          doc = parsed;
        } catch (err) {
          return {
            status: "failed",
            host,
            name: serverName,
            configPath,
            message: `配置文件 ${configPath} 不是有效 JSON，已跳过以避免破坏原文件：${err?.message || err}`,
          };
        }
      }

      const servers =
        doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
          ? { ...doc.mcpServers }
          : {};
      const currentEntry = servers[serverName];

      if (currentEntry !== undefined) {
        const currentSig = entrySignature(currentEntry);
        if (!existingManaged || existingManaged.signature !== currentSig) {
          return {
            status: "skipped_user_owned",
            host,
            name: serverName,
            configPath,
            message: `${configPath} 中已存在非本 CLI 创建的 "${serverName}"，已原样保留。`,
          };
        }
        if (currentSig === signature) {
          return { status: "unchanged", host, name: serverName, configPath, url: mcpUrl };
        }
      }

      servers[serverName] = bridge;
      ensureDirSecure(path.dirname(configPath));
      writeJsonAtomic(configPath, { ...doc, mcpServers: servers }, 0o600);

      entries[entryKey] = {
        host,
        name: serverName,
        transport: "stdio-bridge",
        configPath,
        baseUrl: cleanBase,
        url: mcpUrl,
        credentialsPath: absCreds,
        config: bridge,
        signature,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(regPath, { version: 1, entries }, 0o600);
      return { status: "installed", host, name: serverName, configPath, url: mcpUrl };
    },
    { waitMs: 30_000, staleMs: 120_000, op: "mcp-install" },
  );
}

export async function removeManagedMcp({ configDir, hostFilter = null, baseUrlFilter = null, env = process.env }) {
  return withFileLock(
    getMcpLockPath(configDir),
    async () => {
      const regPath = getMcpRegistryPath(configDir);
      const reg = readJsonSafe(regPath, null);
      const entries = reg?.entries && typeof reg.entries === "object" ? { ...reg.entries } : {};
      const removed = [];
      const skipped = [];
      const remaining = {};

      const cleanFilterUrl = baseUrlFilter ? normalizeBaseUrl(baseUrlFilter) : null;

      for (const [key, item] of Object.entries(entries)) {
        if (hostFilter && item.host !== hostFilter) {
          remaining[key] = item;
          continue;
        }
        if (cleanFilterUrl && normalizeBaseUrl(item.baseUrl) !== cleanFilterUrl) {
          remaining[key] = item;
          continue;
        }

        if (item.host === "claude-code") {
          const claudeBin = env.ZAO_CLAUDE_BIN || "claude";
          try {
            await runBin(claudeBin, ["mcp", "remove", "-s", "user", item.name], 15_000);
          } catch {
            // Best-effort removal (may already be gone).
          }
          removed.push({ host: item.host, name: item.name });
          continue;
        }

        if (item.host === "codex") {
          const codexBin = env.ZAO_CODEX_BIN || "codex";
          try {
            await runBin(codexBin, ["mcp", "remove", item.name], 15_000);
          } catch {
            // Best-effort removal.
          }
          removed.push({ host: item.host, name: item.name });
          continue;
        }

        if (item.configPath && fs.existsSync(item.configPath)) {
          try {
            const doc = JSON.parse(fs.readFileSync(item.configPath, "utf8"));
            if (doc?.mcpServers && Object.hasOwn(doc.mcpServers, item.name)) {
              const currentSig = entrySignature(doc.mcpServers[item.name]);
              if (currentSig !== item.signature) {
                skipped.push({
                  host: item.host,
                  name: item.name,
                  reason: "modified_by_user",
                  configPath: item.configPath,
                });
                continue;
              }
              delete doc.mcpServers[item.name];
              writeJsonAtomic(item.configPath, doc, 0o600);
            }
          } catch {
            skipped.push({
              host: item.host,
              name: item.name,
              reason: "unreadable_config",
              configPath: item.configPath,
            });
            continue;
          }
        }
        removed.push({ host: item.host, name: item.name, configPath: item.configPath });
      }

      if (Object.keys(remaining).length === 0) {
        try {
          if (fs.existsSync(regPath)) fs.unlinkSync(regPath);
        } catch {
          // Ignore.
        }
      } else {
        writeJsonAtomic(regPath, { version: 1, entries: remaining }, 0o600);
      }

      return { removed, skipped };
    },
    { waitMs: 30_000, staleMs: 120_000, op: "mcp-remove" },
  );
}

export function listManagedMcp(configDir) {
  const reg = readJsonSafe(getMcpRegistryPath(configDir), null);
  const entries = reg?.entries && typeof reg.entries === "object" ? reg.entries : {};
  return Object.values(entries);
}
