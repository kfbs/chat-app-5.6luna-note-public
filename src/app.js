import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT_DIR, "..", "public");
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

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

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function isValidLoginId(value) {
  return /^[^\s]{3,64}$/.test(value);
}

function publicUser(user) {
  return {
    id: user.id,
    loginId: user.loginId,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt
  };
}

function publicMessage(message, users) {
  const author = users.find((user) => user.id === message.authorId);
  return {
    id: message.id,
    channelId: message.channelId,
    author: author ? publicUser(author) : { id: message.authorId, displayName: "不明なユーザー" },
    text: message.text,
    attachment: message.attachment || null,
    createdAt: message.createdAt
  };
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
  }

  async init() {
    await fs.mkdir(this.uploadDir, { recursive: true, mode: 0o700 });
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      this.state = JSON.parse(raw);
      this.normalize();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = { version: 1, users: [], channels: [], messages: [] };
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
        createdAt: now()
      });
      await this.save();
    }
  }

  normalize() {
    if (!this.state || typeof this.state !== "object") this.state = { version: 1, users: [], channels: [], messages: [] };
    this.state.version = 1;
    this.state.users = Array.isArray(this.state.users) ? this.state.users : [];
    this.state.channels = Array.isArray(this.state.channels) ? this.state.channels : [];
    this.state.messages = Array.isArray(this.state.messages) ? this.state.messages : [];
  }

  async save() {
    const tempPath = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const data = `${JSON.stringify(this.state, null, 2)}\n`;
    await fs.writeFile(tempPath, data, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, this.statePath);
    await fs.chmod(this.statePath, 0o600);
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
    if (key) cookies[key] = decodeURIComponent(rest.join("="));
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
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw httpError(400, "JSON形式のリクエストが必要です");
  }
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(body);
}

