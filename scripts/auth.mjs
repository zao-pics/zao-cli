import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultClientNameForHost,
  detectAgentHost,
  installManagedMcp,
  installManagedSkill,
  listManagedMcp,
  listManagedSkills,
  normalizeBaseUrl,
  removeManagedMcp,
  removeManagedSkills,
} from "./agent-setup.mjs";
import {
  CliError,
  ensureDirSecure,
  EXIT,
  pidAlive,
  readJsonSafe,
  sleep,
  withFileLock,
  writeJsonAtomic,
} from "./lock.mjs";

const DEFAULT_OAUTH_SCOPE = "mcp image:generate video:generate audio:generate";
const REFRESH_SKEW_MS = 60_000;
const MCP_HEADERS_FRESH_MS = 5 * 60_000;
const MCP_HEADERS_FALLBACK_MIN_MS = 60_000;
const WORKER_MAX_LIFETIME_MS = 10 * 60_000;
const MANUAL_REQUEST_TTL_MS = 15 * 60_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ZAO_ENTRY_PATH = path.join(__dirname, "zao.mjs");

export function getCredentialsPath(overridePath) {
  if (overridePath) return path.resolve(overridePath);
  if (process.env.ZAO_CREDENTIALS_PATH) return path.resolve(process.env.ZAO_CREDENTIALS_PATH);
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "zao", "credentials.json");
  }
  const home = process.env.ZAO_HOME_DIR || os.homedir();
  return path.join(home, ".config", "zao", "credentials.json");
}

export function getConfigDir(overrideCredentialsPath) {
  return path.dirname(getCredentialsPath(overrideCredentialsPath));
}

function getCredentialsLockPath(overridePath) {
  return `${getCredentialsPath(overridePath)}.lock`;
}

function baseUrlHash(baseUrl) {
  return crypto.createHash("sha256").update(normalizeBaseUrl(baseUrl)).digest("hex").slice(0, 12);
}

function loginFlowPaths(configDir, baseUrl) {
  const hash = baseUrlHash(baseUrl);
  return {
    pendingPath: path.join(configDir, `login-pending-${hash}.json`),
    resultPath: path.join(configDir, `login-result-${hash}.json`),
  };
}

function manualRequestPath(configDir, requestId) {
  const cleanId = String(requestId || "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!cleanId) {
    throw new CliError("无效的 --request ID。", EXIT.USAGE, "invalid_request_id");
  }
  return path.join(configDir, `login-manual-${cleanId}.json`);
}

export function loadSavedCredentials(baseUrl, overridePath) {
  const filePath = getCredentialsPath(overridePath);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const normalizedTarget = normalizeBaseUrl(baseUrl);
    if (raw.base_url && normalizedTarget && normalizeBaseUrl(raw.base_url) !== normalizedTarget) {
      const profile = raw.profiles?.[normalizedTarget];
      if (profile && typeof profile === "object" && profile.access_token) {
        return { ...profile, base_url: normalizedTarget, path: filePath };
      }
      return null;
    }
    if (typeof raw.access_token === "string" && raw.access_token.trim()) {
      return { ...raw, path: filePath };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCredentials(record, overridePath) {
  const filePath = getCredentialsPath(overridePath);
  ensureDirSecure(path.dirname(filePath));

  let existingProfiles = {};
  try {
    if (fs.existsSync(filePath)) {
      const prev = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (prev && typeof prev === "object") {
        if (prev.profiles && typeof prev.profiles === "object") {
          existingProfiles = { ...prev.profiles };
        }
        if (prev.base_url && prev.access_token) {
          existingProfiles[normalizeBaseUrl(prev.base_url)] = {
            client_id: prev.client_id,
            access_token: prev.access_token,
            refresh_token: prev.refresh_token,
            token_type: prev.token_type,
            scope: prev.scope,
            expires_at: prev.expires_at,
            updated_at: prev.updated_at,
            ...(prev.user_email ? { user_email: prev.user_email } : {}),
            ...(prev.user_id ? { user_id: prev.user_id } : {}),
          };
        }
      }
    }
  } catch {
    // Overwrite malformed credentials file.
  }

  const normalizedBase = normalizeBaseUrl(record.base_url);
  const cleanRecord = {
    version: 1,
    base_url: normalizedBase,
    client_id: record.client_id,
    access_token: record.access_token,
    ...(record.refresh_token ? { refresh_token: record.refresh_token } : {}),
    token_type: record.token_type || "Bearer",
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.expires_at ? { expires_at: record.expires_at } : {}),
    ...(record.user_email ? { user_email: record.user_email } : {}),
    ...(record.user_id ? { user_id: record.user_id } : {}),
    updated_at: new Date().toISOString(),
  };
  existingProfiles[normalizedBase] = {
    client_id: cleanRecord.client_id,
    access_token: cleanRecord.access_token,
    ...(cleanRecord.refresh_token ? { refresh_token: cleanRecord.refresh_token } : {}),
    token_type: cleanRecord.token_type,
    ...(cleanRecord.scope ? { scope: cleanRecord.scope } : {}),
    ...(cleanRecord.expires_at ? { expires_at: cleanRecord.expires_at } : {}),
    ...(cleanRecord.user_email ? { user_email: cleanRecord.user_email } : {}),
    ...(cleanRecord.user_id ? { user_id: cleanRecord.user_id } : {}),
    updated_at: cleanRecord.updated_at,
  };

  writeJsonAtomic(filePath, { ...cleanRecord, profiles: existingProfiles }, 0o600);
  return filePath;
}

export function clearCredentials(overridePath) {
  const filePath = getCredentialsPath(overridePath);
  let removed = false;
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    removed = true;
  }
  return { logged_out: true, removed, credentials_path: filePath };
}

