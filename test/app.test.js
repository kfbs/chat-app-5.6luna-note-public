import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";

const TEST_ROOT = path.dirname(fileURLToPath(import.meta.url));
let server;
let baseUrl;
let dataDir;
let adminCookie;
let userCookie;
let userId;
let channelId;
let fileId;
let messageId;
let secondUserCookie;
let secondUserId;

async function request(url, options = {}) {
  const response = await fetch(`${baseUrl}${url}`, {
    ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) }
  });
  const json = response.headers.get("content-type")?.includes("application/json") ? await response.json().catch(() => null) : null;
  return { response, json };
}

function decodeBase32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of value.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  return Buffer.from(bytes);
}

function currentTotp(secret) {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", decodeBase32(secret)).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String((code >>> 0) % 1_000_000).padStart(6, "0");
}

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "luna-note-test-"));
  server = await createApp({ dataDir, adminId: "admin", adminPassword: "admin-pass", adminDisplayName: "管理者" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(dataDir, { recursive: true, force: true });
});

test("health endpoint is available", async () => {
  const { response, json } = await request("/api/health");
  assert.equal(response.status, 200);
  assert.equal(json.status, "ok");
  const page = await request("/");
  assert.equal(page.response.status, 200);
  assert.equal(page.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.response.headers.get("x-frame-options"), "DENY");
  assert.equal(page.response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.match(page.response.headers.get("permissions-policy"), /camera=\(\)/);
  assert.match(page.response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.response.headers.get("content-security-policy"), /form-action 'self'/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  server.sessions.set("expired-session", { expiresAt: Date.now() - 1 });
  await request("/api/health");
  assert.equal(server.sessions.has("expired-session"), false);
});

test("malformed session cookies are ignored instead of causing a server error", async () => {
  const result = await request("/api/me", { headers: { cookie: "session=%ZZ" } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user, null);
});

test("non-object JSON request bodies return a client error instead of a server error", async () => {
  let result = await request("/api/auth/register", { method: "POST", body: "null" });
  assert.equal(result.response.status, 400);
  result = await request("/api/auth/register", { method: "POST", body: "[]" });
  assert.equal(result.response.status, 400);
});

test("password length is bounded before expensive password hashing", async () => {
  const longPassword = "x".repeat(1025);
  let result = await request("/api/auth/register", { method: "POST", body: JSON.stringify({ loginId: "long-password-user", displayName: "長いパスワード", password: longPassword }) });
  assert.equal(result.response.status, 400);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: longPassword }) });
  assert.equal(result.response.status, 401);
});

test("admin can login and a new account starts pending", async () => {
  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  adminCookie = result.response.headers.get("set-cookie").split(";")[0];

  result = await request("/api/auth/register", { method: "POST", body: JSON.stringify({ loginId: "staff01", displayName: "職員01", password: "staff-pass", role: "admin" }) });
  assert.equal(result.response.status, 201);
  userId = result.json.user.id;
  assert.equal(result.json.user.role, "user");
  const registrationAudit = server.store.state.auditEvents.findLast((event) => event.type === "user.registered");
  assert.ok(registrationAudit);
  assert.equal(registrationAudit.actorId, null);
  assert.equal(registrationAudit.targetUserId, userId);
  assert.deepEqual(Object.keys(registrationAudit).sort(), ["actorId", "at", "id", "targetUserId", "type"].sort());

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff01", password: "staff-pass" }) });
  assert.equal(result.response.status, 403);
});

test("login security audit omits credentials and network identifiers", async () => {
  const result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "wrong-secret", mfaCode: "123456" }) });
  assert.equal(result.response.status, 401);
  const audit = server.store.state.auditEvents.findLast((event) => event.type === "auth.login_failed");
  assert.ok(audit);
  assert.equal(audit.actorId, null);
  assert.equal(audit.targetUserId, null);
  assert.deepEqual(Object.keys(audit).sort(), ["actorId", "at", "id", "targetUserId", "type"].sort());
  assert.doesNotMatch(JSON.stringify(audit), /wrong-secret|admin|123456|127\.0\.0\.1/);
});