function sendError(response, error) {
  const status = Number(error.status) || 500;
  sendJson(response, status, { error: status >= 500 ? "サーバーエラーが発生しました" : error.message });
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
  return user;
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
    response.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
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

  async function route(request, response) {
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;
    const method = request.method || "GET";

    if (method === "GET" && pathname === "/api/health") {
      return sendJson(response, 200, { status: "ok", service: "luna-note" });
    }

    if (!pathname.startsWith("/api/")) return serveStatic(request, response);

    if (method === "POST" && pathname === "/api/auth/register") {
      const body = await readBody(request);
      const loginId = cleanText(body.loginId, 64);
      const password = typeof body.password === "string" ? body.password : "";
      const displayName = cleanText(body.displayName, 100);
      if (!isValidLoginId(loginId)) throw httpError(400, "IDは空白を含まない3〜64文字で入力してください");
      if (password.length < 6) throw httpError(400, "パスワードは6文字以上で入力してください");
      if (!displayName) throw httpError(400, "表示名を入力してください");
      if (store.findUserByLogin(loginId)) throw httpError(409, "そのIDは既に登録されています");
      const user = { id: id("usr"), loginId, displayName, passwordHash: hashPassword(password), role: "user", status: "pending", createdAt: now() };
      store.state.users.push(user);
      await store.save();
      return sendJson(response, 201, { user: publicUser(user), message: "登録申請を受け付けました。管理者の承認をお待ちください" });
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      const body = await readBody(request);
      const loginId = cleanText(body.loginId, 64);
      const password = typeof body.password === "string" ? body.password : "";
      const user = store.findUserByLogin(loginId);
      if (!user || !verifyPassword(password, user.passwordHash)) throw httpError(401, "IDまたはパスワードが正しくありません");
      if (user.status !== "approved") throw httpError(403, user.status === "pending" ? "管理者の承認待ちです" : "このアカウントは利用できません");
      const token = crypto.randomBytes(32).toString("base64url");
      sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
      return sendJson(response, 200, { user: publicUser(user) }, { "set-cookie": `session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}` });
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      const token = parseCookies(request.headers.cookie).session;
      if (token) sessions.delete(token);
      return sendJson(response, 200, { ok: true }, { "set-cookie": "session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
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
      await store.save();
      return sendJson(response, 200, { channel: channelView(channel, store) });
    }

    if (channelMatch) {
      const [, channelId, action] = channelMatch;
      const user = requireUser(request, sessions, store);
      const channel = store.findChannel(channelId);
      const adminMemberManagement = user.role === "admin" && method === "POST" && action === "members";
      if (!adminMemberManagement) requireChannelMember(channel, user);

      if (method === "GET" && !action) return sendJson(response, 200, { channel: channelView(channel, store) });

      if (method === "GET" && action === "messages") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 200);
        const messages = store.state.messages.filter((message) => message.channelId === channel.id).slice(-limit).map((message) => publicMessage(message, store.state.users));
        return sendJson(response, 200, { messages });
      }

      if (method === "POST" && action === "messages") {
        const body = await readBody(request);
        const text = cleanText(body.text, 5000);
        if (!text) throw httpError(400, "メッセージを入力してください");
        const message = { id: id("msg"), channelId: channel.id, authorId: user.id, text, createdAt: now() };
        store.state.messages.push(message);
        await store.save();
        return sendJson(response, 201, { message: publicMessage(message, store.state.users) });
      }

      if (method === "POST" && action === "members") {
        const body = await readBody(request);
        const member = store.findUser(body.userId);
        if (!member || member.status !== "approved") throw httpError(400, "承認済みユーザーだけを招待できます");
        if (!channel.memberIds.includes(member.id)) {
          channel.memberIds.push(member.id);
          await store.save();
        }
        return sendJson(response, 200, { channel: channelView(channel, store) });
      }

      if (method === "POST" && action === "files") {
        const body = await readBody(request);
        const filename = path.basename(cleanText(body.filename, 255));
        const mimeType = cleanText(body.mimeType, 200) || "application/octet-stream";
        const data = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
        if (!filename || !data) throw httpError(400, "ファイルを指定してください");
        const buffer = Buffer.from(data, "base64");
        if (!buffer.length || buffer.length > MAX_FILE_BYTES) throw httpError(413, "ファイルサイズは20MB以下にしてください");
        const fileId = id("file");
        const filePath = path.join(store.uploadDir, fileId);
        await fs.writeFile(filePath, buffer, { mode: 0o600, flag: "wx" });
        const message = { id: id("msg"), channelId: channel.id, authorId: user.id, text: "", createdAt: now(), attachment: { id: fileId, filename, mimeType, size: buffer.length } };
        store.state.messages.push(message);
        try {
          await store.save();
        } catch (error) {
          await fs.rm(filePath, { force: true });
          throw error;
        }
        return sendJson(response, 201, { message: publicMessage(message, store.state.users) });
      }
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
      const safeFilename = attachment.filename.replace(/[\r\n"\\]/g, "_");
      const asciiFilename = safeFilename.replace(/[^\x20-\x7e]/g, "_") || "download";
      response.writeHead(200, {
        "content-type": attachment.mimeType,
        "content-length": content.length,
        "content-disposition": `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`,
        "cache-control": "private, no-store"
      });
      return response.end(content);
    }

    if (method === "GET" && pathname === "/api/admin/users") {
      requireAdmin(request, sessions, store);
      return sendJson(response, 200, { users: store.state.users.map(publicUser) });
    }

    const adminMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/(approve|reject)$/);
    if (method === "POST" && adminMatch) {
      requireAdmin(request, sessions, store);
      const [, userId, decision] = adminMatch;
      const target = store.findUser(userId);
      if (!target) throw httpError(404, "ユーザーが見つかりません");
      if (target.role === "admin" && decision === "reject") throw httpError(400, "管理者アカウントは却下できません");
      target.status = decision === "approve" ? "approved" : "rejected";
      await store.save();
      return sendJson(response, 200, { user: publicUser(target) });
    }

    throw httpError(404, "エンドポイントが見つかりません");
  }

  const server = http.createServer((request, response) => {
    route(request, response).catch((error) => {
      if (!response.headersSent) sendError(response, error);
      else response.destroy(error);
    });
  });
  server.store = store;
  server.sessions = sessions;
  return server;
}
