import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";

let server;
let baseUrl;
let dataDir;
let adminCookie;
let userCookie;
let userId;
let channelId;
let fileId;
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
});

test("admin can login and a new account starts pending", async () => {
  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "admin", password: "admin-pass" }) });
  assert.equal(result.response.status, 200);
  adminCookie = result.response.headers.get("set-cookie").split(";")[0];

  result = await request("/api/auth/register", { method: "POST", body: JSON.stringify({ loginId: "staff01", displayName: "職員01", password: "staff-pass" }) });
  assert.equal(result.response.status, 201);
  userId = result.json.user.id;

  result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff01", password: "staff-pass" }) });
  assert.equal(result.response.status, 403);
});

test("admin approves the account and user can login", async () => {
  let result = await request("/api/admin/users", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.users.some((user) => user.id === userId && user.status === "pending"), true);

  result = await request(`/api/admin/users/${userId}/approve`, { method: "POST", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.user.status, "approved");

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
  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.messages[0].text, "引き継ぎです");
});

test("binary attachment can be shared and downloaded by a member", async () => {
  const payload = Buffer.from([0, 1, 2, 250, 255]).toString("base64");
  let result = await request(`/api/channels/${channelId}/files`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ filename: "検査データ.bin", mimeType: "application/octet-stream", dataBase64: payload }) });
  assert.equal(result.response.status, 201);
  fileId = result.json.message.attachment.id;
  result = await request(`/api/files/${fileId}`, { headers: { cookie: userCookie } });
  assert.equal(result.response.status, 200);
  assert.deepEqual(Buffer.from(await result.response.arrayBuffer()), Buffer.from([0, 1, 2, 250, 255]));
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
  result = await request(`/api/files/${fileId}`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 404);
});

test("a channel member can invite another approved user", async () => {
  let result = await request(`/api/channels/${channelId}/members`, { method: "POST", headers: { cookie: userCookie }, body: JSON.stringify({ userId: secondUserId }) });
  assert.equal(result.response.status, 200);
  result = await request(`/api/channels/${channelId}/messages`, { headers: { cookie: secondUserCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.messages[0].text, "引き継ぎです");
});

test("admin and channel creator can remove members", async () => {
  let result = await request("/api/channels", { headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channels.some((channel) => channel.id === channelId), true);

  result = await request(`/api/channels/${channelId}/members/${secondUserId}`, { method: "DELETE", headers: { cookie: adminCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channel.members.some((member) => member.id === secondUserId), false);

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

  let result = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ loginId: "staff01", password: "staff-pass" }) });
  assert.equal(result.response.status, 200);
  const restartedUserCookie = result.response.headers.get("set-cookie").split(";")[0];
  result = await request("/api/channels", { headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.channels.some((channel) => channel.id === channelId), true);

  result = await request("/api/auth/logout", { method: "POST", headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 200);
  result = await request("/api/channels", { headers: { cookie: restartedUserCookie } });
  assert.equal(result.response.status, 401);
});

test("unauthenticated access is rejected", async () => {
  const { response } = await request("/api/channels");
  assert.equal(response.status, 401);
});
