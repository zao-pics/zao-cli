import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const DEFAULT_OAUTH_SCOPE = "mcp image:generate video:generate audio:generate";
const REFRESH_SKEW_MS = 60_000;

export function getCredentialsPath(overridePath) {
  if (overridePath) return path.resolve(overridePath);
  if (process.env.ZAO_CREDENTIALS_PATH) return path.resolve(process.env.ZAO_CREDENTIALS_PATH);
  return path.join(os.homedir(), ".config", "zao", "credentials.json");
}

function normalizeBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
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
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }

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
    updated_at: new Date().toISOString(),
  };
  existingProfiles[normalizedBase] = {
    client_id: cleanRecord.client_id,
    access_token: cleanRecord.access_token,
    ...(cleanRecord.refresh_token ? { refresh_token: cleanRecord.refresh_token } : {}),
    token_type: cleanRecord.token_type,
    ...(cleanRecord.scope ? { scope: cleanRecord.scope } : {}),
    ...(cleanRecord.expires_at ? { expires_at: cleanRecord.expires_at } : {}),
    updated_at: cleanRecord.updated_at,
  };

  const payload = `${JSON.stringify({ ...cleanRecord, profiles: existingProfiles }, null, 2)}\n`;
  fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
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

export async function discoverOAuthEndpoints(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  const fallback = {
    authorization_endpoint: `${clean}/oauth/authorize`,
    token_endpoint: `${clean}/api/oauth/token`,
    registration_endpoint: `${clean}/api/oauth/register`,
  };
  try {
    const resp = await fetch(`${clean}/.well-known/oauth-authorization-server`, {
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return fallback;
    const meta = await resp.json().catch(() => null);
    if (!meta || typeof meta !== "object") return fallback;
    return {
      authorization_endpoint: meta.authorization_endpoint || fallback.authorization_endpoint,
      token_endpoint: meta.token_endpoint || fallback.token_endpoint,
      registration_endpoint: meta.registration_endpoint || fallback.registration_endpoint,
    };
  } catch {
    return fallback;
  }
}

export async function refreshCredentialsIfNeeded(baseUrl, saved, overridePath) {
  if (!saved?.access_token) return null;
  const expiresAtMs = typeof saved.expires_at === "number" ? saved.expires_at : 0;
  if (!expiresAtMs || expiresAtMs - Date.now() > REFRESH_SKEW_MS) {
    return saved;
  }
  if (!saved.refresh_token || !saved.client_id) {
    return saved;
  }
  try {
    const endpoints = await discoverOAuthEndpoints(baseUrl);
    const resp = await fetch(endpoints.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: saved.client_id,
        refresh_token: saved.refresh_token,
      }).toString(),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.access_token) {
      return saved;
    }
    const expiresIn = Number(data.expires_in);
    const updated = {
      base_url: normalizeBaseUrl(baseUrl),
      client_id: saved.client_id,
      access_token: data.access_token,
      refresh_token: data.refresh_token || saved.refresh_token,
      token_type: data.token_type || "Bearer",
      scope: data.scope || saved.scope,
      expires_at: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
    };
    const filePath = saveCredentials(updated, overridePath);
    return { ...updated, path: filePath };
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
  } catch {
    // Non-fatal: URL is already printed to stderr for manual opening.
  }
}

export async function handleLoginCommand(opts, { baseUrl, clientName }) {
  const endpoints = await discoverOAuthEndpoints(baseUrl);
  const { codeVerifier, codeChallenge, state } = generatePkcePair();
  const scope = (opts.scope || DEFAULT_OAUTH_SCOPE).trim();
  const loginTimeoutMs = opts.timeoutMs && opts.timeoutMs !== 900_000 ? opts.timeoutMs : 180_000;

  let resolveCallback;
  let rejectCallback;
  const callbackPromise = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = http.createServer((req, res) => {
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
      rejectCallback(new Error(`OAuth authorization error: ${oauthError}${oauthErrorDesc ? ` (${oauthErrorDesc})` : ""}`));
      return;
    }

    const returnedState = reqUrl.searchParams.get("state") || "";
    if (!timingSafeStringEqual(returnedState, state)) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><h2>Invalid OAuth State</h2><p>Authorization rejected.</p></body></html>");
      rejectCallback(new Error("OAuth state mismatch — authorization aborted for security."));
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
    res.end("<html><body><h2>Zao CLI Signed In</h2><p>Authorization complete. You may close this browser tab.</p></body></html>");
    resolveCallback({ code });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  let timer = null;
  try {
    let clientId = opts.clientId?.trim() || "";
    if (!clientId) {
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
      });
      const regData = await regResp.json().catch(() => null);
      if (!regResp.ok || !regData?.client_id) {
        throw new Error(regData?.error_description || regData?.error || `OAuth 客户端动态注册失败 (HTTP ${regResp.status})`);
      }
      clientId = regData.client_id;
    }

    const authUrl = new URL(endpoints.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    console.error(`Open this URL to authorize Zao CLI:\n${authUrl.toString()}`);
    if (!opts.noBrowser && process.env.ZAO_NO_BROWSER !== "1") {
      tryOpenBrowser(authUrl.toString());
    }

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`OAuth login timed out after ${loginTimeoutMs}ms`));
      }, loginTimeoutMs);
    });

    const { code } = await Promise.race([callbackPromise, timeoutPromise]);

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
    });
    const tokenData = await tokenResp.json().catch(() => null);
    if (!tokenResp.ok || !tokenData?.access_token) {
      throw new Error(tokenData?.error_description || tokenData?.error || `OAuth 换取访问令牌失败 (HTTP ${tokenResp.status})`);
    }

    const expiresIn = Number(tokenData.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;
    const savedPath = saveCredentials(
      {
        base_url: baseUrl,
        client_id: clientId,
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        token_type: tokenData.token_type || "Bearer",
        scope: tokenData.scope || scope,
        expires_at: expiresAt,
      },
      opts.credentials,
    );

    console.log(
      JSON.stringify(
        {
          logged_in: true,
          base_url: baseUrl,
          client_id: clientId,
          scope: tokenData.scope || scope,
          ...(expiresAt ? { expires_at: new Date(expiresAt).toISOString() } : {}),
          credentials_path: savedPath,
        },
        null,
        2,
      ),
    );
  } finally {
    if (timer) clearTimeout(timer);
    await new Promise((resolve) => server.close(resolve));
  }
}

export function handleLogoutCommand(opts) {
  const result = clearCredentials(opts.credentials);
  console.log(JSON.stringify(result, null, 2));
}

export async function handleWhoamiCommand(opts, { baseUrl, apiKey, authSource, savedCreds, clientName, buildHeaders }) {
  const resp = await fetch(`${baseUrl}/v1/account`, {
    headers: buildHeaders(apiKey, clientName),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(data?.error?.message || `查询账户状态失败 (HTTP ${resp.status})`);
  }
  console.log(
    JSON.stringify(
      {
        base_url: baseUrl,
        auth_source: authSource,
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