test("successful login is recorded without credentials or network identifiers", async () => {
  const result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  const admin = server.store.findUserByLogin("admin");
  const audit = server.store.state.auditEvents.findLast((event) => event.type === "auth.login_success");
  assert.ok(audit);
  assert.equal(audit.actorId, admin.id);
  assert.equal(audit.targetUserId, admin.id);
  assert.deepEqual(Object.keys(audit).sort(), ["actorId", "at", "id", "targetUserId", "type"].sort());
  assert.doesNotMatch(JSON.stringify(audit), /admin-pass|127\.0\.0\.1/);
});

test("admin audit API exposes only allowlisted fields", async () => {
  const auditId = "audit-secret-field-test";
  server.store.state.auditEvents.push({
    id: auditId,
    type: "auth.login_success",
    at: new Date().toISOString(),
    actorId: server.store.findUserByLogin("admin").id,
    targetUserId: server.store.findUserByLogin("admin").id,
    password: "must-not-be-returned",
    sessionToken: "must-not-be-returned",
    ipAddress: "192.0.2.1",
    internalNote: "must-not-be-returned"
  });
  const result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  const audit = result.json.auditEvents.find((event) => event.id === auditId);
  assert.ok(audit);
  assert.deepEqual(Object.keys(audit).sort(), ["actor", "at", "channelId", "channelName", "id", "target", "type"].sort());
  assert.doesNotMatch(JSON.stringify(audit), /must-not-be-returned|192\.0\.2\.1/);
});

test("admin approves the account and user can login", async () => {
  let result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.users.some((user) => user.id === userId && user.status === "pending"), true);

  result = await request(`/api/admin/users/${userId}/approve`, { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user.status, "approved");
  assert.equal(result.json.user.statusChangedBy, server.store.findUserByLogin("admin").id);
  assert.equal(typeof result.json.user.statusChangedAt, "string");
  assert.equal(result.json.user.role, "user");
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.auditEvents.some((event) => event.type === "user.approve" && event.target.id === userId && event.actor.id === server.store.findUserByLogin("admin").id), true);

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff01", password: "staff-pass" }) });
  assert.equal(result.response.status, 200);
  userCookie = result.response.headers.get("set-cookie").split(";")[0];
});

test("user can create a channel, add a member, and exchange messages", async () => {
  let result = await request("/api/channels", { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ name: "夜勤連絡", memberIds: [] }) });
  assert.equal(result.response.status, 201);
  channelId = result.json.channel.id;
  assert.equal(result.json.channel.members.length, 1);

  result = await request(`/api/channels/${channelId}/messages`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ text: "引き継ぎです" }) });
  assert.equal(result.response.status, 201);
  messageId = result.json.message.id;
  assert.deepEqual(result.json.message.reactions, []);
  result = await request(`/api/channels/${channelId}/messages/${messageId}`, { method: "PATCH", headers: { cookie: userCookie }, body: JSON.stringify({ text: "編集済みです" }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.message.text, "編集済みです");
  assert.equal(typeof result.json.message.updatedAt, "string");
  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.messages[0].text, "編集済みです");

  result = await request(`/api/channels/${channelId}/messages`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ text: "返信です", replyToMessageId: messageId }) });
  assert.equal(result.response.status, 201);
  assert.equal(result.json.message.replyTo.id, messageId);
  assert.equal(result.json.message.replyTo.author.id, userId);
  assert.equal(result.json.message.replyTo.text, "編集済みです");

  result = await request(`/api/channels/${channelId}/messages`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ text: "不正な返信", replyToMessageId: "missing-message" }) });
  assert.equal(result.response.status, 400);
});

test("binary attachment can be shared and downloaded by a member", async () => {
  const payload = Buffer.from([0, 1, 2, 250, 255]).toString("base64");
  let result = await request(`/api/channels/${channelId}/files`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ filename: "検査データ.bin", mimeType: "application/octet-stream", dataBase64: payload }) });
  assert.equal(result.response.status, 201);
  fileId = result.json.message.attachment.id;
  result = await request(`/api/files/${fileId}`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.deepEqual(Buffer.from(await result.response.arrayBuffer()), Buffer.from([0, 1, 2, 250, 255]));
  assert.match(result.response.headers.get("content-disposition"), /^attachment;/);
});