export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  return { codeVerifier, codeChallenge, state };
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function discoverOAuthEndpoints(baseUrl, timeoutMs = 15_000) {
  const clean = normalizeBaseUrl(baseUrl);
  const fallback = {
    issuer: clean,
    authorization_endpoint: `${clean}/oauth/authorize`,
    token_endpoint: `${clean}/api/oauth/token`,
    registration_endpoint: `${clean}/api/oauth/register`,
    revocation_endpoint: `${clean}/api/oauth/revoke`,
  };
  try {
    const resp = await fetch(`${clean}/.well-known/oauth-authorization-server`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return fallback;
    const meta = await resp.json().catch(() => null);
    if (!meta || typeof meta !== "object") return fallback;
    return {
      issuer: meta.issuer ? normalizeBaseUrl(meta.issuer) : fallback.issuer,
      authorization_endpoint: meta.authorization_endpoint || fallback.authorization_endpoint,
      token_endpoint: meta.token_endpoint || fallback.token_endpoint,
      registration_endpoint: meta.registration_endpoint || fallback.registration_endpoint,
      revocation_endpoint: meta.revocation_endpoint || fallback.revocation_endpoint,
    };
  } catch {
    return fallback;
  }
}

/**
 * Single-flight locked refresh of saved OAuth credentials.
 * Re-reads credentials from disk after acquiring the lock so concurrent CLI invocations
 * never replay an already-rotated refresh token (which triggers server-side grant revocation).
 */
export async function refreshCredentialsIfNeeded(
  baseUrl,
  saved,
  overridePath,
  {
    minRemainingMs = REFRESH_SKEW_MS,
    force = false,
    failedAccessToken = null,
    lockWaitMs = 10_000,
    requestTimeoutMs = 15_000,
  } = {},
) {
  if (!saved?.access_token) return null;
  const expiresAtMs = typeof saved.expires_at === "number" ? saved.expires_at : 0;
  if (!force && (!expiresAtMs || expiresAtMs - Date.now() > minRemainingMs)) {
    return saved;
  }
  if (!saved.refresh_token || !saved.client_id) {
    return saved;
  }

  const lockPath = getCredentialsLockPath(overridePath);
  try {
    return await withFileLock(
      lockPath,
      async () => {
        const latest = loadSavedCredentials(baseUrl, overridePath);
        if (!latest?.access_token) return null;

        const latestExpiry = typeof latest.expires_at === "number" ? latest.expires_at : 0;
        if (force) {
          if (
            failedAccessToken &&
            latest.access_token !== failedAccessToken &&
            (!latestExpiry || latestExpiry - Date.now() > 30_000)
          ) {
            return latest;
          }
        } else if (!latestExpiry || latestExpiry - Date.now() > minRemainingMs) {
          return latest;
        }

        if (!latest.refresh_token || !latest.client_id) {
          return latest;
        }

        const endpoints = await discoverOAuthEndpoints(baseUrl, Math.min(requestTimeoutMs, 6_000));
        const resp = await fetch(endpoints.token_endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: latest.client_id,
            refresh_token: latest.refresh_token,
          }).toString(),
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.access_token) {
          return latest;
        }
        const expiresIn = Number(data.expires_in);
        const updated = {
          base_url: normalizeBaseUrl(baseUrl),
          client_id: latest.client_id,
          access_token: data.access_token,
          refresh_token: data.refresh_token || latest.refresh_token,
          token_type: data.token_type || "Bearer",
          scope: data.scope || latest.scope,
          expires_at: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
          ...(latest.user_email ? { user_email: latest.user_email } : {}),
          ...(latest.user_id ? { user_id: latest.user_id } : {}),
        };
        const filePath = saveCredentials(updated, overridePath);
        return { ...updated, path: filePath };
      },
      { waitMs: lockWaitMs, staleMs: 30_000, op: "oauth-refresh" },
    );
  } catch {
    return saved;
  }
}

