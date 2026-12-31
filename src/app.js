import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import QRCode from "qrcode";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT_DIR, "..", "public");
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 10_000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PASSWORD_LENGTH = 1024;
const PASSWORD_CHANGE_FAILURE_LIMIT = 5;
const DEFAULT_MAX_ACTIVE_REQUESTS = 200;
const DEFAULT_MAX_UPLOAD_TOTAL_BYTES = 1 * 1024 * 1024 * 1024;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_MAX_ENTRIES = 10_000;
const MFA_TIME_STEP_SECONDS = 30;
const MFA_SETUP_FAILURE_LIMIT = 5;
const MFA_ISSUER = "LUNA NOTE";
const MFA_KEY_SALT = "luna-note-mfa-key-v1";
const INLINE_ATTACHMENT_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);
const REACTION_EMOJIS = ["👍", "❤️", "😂", "🎉", "😢", "😮"];
const MAX_MARKDOWN_PREVIEW_BYTES = 1 * 1024 * 1024;
const markdownRenderer = new MarkdownIt({ html: false, linkify: false, breaks: true, typographer: false });
markdownRenderer.validateLink = (url) => {
  try {
    return ["http:", "https:"].includes(new URL(url, "http://luna-note.invalid").protocol);
  } catch {
    return false;
  }
};
markdownRenderer.renderer.rules.image = () => "";

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${key}`;
}

export function verifyPassword(password, encoded) {
  const [, salt, expected] = String(encoded || "").split("$");
  if (!salt || !expected) return false;
  try {
    const actual = crypto.scryptSync(password, salt, 64);
    const expectedBuffer = Buffer.from(expected, "hex");
    return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
  } catch {
    return false;
  }
}

function now() {
  return new Date().toISOString();
}

function id(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function credentialFingerprint(passwordHash) {
  return crypto.createHash("sha256").update(String(passwordHash || "")).digest("base64url");
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function detectAttachmentMimeType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  const header = buffer.subarray(0, 6).toString("ascii");
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  return "application/octet-stream";
}

function looksLikeUtf8Text(buffer) {
  return !buffer.includes(0) && !buffer.toString("utf8").includes("\ufffd");
}

function isMarkdownAttachment(attachment) {
  return attachment?.mimeType === "text/markdown" || /\.md$/i.test(attachment?.filename || "");
}

function storedAttachmentBytes(messages) {
  return messages.reduce((total, message) => {
    const size = Number(message.attachment?.size);
    return Number.isFinite(size) && size > 0 ? total + size : total;
  }, 0);
}

function isValidLoginId(value) {
  return /^[^\s]{3,64}$/.test(value);
}

function base32Encode(buffer) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let current = 0;
  const output = [];
  for (const character of String(value || "").toUpperCase().replace(/=+$/g, "")) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("invalid base32 value");
    current = (current << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((current >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function generateMfaSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function totpCode(secret, timestamp = Date.now()) {
  const counter = Math.floor(timestamp / 1000 / MFA_TIME_STEP_SECONDS);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", base32Decode(secret)).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String((binary >>> 0) % 1000000).padStart(6, "0");
}

function verifyTotp(secret, code, timestamp = Date.now()) {
  if (!/^[0-9]{6}$/.test(String(code || ""))) return false;
  for (const offset of [-1, 0, 1]) {
    const expected = Buffer.from(totpCode(secret, timestamp + offset * MFA_TIME_STEP_SECONDS * 1000));
    const actual = Buffer.from(String(code));
    if (crypto.timingSafeEqual(expected, actual)) return true;
  }
  return false;
}

function deriveMfaKey(password) {
  return crypto.scryptSync(password, MFA_KEY_SALT, 32);
}

function encryptMfaSecret(secret, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), ciphertext].map((part, index) => index === 0 ? part : Buffer.from(part).toString("base64url")).join("$");
}

function decryptMfaSecret(encoded, key) {
  const [version, ivValue, tagValue, ciphertextValue] = String(encoded || "").split("$");
  if (version !== "v1" || !ivValue || !tagValue || !ciphertextValue) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivValue, "base64url"));
    decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextValue, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function mfaOtpAuthUri(user, secret) {
  const label = encodeURIComponent(`${MFA_ISSUER}:${user.loginId}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(MFA_ISSUER)}&algorithm=SHA1&digits=6&period=${MFA_TIME_STEP_SECONDS}`;
}

function publicUser(user) {
  return {
    id: user.id,
    loginId: user.loginId,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    statusChangedAt: user.statusChangedAt || null,
    statusChangedBy: user.statusChangedBy || null,
    mfaEnabled: user.mfaEnabled === true
  };
}

function publicAuditEvent(event, users) {
  const actor = users.find((user) => user.id === event.actorId);
  const target = users.find((user) => user.id === event.targetUserId);
  return {
    id: event.id,
    type: event.type,
    at: event.at,
    channelId: event.channelId || null,
    channelName: event.channelName || null,
    actor: actor ? { id: actor.id, displayName: actor.displayName } : event.actorId ? { id: event.actorId, displayName: "不明なユーザー" } : null,
    target: target ? { id: target.id, displayName: target.displayName } : event.targetUserId ? { id: event.targetUserId, displayName: "不明なユーザー" } : null
  };
}

function publicMessage(message, users, viewerId = "", messages = []) {
  const author = users.find((user) => user.id === message.authorId);
  const replyParent = message.replyToMessageId ? messages.find((item) => item.id === message.replyToMessageId && item.channelId === message.channelId) : null;
  const replyAuthor = replyParent && users.find((user) => user.id === replyParent.authorId);
  const replyText = replyParent ? replyParent.text || (replyParent.attachment ? "添付ファイル" : "") : "";
  const reactions = new Map();
  for (const reaction of Array.isArray(message.reactions) ? message.reactions : []) {
    if (!REACTION_EMOJIS.includes(reaction.emoji) || typeof reaction.userId !== "string") continue;
    if (!reactions.has(reaction.emoji)) reactions.set(reaction.emoji, []);
    reactions.get(reaction.emoji).push(reaction.userId);
  }
  return {
    id: message.id,
    channelId: message.channelId,
    author: author ? publicUser(author) : { id: message.authorId, displayName: "不明なユーザー" },
    text: message.text,
    attachment: message.attachment || null,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt || null,
    replyTo: replyParent ? {
      id: replyParent.id,
      author: replyAuthor ? publicUser(replyAuthor) : { id: replyParent.authorId, displayName: "不明なユーザー" },
      text: replyText.length > 240 ? `${replyText.slice(0, 237)}...` : replyText
    } : null,
    reactions: [...reactions.entries()].map(([emoji, userIds]) => ({ emoji, count: userIds.length, userIds, reacted: userIds.includes(viewerId) }))
  };
}

function resolveReplyToMessage(body, channel, store) {
  const replyToMessageId = cleanText(body?.replyToMessageId, 128);
  if (!replyToMessageId) return null;
  const parent = store.state.messages.find((message) => message.id === replyToMessageId && message.channelId === channel.id);
  if (!parent) throw httpError(400, "返信元メッセージが見つかりません");
  return parent.id;
}

function recordAuditEvent(store, type, actorId, targetUserId, context = {}) {
  store.state.auditEvents.push({ id: id("audit"), type, at: now(), actorId, targetUserId, ...context });
  if (store.state.auditEvents.length > 10000) store.state.auditEvents.splice(0, store.state.auditEvents.length - 10000);
}

class Store {
  constructor({ dataDir, adminId, adminPassword, adminDisplayName }) {
    this.dataDir = dataDir;
    this.uploadDir = path.join(dataDir, "uploads");
    this.statePath = path.join(dataDir, "state.json");
    this.adminId = adminId;
    this.adminPassword = adminPassword;
    this.adminDisplayName = adminDisplayName;
    this.state = null;
    this.saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.uploadDir, { recursive: true, mode: 0o700 });
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      this.state = JSON.parse(raw);
      this.normalize();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = { version: 1, users: [], channels: [], messages: [], auditEvents: [] };
    }

    const hasAdmin = this.state.users.some((user) => user.role === "admin" && user.status === "approved");
    if (!hasAdmin) {
      this.state.users.push({
        id: id("usr"),
        loginId: this.adminId,
        displayName: this.adminDisplayName,
        passwordHash: hashPassword(this.adminPassword),
        role: "admin",
        status: "approved",
        mfaEnabled: false,
        createdAt: now()
      });
      await this.save();
    }
  }

  normalize() {
    if (!this.state || typeof this.state !== "object") this.state = { version: 1, users: [], channels: [], messages: [], auditEvents: [] };
    this.state.version = 1;
    this.state.users = Array.isArray(this.state.users) ? this.state.users : [];
    this.state.channels = Array.isArray(this.state.channels) ? this.state.channels : [];
    this.state.messages = Array.isArray(this.state.messages) ? this.state.messages : [];
    this.state.auditEvents = Array.isArray(this.state.auditEvents) ? this.state.auditEvents : [];
    for (const user of this.state.users) user.mfaEnabled = user.mfaEnabled === true;
    for (const message of this.state.messages) message.reactions = Array.isArray(message.reactions) ? message.reactions : [];
  }

  async save() {
    const write = this.saveQueue.catch(() => {}).then(async () => {
      const tempPath = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        const data = `${JSON.stringify(this.state, null, 2)}\n`;
        await fs.writeFile(tempPath, data, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tempPath, this.statePath);
        await fs.chmod(this.statePath, 0o600);
      } finally {
        await fs.rm(tempPath, { force: true }).catch(() => {});
      }
    });
    this.saveQueue = write.catch(() => {});
    return write;
  }

  findUserByLogin(loginId) {
    return this.state.users.find((user) => user.loginId === loginId);
  }

  findUser(userId) {
    return this.state.users.find((user) => user.id === userId);
  }

  approvedUsers() {
    return this.state.users.filter((user) => user.status === "approved");
  }

  findChannel(channelId) {
    return this.state.channels.find((channel) => channel.id === channelId);
  }
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rest.join("="));
    } catch {
      // Ignore malformed cookie values and treat the request as unauthenticated.
    }
  }
  return cookies;
}

async function readBody(request) {
  const contentLength = Number(request.headers["content-length"] || 0);
  if (contentLength > MAX_BODY_BYTES) throw httpError(413, "リクエストが大きすぎます");
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw httpError(413, "リクエストが大きすぎます");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON object required");
    return parsed;
  } catch {
    throw httpError(400, "JSON形式のリクエストが必要です");
  }
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function enforceSameOrigin(request) {
  if (String(request.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") throw httpError(403, "許可されていない送信元です");
  const origin = request.headers.origin;
  if (!origin) return;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    throw httpError(403, "許可されていない送信元です");
  }
  if (originUrl.host !== request.headers.host) throw httpError(403, "許可されていない送信元です");
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:"
};

function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  response.end(body);
}

function sendError(response, error) {
  const status = Number(error.status) || 500;
  sendJson(response, status, { error: status >= 500 ? "サーバーエラーが発生しました" : error.message });
}

function sessionCookie(token, maxAgeSeconds, secure) {
  return `session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function pruneSessions(sessions, currentTime = Date.now()) {
  for (const [token, session] of sessions) {
    if (!session || session.expiresAt <= currentTime) sessions.delete(token);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

function sessionUser(request, sessions, store) {
  const token = parseCookies(request.headers.cookie).session;
  const session = token && sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  const user = store.findUser(session.userId);
  if (!user || user.status !== "approved") {
    sessions.delete(token);
    return null;
  }
  if (session.credentialFingerprint !== credentialFingerprint(user.passwordHash)) {
    sessions.delete(token);
    return null;
  }
  if (user.role === "admin" && user.mfaEnabled === true && session.mfaComplete !== true) {
    sessions.delete(token);
    return null;
  }
  return user;
}

function requestSession(request, sessions) {
  const token = parseCookies(request.headers.cookie).session;
  return token ? { token, session: sessions.get(token) } : { token: "", session: null };
}

function checkLoginRateLimit(loginFailures, loginKey, currentTime) {
  for (const [key, failure] of loginFailures) {
    if (failure.windowUntil <= currentTime) loginFailures.delete(key);
  }
  if (loginFailures.size >= LOGIN_FAILURE_MAX_ENTRIES && !loginFailures.has(loginKey)) {
    loginFailures.delete(loginFailures.keys().next().value);
  }
  const previousFailures = loginFailures.get(loginKey);
  if (previousFailures && previousFailures.windowUntil > currentTime && previousFailures.count >= LOGIN_FAILURE_LIMIT) {
    throw httpError(429, "ログイン試行が多すぎます。しばらく待ってから再試行してください");
  }
  return previousFailures && previousFailures.windowUntil > currentTime ? previousFailures : { count: 0, windowUntil: currentTime + LOGIN_FAILURE_WINDOW_MS };
}

function recordLoginFailure(loginFailures, loginKey, currentTime) {
  const failures = checkLoginRateLimit(loginFailures, loginKey, currentTime);
  failures.count += 1;
  loginFailures.set(loginKey, failures);
}

function requireUser(request, sessions, store) {
  const user = sessionUser(request, sessions, store);
  if (!user) throw httpError(401, "ログインが必要です");
  return user;
}

function requireAdmin(request, sessions, store) {
  const user = requireUser(request, sessions, store);
  if (user.role !== "admin") throw httpError(403, "管理者権限が必要です");
  return user;
}

function requireChannelMember(channel, user) {
  if (!channel || !channel.memberIds.includes(user.id)) throw httpError(404, "チャンネルが見つかりません");
}

function channelView(channel, store) {
  return {
    id: channel.id,
    name: channel.name,
    createdAt: channel.createdAt,
    createdBy: channel.createdBy,
    members: channel.memberIds.map((memberId) => publicUser(store.findUser(memberId))).filter(Boolean)
  };
}

async function serveStatic(request, response) {
  const url = new URL(request.url, "http://localhost");
  let relative = decodeURIComponent(url.pathname);
  if (relative === "/") relative = "/index.html";
  const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);
  if (!filePath.startsWith(`${path.resolve(PUBLIC_DIR)}${path.sep}`)) throw httpError(403, "アクセスが拒否されました");
  try {
    const content = await fs.readFile(filePath);
    const type = path.extname(filePath) === ".html" ? "text/html; charset=utf-8" :
      path.extname(filePath) === ".js" ? "text/javascript; charset=utf-8" :
      path.extname(filePath) === ".css" ? "text/css; charset=utf-8" : "application/octet-stream";
    response.writeHead(200, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-cache" });
    response.end(content);
  } catch (error) {
    if (error.code === "ENOENT") throw httpError(404, "ファイルが見つかりません");
    throw error;
  }
}

export async function createApp(options = {}) {
  const store = new Store({
    dataDir: options.dataDir || process.env.DATA_DIR || path.join(ROOT_DIR, "..", "data"),
    adminId: options.adminId || process.env.ADMIN_ID || "admin",
    adminPassword: options.adminPassword || process.env.ADMIN_PASSWORD || "admin1234",
    adminDisplayName: options.adminDisplayName || process.env.ADMIN_DISPLAY_NAME || "システム管理者"
  });
  await store.init();
  const sessions = new Map();
  const loginFailures = new Map();
  const cookieSecure = options.cookieSecure === true || process.env.COOKIE_SECURE === "true";
  const configuredMaxActiveRequests = Number(options.maxActiveRequests ?? process.env.MAX_ACTIVE_REQUESTS);
  const maxActiveRequests = Number.isInteger(configuredMaxActiveRequests) && configuredMaxActiveRequests > 0 ? configuredMaxActiveRequests : DEFAULT_MAX_ACTIVE_REQUESTS;
  const configuredMaxUploadTotalBytes = Number(options.maxUploadTotalBytes ?? process.env.MAX_UPLOAD_TOTAL_BYTES);
  const maxUploadTotalBytes = Number.isSafeInteger(configuredMaxUploadTotalBytes) && configuredMaxUploadTotalBytes > 0 ? configuredMaxUploadTotalBytes : DEFAULT_MAX_UPLOAD_TOTAL_BYTES;
  let activeRequests = 0;

  async function route(request, response) {
    pruneSessions(sessions);
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;
    const method = request.method || "GET";

    if (method === "GET" && pathname === "/api/health") {
      return sendJson(response, 200, { status: "ok", service: "luna-note" });
    }

    if (!pathname.startsWith("/api/")) return serveStatic(request, response);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) enforceSameOrigin(request);

    if (method === "POST" && pathname === "/api/auth/register") {
      const body = await readBody(request);
      const loginId = cleanText(body.loginId, 64);
      const password = typeof body.password === "string" ? body.password : "";
      const displayName = cleanText(body.displayName, 100);
      if (!isValidLoginId(loginId)) throw httpError(400, "IDは空白を含まない3〜64文字で入力してください");
      if (password.length < 6 || password.length > MAX_PASSWORD_LENGTH) throw httpError(400, "パスワードは6〜1024文字で入力してください");
      if (!displayName) throw httpError(400, "表示名を入力してください");
      if (store.findUserByLogin(loginId)) throw httpError(409, "そのIDは既に登録されています");
      const user = { id: id("usr"), loginId, displayName, passwordHash: hashPassword(password), role: "user", status: "pending", createdAt: now() };
      store.state.users.push(user);
      recordAuditEvent(store, "user.registered", null, user.id);
      await store.save();
      return sendJson(response, 201, { user: publicUser(user), message: "登録申請を受け付けました。管理者の承認をお待ちください" });
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      const body = await readBody(request);
      const loginId = cleanText(body.loginId, 64);
      const password = typeof body.password === "string" ? body.password : "";
      const loginKey = `${request.socket?.remoteAddress || "unknown"}:${loginId}`;
      const currentTime = Date.now();
      try {
        checkLoginRateLimit(loginFailures, loginKey, currentTime);
      } catch (error) {
        recordAuditEvent(store, "auth.login_rate_limited", null, null);
        await store.save();
        throw error;
      }
      const user = store.findUserByLogin(loginId);
      if (password.length > MAX_PASSWORD_LENGTH || !user || !verifyPassword(password, user.passwordHash)) {
        recordLoginFailure(loginFailures, loginKey, currentTime);
        recordAuditEvent(store, "auth.login_failed", null, null);
        await store.save();
        throw httpError(401, "IDまたはパスワードが正しくありません");
      }
      if (user.status !== "approved") {
        recordAuditEvent(store, "auth.login_rejected", null, null);
        await store.save();
        throw httpError(403, user.status === "pending" ? "管理者の承認待ちです" : "このアカウントは利用できません");
      }
      let mfaKey = null;
      if (user.role === "admin") {
        mfaKey = deriveMfaKey(password);
        if (user.mfaEnabled === true) {
          const secret = decryptMfaSecret(user.mfaSecretEncrypted, mfaKey);
          if (!secret || !verifyTotp(secret, body.mfaCode, currentTime)) {
            recordLoginFailure(loginFailures, loginKey, currentTime);
            recordAuditEvent(store, "auth.login_failed", null, null);
            await store.save();
            throw httpError(401, "ID、パスワード、または認証コードが正しくありません");
          }
        }
      }
      loginFailures.delete(loginKey);
      const token = crypto.randomBytes(32).toString("base64url");
      sessions.set(token, { userId: user.id, credentialFingerprint: credentialFingerprint(user.passwordHash), createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS, mfaComplete: true, mfaKey });
      recordAuditEvent(store, "auth.login_success", user.id, user.id);
      await store.save();
      return sendJson(response, 200, { user: publicUser(user) }, { "set-cookie": sessionCookie(token, SESSION_TTL_MS / 1000, cookieSecure) });
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      const token = parseCookies(request.headers.cookie).session;
      const user = token ? sessionUser(request, sessions, store) : null;
      if (token) sessions.delete(token);
      if (user) {
        recordAuditEvent(store, "auth.logout", user.id, user.id);
        await store.save();
      }
      return sendJson(response, 200, { ok: true }, { "set-cookie": sessionCookie("", 0, cookieSecure) });
    }

    if (method === "POST" && pathname === "/api/auth/password") {
      const user = requireUser(request, sessions, store);
      const body = await readBody(request);
      const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
      const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
      const { session } = requestSession(request, sessions);
      if (newPassword.length < 6 || newPassword.length > MAX_PASSWORD_LENGTH) {
        throw httpError(400, "新しいパスワードは6〜1024文字で入力してください");
      }
      if ((session?.passwordChangeFailures || 0) >= PASSWORD_CHANGE_FAILURE_LIMIT) {
        recordAuditEvent(store, "password.change_rate_limited", user.id, user.id);
        await store.save();
        throw httpError(429, "パスワード変更の試行回数が多すぎます。再ログインしてから再試行してください");
      }
      if (currentPassword.length > MAX_PASSWORD_LENGTH || !verifyPassword(currentPassword, user.passwordHash)) {
        if (session) session.passwordChangeFailures = (session.passwordChangeFailures || 0) + 1;
        recordAuditEvent(store, "password.change_failed", user.id, user.id);
        await store.save();
        throw httpError(401, "現在のパスワードが正しくありません");
      }

      let mfaSecret = null;
      if (user.role === "admin" && user.mfaEnabled === true) {
        mfaSecret = decryptMfaSecret(user.mfaSecretEncrypted, deriveMfaKey(currentPassword));
        if (!mfaSecret || !verifyTotp(mfaSecret, body.mfaCode)) {
          if (session) session.passwordChangeFailures = (session.passwordChangeFailures || 0) + 1;
          recordAuditEvent(store, "password.change_failed", user.id, user.id);
          await store.save();
          throw httpError(401, "認証コードが正しくありません");
        }
      }

      if (verifyPassword(newPassword, user.passwordHash)) {
        recordAuditEvent(store, "password.change_failed", user.id, user.id);
        await store.save();
        throw httpError(400, "新しいパスワードは現在と異なるものを設定してください");
      }

      user.passwordHash = hashPassword(newPassword);
      if (mfaSecret) user.mfaSecretEncrypted = encryptMfaSecret(mfaSecret, deriveMfaKey(newPassword));
      if (session) delete session.passwordChangeFailures;
      recordAuditEvent(store, "password.changed", user.id, user.id);
      for (const [token, candidate] of sessions) {
        if (candidate.userId === user.id) sessions.delete(token);
      }
      await store.save();
      return sendJson(response, 200, { user: publicUser(user) }, { "set-cookie": sessionCookie("", 0, cookieSecure) });
    }

    if (method === "POST" && pathname === "/api/auth/mfa/setup/start") {
      const user = requireAdmin(request, sessions, store);
      if (user.mfaEnabled === true) throw httpError(409, "管理者MFAは既に有効です");
      const { session } = requestSession(request, sessions);
      if (!session || !session.mfaKey) throw httpError(401, "ログインし直してください");
      const secret = generateMfaSecret();
      session.mfaSetupSecret = secret;
      session.mfaSetupFailures = 0;
      const otpauthUri = mfaOtpAuthUri(user, secret);
      const qrSvg = await QRCode.toString(otpauthUri, {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 2,
        width: 240
      });
      recordAuditEvent(store, "mfa.setup_started", user.id, user.id);
      await store.save();
      return sendJson(response, 200, { secret, otpauthUri, qrSvg });
    }

    if (method === "POST" && pathname === "/api/auth/mfa/setup/confirm") {
      const user = requireAdmin(request, sessions, store);
      const body = await readBody(request);
      const { session } = requestSession(request, sessions);
      if (!session || !session.mfaKey || !session.mfaSetupSecret) throw httpError(400, "先にMFA設定を開始してください");
      if ((session.mfaSetupFailures || 0) >= MFA_SETUP_FAILURE_LIMIT) {
        delete session.mfaSetupSecret;
        delete session.mfaSetupFailures;
        recordAuditEvent(store, "mfa.setup_rate_limited", user.id, user.id);
        await store.save();
        throw httpError(429, "認証コードの試行回数が上限に達しました。MFA設定をやり直してください");
      }
      if (!verifyTotp(session.mfaSetupSecret, body.code)) {
        session.mfaSetupFailures = (session.mfaSetupFailures || 0) + 1;
        recordAuditEvent(store, "mfa.setup_failed", user.id, user.id);
        await store.save();
        throw httpError(400, "認証コードが正しくありません");
      }
      user.mfaSecretEncrypted = encryptMfaSecret(session.mfaSetupSecret, session.mfaKey);
      user.mfaEnabled = true;
      recordAuditEvent(store, "mfa.enabled", user.id, user.id);
      delete session.mfaSetupSecret;
      delete session.mfaSetupFailures;
      session.mfaComplete = true;
      for (const [token, candidate] of sessions) {
        if (candidate.userId === user.id && candidate !== session) sessions.delete(token);
      }
      await store.save();
      return sendJson(response, 200, { user: publicUser(user) });
    }

    if (method === "GET" && pathname === "/api/me") {
      const user = sessionUser(request, sessions, store);
      return sendJson(response, 200, { user: user ? publicUser(user) : null });
    }

    if (method === "GET" && pathname === "/api/users") {
      requireUser(request, sessions, store);
      return sendJson(response, 200, { users: store.approvedUsers().map(publicUser) });
    }

    if (method === "GET" && pathname === "/api/channels") {
      const user = requireUser(request, sessions, store);
      const channels = user.role === "admin" ? store.state.channels : store.state.channels.filter((channel) => channel.memberIds.includes(user.id));
      return sendJson(response, 200, { channels: channels.map((channel) => channelView(channel, store)) });
    }

    const messageEditMatch = pathname.match(/^\/api\/channels\/([^/]+)\/messages\/([^/]+)$/);
    if (method === "PATCH" && messageEditMatch) {
      const [, channelId, messageId] = messageEditMatch;
      const user = requireUser(request, sessions, store);
      const channel = store.findChannel(channelId);
      requireChannelMember(channel, user);
      const message = store.state.messages.find((item) => item.id === messageId && item.channelId === channelId);
      if (!message) throw httpError(404, "メッセージが見つかりません");
      if (message.authorId !== user.id) throw httpError(403, "投稿者本人だけが編集できます");
      if (message.attachment) throw httpError(400, "添付ファイルだけのメッセージは編集できません");
      const body = await readBody(request);
      const text = cleanText(body.text, 5000);
      if (!text) throw httpError(400, "メッセージを入力してください");
      message.text = text;
      message.updatedAt = now();
      await store.save();
      return sendJson(response, 200, { message: publicMessage(message, store.state.users, user.id, store.state.messages) });
    }

    const reactionMatch = pathname.match(/^\/api\/channels\/([^/]+)\/messages\/([^/]+)\/reactions$/);
    if ((method === "POST" || method === "DELETE") && reactionMatch) {
      const [, channelId, messageId] = reactionMatch;
      const user = requireUser(request, sessions, store);
      const channel = store.findChannel(channelId);
      requireChannelMember(channel, user);
      const message = store.state.messages.find((item) => item.id === messageId && item.channelId === channelId);
      if (!message) throw httpError(404, "メッセージが見つかりません");
      const body = await readBody(request);
      const emoji = cleanText(body.emoji, 8);
      if (!REACTION_EMOJIS.includes(emoji)) throw httpError(400, "使用できない絵文字です");
      message.reactions = Array.isArray(message.reactions) ? message.reactions : [];
      if (method === "POST" && !message.reactions.some((reaction) => reaction.emoji === emoji && reaction.userId === user.id)) {
        message.reactions.push({ emoji, userId: user.id, createdAt: now() });
      }
      if (method === "DELETE") message.reactions = message.reactions.filter((reaction) => !(reaction.emoji === emoji && reaction.userId === user.id));
      await store.save();
      return sendJson(response, 200, { message: publicMessage(message, store.state.users, user.id, store.state.messages) });
    }

    const channelMatch = pathname.match(/^\/api\/channels\/([^/]+)(?:\/(messages|members|files))?$/);
    if (method === "POST" && pathname === "/api/channels") {
      const user = requireUser(request, sessions, store);
      const body = await readBody(request);
      const name = cleanText(body.name, 100) || "新しいチャンネル";
      const requestedMembers = Array.isArray(body.memberIds) ? body.memberIds.filter((value) => typeof value === "string") : [];
      const memberIds = [...new Set([user.id, ...requestedMembers])];
      if (memberIds.some((memberId) => !store.findUser(memberId) || store.findUser(memberId).status !== "approved")) throw httpError(400, "承認済みユーザーだけを招待できます");
      const channel = { id: id("chn"), name, memberIds, createdBy: user.id, createdAt: now() };
      store.state.channels.push(channel);
      await store.save();
      return sendJson(response, 201, { channel: channelView(channel, store) });
    }

    const memberRemoveMatch = pathname.match(/^\/api\/channels\/([^/]+)\/members\/([^/]+)$/);
    if (method === "DELETE" && memberRemoveMatch) {
      const [, channelId, memberId] = memberRemoveMatch;
      const actor = requireUser(request, sessions, store);
      const channel = store.findChannel(channelId);
      if (!channel) throw httpError(404, "チャンネルが見つかりません");
      if (actor.role !== "admin" && channel.createdBy !== actor.id) throw httpError(403, "チャンネル作成者または管理者だけがメンバーを削除できます");
      if (channel.createdBy === memberId) throw httpError(400, "チャンネル作成者は削除できません");
      if (!channel.memberIds.includes(memberId)) throw httpError(404, "メンバーが見つかりません");
      channel.memberIds = channel.memberIds.filter((id) => id !== memberId);
      recordAuditEvent(store, "channel.member_removed", actor.id, memberId, { channelId: channel.id, channelName: channel.name });
      await store.save();
      return sendJson(response, 200, { channel: channelView(channel, store) });
    }

    if (channelMatch) {
      const [, channelId, action] = channelMatch;
      const user = requireUser(request, sessions, store);
      const channel = store.findChannel(channelId);
      const adminMemberManagement = user.role === "admin" && method === "POST" && action === "members";
      const creatorMemberManagement = channel?.createdBy === user.id && method === "POST" && action === "members";
      if (!adminMemberManagement && !creatorMemberManagement) requireChannelMember(channel, user);

      if (method === "GET" && !action) return sendJson(response, 200, { channel: channelView(channel, store) });

      if (method === "GET" && action === "messages") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 200);
        const messages = store.state.messages.filter((message) => message.channelId === channel.id).slice(-limit).map((message) => publicMessage(message, store.state.users, user.id, store.state.messages));
        return sendJson(response, 200, { messages });
      }

      if (method === "POST" && action === "messages") {
        const body = await readBody(request);
        const text = cleanText(body.text, 5000);
        if (!text) throw httpError(400, "メッセージを入力してください");
        const message = { id: id("msg"), channelId: channel.id, authorId: user.id, text, createdAt: now(), replyToMessageId: resolveReplyToMessage(body, channel, store), reactions: [] };
        store.state.messages.push(message);
        await store.save();
        return sendJson(response, 201, { message: publicMessage(message, store.state.users, user.id, store.state.messages) });
      }

      if (method === "POST" && action === "members") {
        const body = await readBody(request);
        const member = store.findUser(body.userId);
        if (!member || member.status !== "approved") throw httpError(400, "承認済みユーザーだけを招待できます");
        if (!channel.memberIds.includes(member.id)) {
          channel.memberIds.push(member.id);
          recordAuditEvent(store, "channel.member_added", user.id, member.id, { channelId: channel.id, channelName: channel.name });
          await store.save();
        }
        return sendJson(response, 200, { channel: channelView(channel, store) });
      }

      if (method === "POST" && action === "files") {
        const body = await readBody(request);
        const filename = path.basename(cleanText(body.filename, 255));
        const data = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
        if (!filename || !data) throw httpError(400, "ファイルを指定してください");
        const buffer = Buffer.from(data, "base64");
        if (!buffer.length || buffer.length > MAX_FILE_BYTES) throw httpError(413, "ファイルサイズは20MB以下にしてください");
        if (storedAttachmentBytes(store.state.messages) + buffer.length > maxUploadTotalBytes) throw httpError(413, "添付ファイルの保存領域が上限に達しています");
        const replyToMessageId = resolveReplyToMessage(body, channel, store);
        let mimeType = detectAttachmentMimeType(buffer);
        if (mimeType === "application/octet-stream" && /\.md$/i.test(filename) && looksLikeUtf8Text(buffer)) mimeType = "text/markdown";
        const fileId = id("file");
        const filePath = path.join(store.uploadDir, fileId);
        await fs.writeFile(filePath, buffer, { mode: 0o600, flag: "wx" });
        const message = { id: id("msg"), channelId: channel.id, authorId: user.id, text: "", createdAt: now(), replyToMessageId, attachment: { id: fileId, filename, mimeType, size: buffer.length } };
        store.state.messages.push(message);
        try {
          await store.save();
        } catch (error) {
          await fs.rm(filePath, { force: true });
          throw error;
        }
        return sendJson(response, 201, { message: publicMessage(message, store.state.users, user.id, store.state.messages) });
      }
    }

    const markdownMatch = pathname.match(/^\/api\/files\/([^/]+)\/markdown$/);
    if (method === "GET" && markdownMatch) {
      const user = requireUser(request, sessions, store);
      const message = store.state.messages.find((item) => item.attachment?.id === markdownMatch[1]);
      const channel = message && store.findChannel(message.channelId);
      requireChannelMember(channel, user);
      const attachment = message.attachment;
      if (!isMarkdownAttachment(attachment)) throw httpError(415, "Markdownファイルではありません");
      const filePath = path.join(store.uploadDir, attachment.id);
      const stats = await fs.lstat(filePath);
      if (!stats.isFile()) throw httpError(404, "ファイルが見つかりません");
      if (stats.size > MAX_MARKDOWN_PREVIEW_BYTES) throw httpError(413, "Markdownプレビューは1MB以下にしてください");
      const source = await fs.readFile(filePath, "utf8");
      return sendJson(response, 200, { html: markdownRenderer.render(source) });
    }

    const fileMatch = pathname.match(/^\/api\/files\/([^/]+)$/);
    if (method === "GET" && fileMatch) {
      const user = requireUser(request, sessions, store);
      const message = store.state.messages.find((item) => item.attachment?.id === fileMatch[1]);
      const channel = message && store.findChannel(message.channelId);
      requireChannelMember(channel, user);
      const attachment = message.attachment;
      const filePath = path.join(store.uploadDir, attachment.id);
      const stats = await fs.lstat(filePath);
      if (!stats.isFile()) throw httpError(404, "ファイルが見つかりません");
      const content = await fs.readFile(filePath);
      const mimeType = detectAttachmentMimeType(content);
      const safeFilename = attachment.filename.replace(/[\r\n"\\]/g, "_");
      const asciiFilename = safeFilename.replace(/[^\x20-\x7e]/g, "_") || "download";
      const disposition = INLINE_ATTACHMENT_TYPES.has(mimeType) ? "inline" : "attachment";
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": mimeType,
        "content-length": content.length,
        "content-disposition": `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`,
        "cache-control": "private, no-store"
      });
      return response.end(content);
    }

    if (method === "GET" && pathname === "/api/admin/users") {
      requireAdmin(request, sessions, store);
      return sendJson(response, 200, {
        users: store.state.users.map(publicUser),
        auditEvents: store.state.auditEvents.slice(-200).map((event) => publicAuditEvent(event, store.state.users))
      });
    }

    const adminMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/(approve|reject)$/);
    if (method === "POST" && adminMatch) {
      const actor = requireAdmin(request, sessions, store);
      const [, userId, decision] = adminMatch;
      const target = store.findUser(userId);
      if (!target) throw httpError(404, "ユーザーが見つかりません");
      if (target.role === "admin" && decision === "reject") throw httpError(400, "管理者アカウントは却下できません");
      target.status = decision === "approve" ? "approved" : "rejected";
      target.statusChangedAt = now();
      target.statusChangedBy = actor.id;
      recordAuditEvent(store, `user.${decision}`, actor.id, target.id);
      await store.save();
      return sendJson(response, 200, { user: publicUser(target) });
    }

    throw httpError(404, "エンドポイントが見つかりません");
  }

  const server = http.createServer((request, response) => {
    if (activeRequests >= maxActiveRequests) {
      return sendJson(response, 503, { error: "サーバーが混雑しています。しばらく待ってから再試行してください" }, { "retry-after": "1" });
    }
    activeRequests += 1;
    route(request, response).catch((error) => {
      if (!response.headersSent) sendError(response, error);
      else response.destroy(error);
    }).finally(() => {
      activeRequests -= 1;
    });
  });
  server.store = store;
  server.sessions = sessions;
  server.maxActiveRequests = maxActiveRequests;
  return server;
}