test("safe image attachments are displayed inline and MIME is detected server-side", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  let result = await request(`/api/channels/${channelId}/files`, {
    method: "POST",
    headers: { cookie: userCookie },
    body: JSON.stringify({ filename: "検査画像.png", mimeType: "text/html", dataBase64: png.toString("base64") })
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.json.message.attachment.mimeType, "image/png");
  const imageId = result.json.message.attachment.id;
  result = await request(`/api/files/${imageId}`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get("content-type"), "image/png");
  assert.match(result.response.headers.get("content-disposition"), /^inline;/);
});

test("Markdown attachments are rendered safely and remain protected by channel membership", async () => {
  const markdown = Buffer.from("# 連絡\n\n<script>alert('xss')</script>\n\n[危険なリンク](javascript:alert('xss'))\n\n![外部画像](https://example.com/image.png)\n\n**安全な本文**", "utf8");
  let result = await request(`/api/channels/${channelId}/files`, {
    method: "POST",
    headers: { cookie: userCookie },
    body: JSON.stringify({ filename: "連絡.md", mimeType: "text/html", dataBase64: markdown.toString("base64") })
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.json.message.attachment.mimeType, "text/markdown");
  const markdownId = result.json.message.attachment.id;
  result = await request(`/api/files/${markdownId}/markdown`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.match(result.json.html, /<h1>連絡<\/h1>/);
  assert.match(result.json.html, /安全な本文/);
  assert.doesNotMatch(result.json.html, /<script\b|<img\b|href=["']javascript:/i);
  result = await request(`/api/files/${markdownId}/markdown`, { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 404);
});

test("non-members cannot read channel history or files", async () => {
  let result = await request("/api/auth/register", { method: "POST", body: JSON.stringify({ loginId: "staff02", displayName: "職員02", password: "staff-pass" }) });
  assert.equal(result.response.status, 201);
  secondUserId = result.json.user.id;
  result = await request(`/api/admin/users/${secondUserId}/approve`, { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff02", password: "staff-pass" }) });
  assert.equal(result.response.status, 200);
  secondUserCookie = result.response.headers.get("set-cookie").split(";")[0];

  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 404);
  result = await request(`/api/channels/${channelId}/messages/${messageId}`, { method: "PATCH", headers: { cookie: secondUserCookie }, body: JSON.stringify({ text: "不正編集" }) });
  assert.equal(result.response.status, 404);
  result = await request(`/api/files/${fileId}`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 404);
});

test("user can change password and the previous session is invalidated", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const failed = await request("/api/auth/password", {
      method: "POST",
      headers: { cookie: secondUserCookie },
      body: JSON.stringify({ currentPassword: "wrong-current-password", newPassword: "staff-pass-2" })
    });
    assert.equal(failed.response.status, 401);
  }
  let result = await request("/api/auth/password", {
    method: "POST",
    headers: { cookie: secondUserCookie },
    body: JSON.stringify({ currentPassword: "wrong-current-password", newPassword: "staff-pass-2" })
  });
  assert.equal(result.response.status, 429);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff02", password: "staff-pass" }) });
  assert.equal(result.response.status, 200);
  secondUserCookie = result.response.headers.get("set-cookie").split(";")[0];

  result = await request("/api/auth/password", {
    method: "POST",
    headers: { cookie: secondUserCookie },
    body: JSON.stringify({ currentPassword: "staff-pass", newPassword: "staff-pass-2" })
  });
  assert.equal(result.response.status, 200);
  assert.match(result.response.headers.get("set-cookie"), /Max-Age=0/);

  result = await request("/api/me", { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user, null);

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff02", password: "staff-pass" }) });
  assert.equal(result.response.status, 401);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff02", password: "staff-pass-2" }) });
  assert.equal(result.response.status, 200);
  secondUserCookie = result.response.headers.get("set-cookie").split(";")[0];
});

test("a channel creator can invite another approved user", async () => {
  let channelResult = await request(`/api/channels/${channelId}`, { headers: { cookie: userCookie } });
  assert.equal(channelResult.response.status, 200);
  assert.equal(channelResult.json.channel.createdBy, userId);
  let result = await request(`/api/channels/${channelId}/members`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ userId: secondUserId }) });
  assert.equal(result.response.status, 200);
  const audit = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(audit.json.auditEvents.some((event) => event.type === "channel.member_added" && event.target.id === secondUserId && event.channelId === channelId), true);
  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.messages[0].text, "編集済みです");
});

test("channel members can add and remove emoji reactions without duplicates", async () => {
  let result = await request(`/api/channels/${channelId}/messages/${messageId}/reactions`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ emoji: "👍" }) });
  assert.equal(result.response.status, 200);
  result = await request(`/api/channels/${channelId}/messages/${messageId}/reactions`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ emoji: "👍" }) });
  assert.equal(result.response.status, 200);
  result = await request(`/api/channels/${channelId}/messages/${messageId}/reactions`, { method: "POST", headers: { cookie: secondUserCookie }, body: JSON.stringify({ emoji: "👍" }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.message.reactions.find((reaction) => reaction.emoji === "👍").count, 2);
  result = await request(`/api/channels/${channelId}/messages/${messageId}/reactions`, { method: "DELETE", headers: { cookie: secondUserCookie }, body: JSON.stringify({ emoji: "👍" }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.message.reactions.find((reaction) => reaction.emoji === "👍").count, 1);
});

test("admin and channel creator can remove members", async () => {
  let result = await request("/api/channels", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channels.some((channel) => channel.id === channelId), true);

  result = await request(`/api/channels/${channelId}/members/${secondUserId}`, { method: "DELETE", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channel.members.some((member) => member.id === secondUserId), false);
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.json.auditEvents.some((event) => event.type === "channel.member_removed" && event.target.id === secondUserId && event.channelId === channelId), true);

  result = await request(`/api/channels/${channelId}/members`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ userId: secondUserId }) });
  assert.equal(result.response.status, 200);
  result = await request(`/api/channels/${channelId}/members/${secondUserId}`, { method: "DELETE", headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 404);

  result = await request(`/api/channels/${channelId}/members/${userId}`, { method: "DELETE", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 400);
});

test("admin can invite an approved user without joining the channel", async () => {
  const result = await request(`/api/channels/${channelId}/members`, { method: "POST", headers: { cookie: adminCookie }, body: JSON.stringify({ userId: secondUserId }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channel.members.some((member) => member.id === secondUserId), true);

  const history = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: adminCookie } });
  assert.equal(history.response.status, 404);
});