function tryOpenBrowser(url) {
  const platform = process.platform;
  let cmd;
  let args;
  if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (platform === "win32") {
    cmd = "cmd";
    args = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function fetchAccountIdentity(baseUrl, accessToken, clientName) {
  try {
    const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/v1/account`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Client": clientName || "Zao CLI",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return null;
    return await resp.json().catch(() => null);
  } catch {
    return null;
  }
}

async function registerPublicClient(endpoints, clientName, redirectUri) {
  const regResp = await fetch(endpoints.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Client": clientName },
    body: JSON.stringify({
      client_name: clientName || "Zao CLI",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const regData = await regResp.json().catch(() => null);
  if (!regResp.ok || !regData?.client_id) {
    throw new CliError(
      regData?.error_description || regData?.error || `OAuth 客户端动态注册失败 (HTTP ${regResp.status})`,
      EXIT.ERROR,
      "oauth_register_failed",
    );
  }
  return regData.client_id;
}

async function exchangeAuthCode({ endpoints, clientId, code, redirectUri, codeVerifier, clientName }) {
  const tokenResp = await fetch(endpoints.token_endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "X-Client": clientName,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const tokenData = await tokenResp.json().catch(() => null);
  if (!tokenResp.ok || !tokenData?.access_token) {
    throw new CliError(
      tokenData?.error_description || tokenData?.error || `OAuth 换取访问令牌失败 (HTTP ${tokenResp.status})`,
      EXIT.ERROR,
      "oauth_token_failed",
    );
  }
  return tokenData;
}

function buildAuthorizeUrl({ authorizationEndpoint, clientId, redirectUri, scope, state, codeChallenge }) {
  const authUrl = new URL(authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  return authUrl.toString();
}

function cleanupFileQuiet(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore.
  }
}

function stopBackgroundWorker(pendingPath) {
  const pending = readJsonSafe(pendingPath, null);
  if (pending?.pid && pidAlive(pending.pid)) {
    try {
      process.kill(pending.pid, "SIGTERM");
    } catch {
      // Ignore.
    }
  }
  cleanupFileQuiet(pendingPath);
}

/**
 * Detached background login worker (`zao __login-worker`).
 * Holds the `127.0.0.1` callback listener so an agent shell timeout never breaks
 * an in-progress browser sign-in.
 */
export async function runLoginWorkerCommand(opts) {
  const baseUrl = normalizeBaseUrl(opts.baseUrl || "https://zao.pics");
  const credentialsPath = getCredentialsPath(opts.credentials);
  const configDir = path.dirname(credentialsPath);
  const { pendingPath, resultPath } = loginFlowPaths(configDir, baseUrl);
  const clientName = (opts.client || "Zao CLI").trim();
  const scope = (opts.scope || DEFAULT_OAUTH_SCOPE).trim();
  const flowId = opts.request || crypto.randomBytes(8).toString("hex");
  const workerTtlMs = Math.max(
    15_000,
    Math.min(Number(opts.workerTtlMs || WORKER_MAX_LIFETIME_MS), WORKER_MAX_LIFETIME_MS),
  );

  const writeFailure = (message) => {
    writeJsonAtomic(
      resultPath,
      { ok: false, flowId, error: message, finishedAt: Date.now() },
      0o600,
    );
    cleanupFileQuiet(pendingPath);
  };

  let server;
  let timer = null;
  try {
    const endpoints = await discoverOAuthEndpoints(baseUrl);
    const { codeVerifier, codeChallenge, state } = generatePkcePair();

    let resolveCallback;
    let rejectCallback;
    const callbackPromise = new Promise((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });

    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }

      const oauthError = reqUrl.searchParams.get("error");
      const oauthErrorDesc = reqUrl.searchParams.get("error_description");
      if (oauthError) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h2>Zao CLI Authorization Failed</h2><p>You can close this tab.</p></body></html>");
        rejectCallback(
          new Error(`OAuth authorization error: ${oauthError}${oauthErrorDesc ? ` (${oauthErrorDesc})` : ""}`),
        );
        return;
      }

      const returnedState = reqUrl.searchParams.get("state") || "";
      if (!timingSafeStringEqual(returnedState, state)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h2>Invalid OAuth State</h2><p>Authorization rejected.</p></body></html>");
        rejectCallback(new Error("OAuth state mismatch — authorization aborted for security."));
        return;
      }

      // RFC 9207 issuer verification when `iss` is returned by the authorization server.
      const returnedIss = reqUrl.searchParams.get("iss");
      if (returnedIss && endpoints.issuer && normalizeBaseUrl(returnedIss) !== normalizeBaseUrl(endpoints.issuer)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h2>Invalid OAuth Issuer</h2><p>Authorization rejected.</p></body></html>");
        rejectCallback(new Error("OAuth issuer mismatch — authorization aborted for security."));
        return;
      }

      const code = reqUrl.searchParams.get("code") || "";
      if (!code) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h2>Missing Authorization Code</h2></body></html>");
        rejectCallback(new Error("OAuth callback did not include an authorization code."));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><body><h2>Zao CLI Signed In</h2><p>Authorization complete. You may close this browser tab.</p></body></html>",
      );
      resolveCallback({ code });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const clientId =
      opts.clientId?.trim() || (await registerPublicClient(endpoints, clientName, redirectUri));

    const authUrl = buildAuthorizeUrl({
      authorizationEndpoint: endpoints.authorization_endpoint,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
    });

    const expiresAt = Date.now() + workerTtlMs;
    writeJsonAtomic(
      pendingPath,
      {
        flowId,
        pid: process.pid,
        baseUrl,
        clientName,
        clientId,
        redirectUri,
        authUrl,
        createdAt: Date.now(),
        expiresAt,
      },
      0o600,
    );

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`OAuth login worker timed out after ${workerTtlMs}ms`));
      }, workerTtlMs);
    });

    const { code } = await Promise.race([callbackPromise, timeoutPromise]);
    const tokenData = await exchangeAuthCode({
      endpoints,
      clientId,
      code,
      redirectUri,
      codeVerifier,
      clientName,
    });

    const acct = await fetchAccountIdentity(baseUrl, tokenData.access_token, clientName);
    const expiresIn = Number(tokenData.expires_in);
    const tokenExpiresAt =
      Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;

    const savedPath = await withFileLock(
      getCredentialsLockPath(credentialsPath),
      async () =>
        saveCredentials(
          {
            base_url: baseUrl,
            client_id: clientId,
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token,
            token_type: tokenData.token_type || "Bearer",
            scope: tokenData.scope || scope,
            expires_at: tokenExpiresAt,
            ...(acct?.user?.email ? { user_email: acct.user.email } : {}),
            ...(acct?.user?.id ? { user_id: acct.user.id } : {}),
          },
          credentialsPath,
        ),
      { waitMs: 10_000, staleMs: 30_000, op: "oauth-save" },
    );

    writeJsonAtomic(
      resultPath,
      {
        ok: true,
        flowId,
        finishedAt: Date.now(),
        result: {
          logged_in: true,
          base_url: baseUrl,
          client_id: clientId,
          scope: tokenData.scope || scope,
          ...(acct?.user ? { user: acct.user } : {}),
          ...(tokenExpiresAt ? { expires_at: new Date(tokenExpiresAt).toISOString() } : {}),
          credentials_path: savedPath,
        },
      },
      0o600,
    );
    cleanupFileQuiet(pendingPath);
  } catch (err) {
    writeFailure(err?.message || String(err));
  } finally {
    if (timer) clearTimeout(timer);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

async function applyPostLoginIntegrations({ opts, baseUrl, hostInfo, credentialsPath, configDir }) {
  let mcpResult = null;
  if (opts.mcp) {
    mcpResult = await installManagedMcp({
      host: hostInfo.host,
      baseUrl,
      credentialsPath,
      configDir,
    });
    if (mcpResult?.message) {
      console.error(mcpResult.message);
    }
  }

  let skillResult = null;
  const shouldInstallSkill = !opts.noSkill && hostInfo.host !== "other";
  if (shouldInstallSkill) {
    const managedMcpList = listManagedMcp(configDir).filter(
      (item) => item.host === hostInfo.host && normalizeBaseUrl(item.baseUrl) === normalizeBaseUrl(baseUrl),
    );
    skillResult = installManagedSkill({
      host: hostInfo.host,
      baseUrl,
      configDir,
      hasMcpRegistration: managedMcpList.length > 0,
    });
    if (skillResult?.status === "skipped_user_owned") {
      console.error(`保留已有自定义 Skill：${skillResult.path}`);
    }
  }

  return { mcpResult, skillResult };
}

async function readCodeFromStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 16 * 1024) {
      throw new CliError("stdin 授权码过长。", EXIT.USAGE, "code_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function decodeManualHandoffCode(rawInput, expectedState) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    throw new CliError(
      "未从 stdin 读取到授权码。请通过管道或 stdin 传入授权码，例如：`echo '<code_from_browser>' | zao login --complete --request <id>`。",
      EXIT.USAGE,
      "missing_code",
    );
  }
  if (trimmed.startsWith("zao_auth_")) {
    let decoded;
    try {
      const jsonStr = Buffer.from(trimmed.slice("zao_auth_".length), "base64url").toString("utf8");
      decoded = JSON.parse(jsonStr);
    } catch {
      throw new CliError("授权码格式无效，请完整复制浏览器页面中的授权码。", EXIT.USAGE, "invalid_code");
    }
    if (!decoded || typeof decoded.code !== "string" || !decoded.code.trim()) {
      throw new CliError("授权码缺少 code 字段，请重新复制。", EXIT.USAGE, "invalid_code");
    }
    if (expectedState && decoded.state && !timingSafeStringEqual(decoded.state, expectedState)) {
      throw new CliError(
        "OAuth state mismatch — 授权码与当前 --request 不匹配，请核对后重试。",
        EXIT.ERROR,
        "state_mismatch",
      );
    }
    return decoded.code.trim();
  }
  return trimmed;
}

async function handleManualStart(opts, { baseUrl, clientName, configDir, credentialsPath }) {
  const endpoints = await discoverOAuthEndpoints(baseUrl);
  const { codeVerifier, codeChallenge, state } = generatePkcePair();
  const scope = (opts.scope || DEFAULT_OAUTH_SCOPE).trim();
  const redirectUri = `${normalizeBaseUrl(baseUrl)}/oauth/cli-callback`;
  const clientId = opts.clientId?.trim() || (await registerPublicClient(endpoints, clientName, redirectUri));

  const requestId = crypto.randomBytes(8).toString("hex");
  const expiresAt = Date.now() + MANUAL_REQUEST_TTL_MS;
  const url = buildAuthorizeUrl({
    authorizationEndpoint: endpoints.authorization_endpoint,
    clientId,
    redirectUri,
    scope,
    state,
    codeChallenge,
  });

  const reqFile = manualRequestPath(configDir, requestId);
  writeJsonAtomic(
    reqFile,
    {
      requestId,
      baseUrl: normalizeBaseUrl(baseUrl),
      clientId,
      clientName,
      redirectUri,
      codeVerifier,
      state,
      scope,
      expiresAt,
      createdAt: Date.now(),
    },
    0o600,
  );

  const baseFlag = normalizeBaseUrl(baseUrl) !== "https://zao.pics" ? ` --base-url ${normalizeBaseUrl(baseUrl)}` : "";
  const credFlag = opts.credentials ? ` --credentials ${path.resolve(credentialsPath)}` : "";
  const mcpFlag = opts.mcp ? " --mcp" : "";
  const viaFlag = opts.via ? ` --via ${opts.via}` : "";

  console.log(
    JSON.stringify(
      {
        status: "pending",
        mode: "manual",
        request_id: requestId,
        url,
        expires_at: new Date(expiresAt).toISOString(),
        complete_command: `zao login --complete --request ${requestId}${baseFlag}${credFlag}${mcpFlag}${viaFlag}`,
        cancel_command: `zao login --cancel --request ${requestId}${credFlag}`,
        instructions:
          "Open the URL in any browser, sign in and click Approve, copy the displayed authorization code, then pass it via stdin to complete_command.",
      },
      null,
      2,
    ),
  );
}

async function handleManualComplete(opts, { baseUrl, hostInfo, configDir, credentialsPath }) {
  const requestId = (opts.request || "").trim();
  if (!requestId) {
    throw new CliError("`zao login --complete` 需要指定 `--request <id>`。", EXIT.USAGE, "missing_request_id");
  }
  const reqFile = manualRequestPath(configDir, requestId);
  const pending = readJsonSafe(reqFile, null);
  if (!pending) {
    throw new CliError(
      `未找到挂起的远程登录请求 "${requestId}"（可能已取消或过期），请重新运行 \`zao login --manual\`。`,
      EXIT.ERROR,
      "missing_pending_request",
    );
  }
  if (typeof pending.expiresAt === "number" && Date.now() > pending.expiresAt) {
    cleanupFileQuiet(reqFile);
    throw new CliError(
      "该远程登录请求已过期，请重新运行 `zao login --manual`。",
      EXIT.ERROR,
      "pending_request_expired",
    );
  }

  const rawStdin = await readCodeFromStdin();
  const code = decodeManualHandoffCode(rawStdin, pending.state);
  const effectiveBase = pending.baseUrl || normalizeBaseUrl(baseUrl);
  const endpoints = await discoverOAuthEndpoints(effectiveBase);
  const tokenData = await exchangeAuthCode({
    endpoints,
    clientId: pending.clientId,
    code,
    redirectUri: pending.redirectUri,
    codeVerifier: pending.codeVerifier,
    clientName: pending.clientName || defaultClientNameForHost(hostInfo.host),
  });

  const acct = await fetchAccountIdentity(effectiveBase, tokenData.access_token, pending.clientName);
  const expiresIn = Number(tokenData.expires_in);
  const tokenExpiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;

  const savedPath = await withFileLock(
    getCredentialsLockPath(credentialsPath),
    async () =>
      saveCredentials(
        {
          base_url: effectiveBase,
          client_id: pending.clientId,
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token,
          token_type: tokenData.token_type || "Bearer",
          scope: tokenData.scope || pending.scope || DEFAULT_OAUTH_SCOPE,
          expires_at: tokenExpiresAt,
          ...(acct?.user?.email ? { user_email: acct.user.email } : {}),
          ...(acct?.user?.id ? { user_id: acct.user.id } : {}),
        },
        credentialsPath,
      ),
    { waitMs: 10_000, staleMs: 30_000, op: "oauth-save" },
  );

  cleanupFileQuiet(reqFile);

  const { mcpResult, skillResult } = await applyPostLoginIntegrations({
    opts,
    baseUrl: effectiveBase,
    hostInfo,
    credentialsPath: savedPath,
    configDir,
  });

  console.log(
    JSON.stringify(
      {
        logged_in: true,
        mode: "manual",
        base_url: effectiveBase,
        client_id: pending.clientId,
        scope: tokenData.scope || pending.scope || DEFAULT_OAUTH_SCOPE,
        ...(acct?.user ? { user: acct.user } : {}),
        ...(tokenExpiresAt ? { expires_at: new Date(tokenExpiresAt).toISOString() } : {}),
        credentials_path: savedPath,
        ...(skillResult ? { skill: skillResult } : {}),
        ...(mcpResult ? { mcp: mcpResult } : {}),
      },
      null,
      2,
    ),
  );
}

function handleLoginCancel(opts, { baseUrl, configDir }) {
  let cancelled = false;
  if (opts.request) {
    const reqFile = manualRequestPath(configDir, opts.request);
    if (fs.existsSync(reqFile)) {
      cleanupFileQuiet(reqFile);
      cancelled = true;
    }
  } else {
    const { pendingPath, resultPath } = loginFlowPaths(configDir, baseUrl);
    if (fs.existsSync(pendingPath)) {
      stopBackgroundWorker(pendingPath);
      cancelled = true;
    }
    cleanupFileQuiet(resultPath);
  }
  console.log(JSON.stringify({ cancelled, ...(opts.request ? { request_id: opts.request } : {}) }, null, 2));
}

export async function handleLoginCommand(opts, { baseUrl, clientName: explicitClientName }) {
  const hostInfo = detectAgentHost(opts);
  const clientName =
    opts.client || process.env.ZAO_CLIENT || explicitClientName || defaultClientNameForHost(hostInfo.host);
  const credentialsPath = getCredentialsPath(opts.credentials);
  const configDir = path.dirname(credentialsPath);
  ensureDirSecure(configDir);

  if (opts.cancel) {
    handleLoginCancel(opts, { baseUrl, configDir });
    return;
  }
  if (opts.complete) {
    await handleManualComplete(opts, { baseUrl, hostInfo, configDir, credentialsPath });
    return;
  }
  if (opts.manual) {
    await handleManualStart(opts, { baseUrl, clientName, configDir, credentialsPath });
    return;
  }

  const { pendingPath, resultPath } = loginFlowPaths(configDir, baseUrl);
  const loginTimeoutMs = opts.timeoutMs && opts.timeoutMs !== 900_000 ? opts.timeoutMs : 120_000;

  if (opts.force) {
    stopBackgroundWorker(pendingPath);
    cleanupFileQuiet(resultPath);
  }

  // 1. Check if a previous detached worker already finished while the agent shell timed out.
  if (!opts.force) {
    const completed = readJsonSafe(resultPath, null);
    if (completed?.ok && completed.result?.logged_in && Date.now() - (completed.finishedAt || 0) < 10 * 60_000) {
      cleanupFileQuiet(resultPath);
      const { mcpResult, skillResult } = await applyPostLoginIntegrations({
        opts,
        baseUrl,
        hostInfo,
        credentialsPath: completed.result.credentials_path || credentialsPath,
        configDir,
      });
      console.log(
        JSON.stringify(
          {
            ...completed.result,
            rejoined: true,
            ...(skillResult ? { skill: skillResult } : {}),
            ...(mcpResult ? { mcp: mcpResult } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }
  }

  // 2. Rejoin an existing live background worker instead of opening a second browser tab/port.
  let pending = readJsonSafe(pendingPath, null);
  let rejoined = false;
  if (pending && pidAlive(pending.pid) && (!pending.expiresAt || Date.now() < pending.expiresAt)) {
    rejoined = true;
  } else {
    if (pending) stopBackgroundWorker(pendingPath);
    cleanupFileQuiet(resultPath);
    pending = null;
  }

  const flowId = rejoined ? pending.flowId : crypto.randomBytes(8).toString("hex");

  if (!rejoined) {
    const workerArgs = [
      ZAO_ENTRY_PATH,
      "__login-worker",
      "--base-url",
      normalizeBaseUrl(baseUrl),
      "--credentials",
      credentialsPath,
      "--client",
      clientName,
      "--request",
      flowId,
    ];
    if (opts.scope) workerArgs.push("--scope", opts.scope);
    if (opts.clientId) workerArgs.push("--client-id", opts.clientId);

    const worker = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    worker.unref();

    // Wait up to 12s for worker to bind 127.0.0.1 and register OAuth client.
    const startDeadline = Date.now() + 12_000;
    while (Date.now() < startDeadline) {
      const earlyResult = readJsonSafe(resultPath, null);
      if (earlyResult && earlyResult.flowId === flowId && !earlyResult.ok) {
        cleanupFileQuiet(resultPath);
        throw new CliError(earlyResult.error || "OAuth 登录初始化失败。", EXIT.ERROR, "login_init_failed");
      }
      const candidate = readJsonSafe(pendingPath, null);
      if (candidate && candidate.flowId === flowId && candidate.authUrl) {
        pending = candidate;
        break;
      }
      await sleep(30);
    }

    if (!pending?.authUrl) {
      stopBackgroundWorker(pendingPath);
      throw new CliError("启动本地 OAuth 回调服务超时，可改用 `zao login --manual`。", EXIT.ERROR, "worker_start_timeout");
    }
  }

  console.error(
    rejoined
      ? `Resuming pending sign-in. Open this URL to authorize ${clientName}:\n${pending.authUrl}`
      : `Open this URL to authorize ${clientName}:\n${pending.authUrl}`,
  );
  if (!rejoined && !opts.noBrowser && process.env.ZAO_NO_BROWSER !== "1") {
    const opened = tryOpenBrowser(pending.authUrl);
    if (!opened) {
      console.error("未能自动打开浏览器，请手动访问上方链接，或在远程/SSH 环境中改用 `zao login --manual`。");
    }
  }

  const deadline = Date.now() + loginTimeoutMs;
  while (Date.now() < deadline) {
    const outcome = readJsonSafe(resultPath, null);
    if (outcome && outcome.flowId === flowId) {
      cleanupFileQuiet(resultPath);
      if (!outcome.ok) {
        throw new CliError(outcome.error || "OAuth 登录失败。", EXIT.ERROR, "oauth_login_failed");
      }
      const { mcpResult, skillResult } = await applyPostLoginIntegrations({
        opts,
        baseUrl,
        hostInfo,
        credentialsPath: outcome.result.credentials_path || credentialsPath,
        configDir,
      });
      console.log(
        JSON.stringify(
          {
            ...outcome.result,
            ...(rejoined ? { rejoined: true } : {}),
            ...(skillResult ? { skill: skillResult } : {}),
            ...(mcpResult ? { mcp: mcpResult } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (!pidAlive(pending.pid)) {
      // Worker exited right before writing outcome? Re-check once.
      const finalOutcome = readJsonSafe(resultPath, null);
      if (finalOutcome && finalOutcome.flowId === flowId) {
        cleanupFileQuiet(resultPath);
        if (!finalOutcome.ok) {
          throw new CliError(finalOutcome.error || "OAuth 登录失败。", EXIT.ERROR, "oauth_login_failed");
        }
        const { mcpResult, skillResult } = await applyPostLoginIntegrations({
          opts,
          baseUrl,
          hostInfo,
          credentialsPath: finalOutcome.result.credentials_path || credentialsPath,
          configDir,
        });
        console.log(
          JSON.stringify(
            {
              ...finalOutcome.result,
              ...(skillResult ? { skill: skillResult } : {}),
              ...(mcpResult ? { mcp: mcpResult } : {}),
            },
            null,
            2,
          ),
        );
        return;
      }
      cleanupFileQuiet(pendingPath);
      throw new CliError("本地登录辅助进程意外退出，请重新运行 `zao login`。", EXIT.ERROR, "worker_exited");
    }

    await sleep(60);
  }

  // Keep background worker alive so the user can still finish clicking Approve in browser!
  throw new CliError(
    `OAuth login timed out after ${loginTimeoutMs}ms (sign-in is still listening in the background; finish approving in your browser and run \`zao login\` again to resume, or use \`zao login --manual\` on remote hosts).`,
    EXIT.ERROR,
    "login_timeout",
  );
}

async function revokeServerTokensBestEffort(baseUrl, saved) {
  if (!saved?.refresh_token && !saved?.access_token) return { attempted: false, ok: true };
  try {
    const endpoints = await discoverOAuthEndpoints(baseUrl, 8_000);
    if (!endpoints.revocation_endpoint) return { attempted: false, ok: true };
    const tokens = [saved.refresh_token, saved.access_token].filter(Boolean);
    for (const token of tokens) {
      const body = new URLSearchParams({ token });
      if (saved.client_id) body.set("client_id", saved.client_id);
      await fetch(endpoints.revocation_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
        signal: AbortSignal.timeout(8_000),
      }).catch(() => {});
    }
    return { attempted: true, ok: true };
  } catch (err) {
    return { attempted: true, ok: false, error: err?.message || String(err) };
  }
}

export async function handleLogoutCommand(opts, { baseUrl } = {}) {
  const credentialsPath = getCredentialsPath(opts.credentials);
  const configDir = path.dirname(credentialsPath);
  const effectiveBase = normalizeBaseUrl(baseUrl || "https://zao.pics");
  const saved = loadSavedCredentials(effectiveBase, credentialsPath);

  // Stop any pending background login for this server as well.
  const { pendingPath, resultPath } = loginFlowPaths(configDir, effectiveBase);
  stopBackgroundWorker(pendingPath);
  cleanupFileQuiet(resultPath);

  const revoke = await revokeServerTokensBestEffort(effectiveBase, saved);
  const cleared = clearCredentials(credentialsPath);
  const mcpCleanup = await removeManagedMcp({ configDir, baseUrlFilter: effectiveBase });
  const skillCleanup = removeManagedSkills(configDir);

  console.log(
    JSON.stringify(
      {
        ...cleared,
        server_revoked: revoke.attempted ? revoke.ok : false,
        mcp_removed: mcpCleanup.removed,
        skills_removed: skillCleanup.removed,
      },
      null,
      2,
    ),
  );
}

export async function handleWhoamiCommand(opts, { baseUrl, apiKey, authSource, savedCreds, clientName, buildHeaders }) {
  const resp = await fetch(`${baseUrl}/v1/account`, {
    headers: buildHeaders(apiKey, clientName),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await resp.json().catch(() => null);
  if (resp.status === 401) {
    throw new CliError("造像认证已过期或无效，请重新运行 `zao login`。", EXIT.AUTH_REQUIRED, "unauthorized");
  }
  if (!resp.ok) {
    throw new CliError(data?.error?.message || `查询账户状态失败 (HTTP ${resp.status})`, EXIT.ERROR);
  }
  console.log(
    JSON.stringify(
      {
        base_url: baseUrl,
        auth_source: authSource,
        ...(data?.user ? { user: data.user } : {}),
        ...(savedCreds?.path ? { credentials_path: savedCreds.path } : {}),
        ...(savedCreds?.client_id ? { client_id: savedCreds.client_id } : {}),
        ...(savedCreds?.scope ? { scope: savedCreds.scope } : {}),
        ...(savedCreds?.expires_at ? { expires_at: new Date(savedCreds.expires_at).toISOString() } : {}),
        account: data,
      },
      null,
      2,
    ),
  );
}

export async function handleBalanceCommand(opts, { baseUrl, apiKey, clientName, buildHeaders }) {
  const resp = await fetch(`${baseUrl}/v1/account`, {
    headers: buildHeaders(apiKey, clientName),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await resp.json().catch(() => null);
  if (resp.status === 401) {
    throw new CliError("造像认证已过期或无效，请重新运行 `zao login`。", EXIT.AUTH_REQUIRED, "unauthorized");
  }
  if (!resp.ok) {
    throw new CliError(data?.error?.message || `查询积分余额失败 (HTTP ${resp.status})`, EXIT.ERROR);
  }
  const topupUrl = `${normalizeBaseUrl(baseUrl)}/pricing`;
  if (opts.json) {
    console.log(JSON.stringify({ ...data, topup_url: topupUrl }, null, 2));
    return;
  }

  const lines = [];
  if (data?.user?.email) {
    lines.push(`Account:  ${data.user.email} (${data.user.id})`);
  }
  if (data?.credits?.unlimited) {
    lines.push("Credits:  Unlimited");
  } else {
    const avail = typeof data?.credits?.available === "number" ? data.credits.available : 0;
    lines.push(`Credits:  ${avail} available`);
    if (avail <= 0) {
      lines.push(`Top up:   ${topupUrl}`);
    }
  }
  if (data?.credential) {
    const scopes = Array.isArray(data.credential.scopes) ? data.credential.scopes.join(", ") : "";
    lines.push(`Scopes:   ${scopes || "all"}`);
    if (data.credential.monthly_cap !== null && data.credential.monthly_cap !== undefined) {
      lines.push(
        `Cap:      ${data.credential.period_remaining ?? 0} / ${data.credential.monthly_cap} remaining this month`,
      );
    }
  }
  lines.push("Next:     Run `zao tools` to inspect capabilities, or `zao call estimate_cost ...` before generating.");
  console.log(lines.join("\n"));
}

export function handleStatusCommand(opts, { baseUrl }) {
  const credentialsPath = getCredentialsPath(opts.credentials);
  const configDir = path.dirname(credentialsPath);
  const saved = loadSavedCredentials(baseUrl, credentialsPath);
  const expiresAt = typeof saved?.expires_at === "number" ? saved.expires_at : null;
  const expired = expiresAt !== null ? expiresAt <= Date.now() : false;
  const skills = listManagedSkills(configDir);
  const mcpEntries = listManagedMcp(configDir);

  const payload = {
    signed_in: Boolean(saved?.access_token),
    base_url: normalizeBaseUrl(baseUrl),
    credentials_path: credentialsPath,
    ...(saved?.user_email ? { user_email: saved.user_email } : {}),
    ...(saved?.client_id ? { client_id: saved.client_id } : {}),
    ...(saved?.scope ? { scope: saved.scope } : {}),
    ...(expiresAt ? { expires_at: new Date(expiresAt).toISOString(), access_token_expired: expired } : {}),
    has_refresh_token: Boolean(saved?.refresh_token),
    managed_skills: skills,
    managed_mcp: mcpEntries.map(({ host, name, transport, url, configPath }) => ({
      host,
      name,
      transport,
      url,
      ...(configPath ? { configPath } : {}),
    })),
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const lines = [
    `Signed in:  ${payload.signed_in ? "yes" : "no"}${payload.user_email ? ` (${payload.user_email})` : ""}`,
    `Server:     ${payload.base_url}`,
    `Creds file: ${payload.credentials_path}`,
  ];
  if (payload.expires_at) {
    lines.push(`Token exp:  ${payload.expires_at}${expired ? " (expired; auto-refreshes on next call)" : ""}`);
  }
  lines.push(`Skills:     ${skills.length > 0 ? skills.map((s) => `${s.host} (${s.path})`).join(", ") : "none"}`);
  lines.push(
    `MCP regs:   ${mcpEntries.length > 0 ? mcpEntries.map((m) => `${m.host}:${m.name}`).join(", ") : "none"}`,
  );
  console.log(lines.join("\n"));
}

/**
 * `zao mcp-headers`: fast, quiet header helper for MCP clients (`headersHelper`).
 * Prints exactly one JSON object to stdout on success, or exits non-zero with empty stdout.
 */
export async function handleMcpHeadersCommand(opts, { baseUrl }) {
  const credentialsPath = getCredentialsPath(opts.credentials);
  if (opts.credentials && !fs.existsSync(credentialsPath)) {
    console.error(`Zao credentials file not found: ${credentialsPath}`);
    console.error(`Run: zao login --mcp --base-url ${normalizeBaseUrl(baseUrl)} --credentials ${credentialsPath}`);
    process.exitCode = EXIT.AUTH_REQUIRED;
    return;
  }

  const saved = loadSavedCredentials(baseUrl, credentialsPath);
  if (!saved?.access_token) {
    console.error(`Not signed in to Zao (${normalizeBaseUrl(baseUrl)}).`);
    console.error(`Run: zao login --mcp --base-url ${normalizeBaseUrl(baseUrl)}`);
    process.exitCode = EXIT.AUTH_REQUIRED;
    return;
  }

  const expiresAt = typeof saved.expires_at === "number" ? saved.expires_at : 0;
  let token = saved.access_token;

  if (expiresAt && expiresAt - Date.now() < MCP_HEADERS_FRESH_MS) {
    const refreshed = await refreshCredentialsIfNeeded(baseUrl, saved, credentialsPath, {
      minRemainingMs: MCP_HEADERS_FRESH_MS,
      lockWaitMs: 6_000,
      requestTimeoutMs: 7_500,
    });
    if (refreshed?.access_token) {
      token = refreshed.access_token;
      const newExpiry = typeof refreshed.expires_at === "number" ? refreshed.expires_at : 0;
      if (newExpiry && newExpiry - Date.now() < MCP_HEADERS_FALLBACK_MIN_MS) {
        console.error("Zao access token expired and could not be refreshed.");
        console.error(`Run: zao login --mcp --base-url ${normalizeBaseUrl(baseUrl)}`);
        process.exitCode = EXIT.AUTH_REQUIRED;
        return;
      }
    } else if (expiresAt - Date.now() < MCP_HEADERS_FALLBACK_MIN_MS) {
      console.error("Zao sign-in is no longer valid.");
      console.error(`Run: zao login --mcp --base-url ${normalizeBaseUrl(baseUrl)}`);
      process.exitCode = EXIT.AUTH_REQUIRED;
      return;
    }
  }

  process.stdout.write(
    `${JSON.stringify({ Authorization: `Bearer ${token}`, "X-Client": "Zao MCP (CLI)" })}\n`,
  );
}

export async function handleMcpCommand(opts, { baseUrl }) {
  const sub = (opts.positional[0] || "status").trim().toLowerCase();
  const credentialsPath = getCredentialsPath(opts.credentials);
  const configDir = path.dirname(credentialsPath);

  if (sub === "status") {
    const entries = listManagedMcp(configDir);
    console.log(JSON.stringify({ config_dir: configDir, registrations: entries }, null, 2));
    return;
  }

  if (sub === "install") {
    const saved = loadSavedCredentials(baseUrl, credentialsPath);
    if (!saved?.access_token) {
      throw new CliError(
        "尚未登录造像，请先运行 `zao login --mcp` 完成浏览器授权并自动注册 MCP。",
        EXIT.AUTH_REQUIRED,
        "auth_required",
      );
    }
    const hostInfo = detectAgentHost(opts);
    const result = await installManagedMcp({
      host: hostInfo.host,
      baseUrl,
      credentialsPath,
      configDir,
    });
    if (!opts.noSkill && hostInfo.host !== "other") {
      installManagedSkill({
        host: hostInfo.host,
        baseUrl,
        configDir,
        hasMcpRegistration: result.status === "installed" || result.status === "unchanged",
      });
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (sub === "remove") {
    const hostFilter = opts.via ? detectAgentHost(opts).host : null;
    const result = await removeManagedMcp({
      configDir,
      hostFilter,
      baseUrlFilter: opts.baseUrl ? baseUrl : null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new CliError(
    `未知 mcp 子命令：${sub}（支持 install / remove / status）`,
    EXIT.USAGE,
    "unknown_mcp_subcommand",
  );
}