test("admin routes are protected and rejected accounts cannot login", async () => {
  let result = await request("/api/admin/users", { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 403);

  result = await request("/api/auth/register", { method: "POST", body: JSON.stringify({ loginId: "staff03", displayName: "職員03", password: "staff-pass" }) });
  assert.equal(result.response.status, 201);
  const rejectedUserId = result.json.user.id;
  result = await request(`/api/admin/users/${rejectedUserId}/reject`, { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user.status, "rejected");

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff03", password: "staff-pass" }) });
  assert.equal(result.response.status, 403);
});

test("state survives a server restart and logout invalidates the session", async () => {
  await new Promise((resolve) => server.close(resolve));
  server = await createApp({ dataDir, adminId: "admin", adminPassword: "admin-pass", adminDisplayName: "管理者" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const persistedState = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(persistedState.auditEvents.some((event) => event.type === "user.approve"), true);

  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff01", password: "staff-pass" }) });
  assert.equal(result.response.status, 200);
  const restartedUserCookie = result.response.headers.get("set-cookie").split(";")[0];
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  const restartedAdminCookie = result.response.headers.get("set-cookie").split(";")[0];
  result = await request("/api/channels", { headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channels.some((channel) => channel.id === channelId), true);

  result = await request("/api/auth/logout", { method: "POST", headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 200);
  result = await request("/api/channels", { headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 401);
  result = await request("/api/admin/users", { headers: { cookie: restartedAdminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.auditEvents.some((event) => event.type === "auth.logout" && event.actor.id === userId && event.target.id === userId), true);
});

test("concurrent state saves preserve a valid persisted state", async () => {
  const markerId = `concurrent-save-${Date.now()}`;
  server.store.state.auditEvents.push({ id: markerId, type: "test.concurrent_save", at: new Date().toISOString(), actorId: null, targetUserId: null });
  await Promise.all(Array.from({ length: 20 }, () => server.store.save()));
  const persistedState = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(persistedState.auditEvents.some((event) => event.id === markerId), true);
});

test("changing a user credential invalidates sessions issued before the change", async () => {
  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  const cookieBeforeChange = result.response.headers.get("set-cookie").split(";")[0];
  const admin = server.store.findUserByLogin("admin");
  const originalHash = admin.passwordHash;
  admin.passwordHash = `${originalHash}-changed`;
  result = await request("/api/me", { headers: { cookie: cookieBeforeChange } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user, null);
  admin.passwordHash = originalHash;
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  adminCookie = result.response.headers.get("set-cookie").split(";")[0];
});

test("total attachment storage quota rejects uploads after the configured limit", async () => {
  const quotaDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "luna-note-quota-test-"));
  const quotaServer = await createApp({ dataDir: quotaDataDir, adminId: "quota-admin", adminPassword: "quota-pass", maxUploadTotalBytes: 1 });
  await new Promise((resolve) => quotaServer.listen(0, "127.0.0.1", resolve));
  const quotaBaseUrl = `http://127.0.0.1:${quotaServer.address().port}`;
  const quotaRequest = async (url, options = {}) => {
    const response = await fetch(`${quotaBaseUrl}${url}`, {
      ...options,
      headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) }
    });
    const json = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
    return { response, json };
  };
  try {
    let result = await quotaRequest("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "quota-admin", password: "quota-pass" }) });
    assert.equal(result.response.status, 200);
    const quotaCookie = result.response.headers.get("set-cookie").split(";")[0];
    result = await quotaRequest("/api/channels", { method: "POST", headers: { cookie: quotaCookie }, body: JSON.stringify({ name: "容量確認" }) });
    assert.equal(result.response.status, 201);
    const quotaChannelId = result.json.channel.id;
    const fileBody = { filename: "one.bin", dataBase64: Buffer.from([0]).toString("base64") };
    result = await quotaRequest(`/api/channels/${quotaChannelId}/files`, { method: "POST", headers: { cookie: quotaCookie }, body: JSON.stringify(fileBody) });
    assert.equal(result.response.status, 201);
    result = await quotaRequest(`/api/channels/${quotaChannelId}/files`, { method: "POST", headers: { cookie: quotaCookie }, body: JSON.stringify(fileBody) });
    assert.equal(result.response.status, 413);
  } finally {
    await new Promise((resolve) => quotaServer.close(resolve));
    await fs.rm(quotaDataDir, { recursive: true, force: true });
  }
});

test("unauthenticated access is rejected", async () => {
  const { response } = await request("/api/channels");
  assert.equal(response.status, 401);
});

test("cross-origin state-changing requests are rejected", async () => {
  const result = await request("/api/auth/register", {
    method: "POST",
    headers: { origin: "http://attacker.example" },
    body: JSON.stringify({ loginId: "csrf-user", displayName: "CSRF", password: "password" })
  });
  assert.equal(result.response.status, 403);
});

test("cross-site fetch metadata is rejected even without an Origin header", async () => {
  const result = await request("/api/auth/register", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ loginId: "csrf-fetch-user", displayName: "CSRF Fetch", password: "password" })
  });
  assert.equal(result.response.status, 403);
});

test("admin must enroll and provide TOTP after MFA setup", async () => {
  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  adminCookie = result.response.headers.get("set-cookie").split(";")[0];
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  const previousAdminCookie = result.response.headers.get("set-cookie").split(";")[0];

  result = await request("/api/auth/mfa/setup/start", { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(typeof result.json.secret, "string");
  assert.match(result.json.otpauthUri, /^otpauth:\/\/totp\//);
  assert.match(result.json.qrSvg, /^<svg[\s>]/);
  assert.match(result.json.qrSvg, /viewBox=/);
  let secret = result.json.secret;
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.json.auditEvents.some((event) => event.type === "mfa.setup_started" && event.actor.id === event.target.id), true);

  result = await request("/api/auth/mfa/setup/confirm", {
    method: "POST",
    headers: { cookie: adminCookie },
    body: JSON.stringify({ code: "000000" })
  });
  assert.equal(result.response.status, 400);
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.json.auditEvents.some((event) => event.type === "mfa.setup_failed" && event.actor.id === event.target.id), true);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    result = await request("/api/auth/mfa/setup/confirm", {
      method: "POST",
      headers: { cookie: adminCookie },
      body: JSON.stringify({ code: "000000" })
    });
    assert.equal(result.response.status, 400);
  }
  result = await request("/api/auth/mfa/setup/confirm", {
    method: "POST",
    headers: { cookie: adminCookie },
    body: JSON.stringify({ code: "000000" })
  });
  assert.equal(result.response.status, 429);
  result = await request("/api/auth/mfa/setup/confirm", {
    method: "POST",
    headers: { cookie: adminCookie },
    body: JSON.stringify({ code: currentTotp(secret) })
  });
  assert.equal(result.response.status, 400);
  result = await request("/api/auth/mfa/setup/start", { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  secret = result.json.secret;

  result = await request("/api/auth/mfa/setup/confirm", {
    method: "POST",
    headers: { cookie: adminCookie },
    body: JSON.stringify({ code: currentTotp(secret) })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user.mfaEnabled, true);
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.auditEvents.some((event) => event.type === "mfa.enabled" && event.actor.id === event.target.id), true);
  const savedState = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
  const savedAdmin = savedState.users.find((user) => user.loginId === "admin");
  assert.match(savedAdmin.mfaSecretEncrypted, /^v1\$/);
  assert.notEqual(savedAdmin.mfaSecretEncrypted, secret);
  assert.equal(savedAdmin.mfaSecret, undefined);
  result = await request("/api/admin/users", { headers: { cookie: previousAdminCookie } });
  assert.equal(result.response.status, 401);

  result = await request("/api/auth/logout", { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 401);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass", mfaCode: "000000" }) });
  assert.equal(result.response.status, 401);

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass", mfaCode: currentTotp(secret) }) });
  assert.equal(result.response.status, 200);
  adminCookie = result.response.headers.get("set-cookie").split(";")[0];
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);

  result = await request("/api/auth/password", {
    method: "POST",
    headers: { cookie: adminCookie },
    body: JSON.stringify({ currentPassword: "admin-pass", newPassword: "admin-pass-2", mfaCode: currentTotp(secret) })
  });
  assert.equal(result.response.status, 200);
  result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 401);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass", mfaCode: currentTotp(secret) }) });
  assert.equal(result.response.status, 401);
  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass-2", mfaCode: currentTotp(secret) }) });
  assert.equal(result.response.status, 200);
});

test("repeated login failures are temporarily rate limited", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "bruteforce", password: "wrong-password" }) });
    assert.equal(result.response.status, 401);
  }

  const blocked = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "bruteforce", password: "wrong-password" }) });
  assert.equal(blocked.response.status, 429);
});

test("HTTPS deployment can enable the Secure session cookie", async () => {
  const secureDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "luna-note-secure-cookie-"));
  const secureApp = await createApp({ dataDir: secureDataDir, adminId: "admin", adminPassword: "admin-pass", cookieSecure: true });
  await new Promise((resolve) => secureApp.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${secureApp.address().port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ loginId: "admin", password: "admin-pass" })
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie"), /; Secure(?:;|$)/);
  } finally {
    await new Promise((resolve) => secureApp.close(resolve));
    await fs.rm(secureDataDir, { recursive: true, force: true });
  }
});

test("production server rejects a weak initial admin password", async () => {
  const child = spawn(process.execPath, [path.join(TEST_ROOT, "..", "src", "server.js")], {
    cwd: path.join(TEST_ROOT, ".."),
    env: { ...process.env, NODE_ENV: "production", ADMIN_PASSWORD: "short", PORT: "0" }
  });
  const result = await new Promise((resolve) => {
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /12文字以上のADMIN_PASSWORD/);
});

test("password change rejects reusing the current password", async () => {
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff02", password: "staff-pass-2" }) });
  assert.equal(login.response.status, 200);
  const cookie = login.response.headers.get("set-cookie").split(";")[0];
  const result = await request("/api/auth/password", {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ currentPassword: "staff-pass-2", newPassword: "staff-pass-2" })
  });
  assert.equal(result.response.status, 400);
  assert.match(result.json.error, /現在と異なる/);
});
