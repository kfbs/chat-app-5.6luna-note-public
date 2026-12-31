import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

async function loadUi({ admin = false, creatorOutsideMembers = false } = {}) {
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");
  const handlers = new Map();
  const elements = new Map();
  const channelButtons = [];
  const currentUser = admin ? { id: "admin-1", displayName: "管理者", role: "admin", status: "approved" } : { id: "user-1", displayName: "利用者", role: "user", status: "approved" };
  let dialogCloseCount = 0;
  let dialogOpenCount = 0;
  let alertMessages = [];

  const createElement = (selector) => ({
    classList: { toggle() {}, remove() {} },
    elements: { userId: { value: "" } },
    files: [],
    children: [],
    addEventListener(type, handler) { handlers.set(`${selector}:${type}`, handler); },
    close() { dialogCloseCount += 1; },
    showModal() { dialogOpenCount += 1; },
    replaceChildren() {},
    append(child) {
      if (selector === "#channel-list") channelButtons.push(child);
      if (selector === "#invite-options") this.children.push(child);
    },
    reset() {},
    querySelectorAll() { return []; },
    textContent: ""
  });

  const document = {
    createElement() {
      return {
        classList: { toggle() {}, remove() {} },
        append() {},
        textContent: "",
        value: "",
        onclick: null
      };
    },
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, createElement(selector));
      return elements.get(selector);
    },
    querySelectorAll() { return []; }
  };

  const context = vm.createContext({
    alert(message) { alertMessages.push(message); },
    btoa() { return ""; },
    document,
    fetch: async (url) => {
      if (url === "/api/me") return { ok: true, json: async () => ({ user: currentUser }) };
      if (url === "/api/users") return { ok: true, json: async () => ({ users: admin || creatorOutsideMembers ? [currentUser, { id: "user-2", displayName: "職員02", role: "user", status: "approved" }] : [currentUser] }) };
      if (url === "/api/channels") return { ok: true, json: async () => ({ channels: [{ id: "channel-1", name: "連絡", createdBy: "user-1", members: creatorOutsideMembers ? [] : [{ id: "user-1" }] }] }) };
      if (url === "/api/channels/channel-1/messages") return { ok: true, json: async () => ({ messages: [] }) };
      return { ok: true, json: async () => ({}) };
    }
  });
  vm.runInContext(source, context);
  await new Promise((resolve) => setTimeout(resolve, 20));

  return {
    handlers,
    elements,
    get dialogCloseCount() { return dialogCloseCount; },
    get dialogOpenCount() { return dialogOpenCount; },
    get alertMessages() { return alertMessages; }
    ,channelButtons
  };
}

test("メンバー追加のキャンセルでダイアログを閉じる", async () => {
  const ui = await loadUi();
  const handler = ui.handlers.get("#invite-cancel-button:click");

  await handler();

  assert.equal(ui.dialogCloseCount, 1);
});

test("チャンネル作成のキャンセルでダイアログを閉じる", async () => {
  const ui = await loadUi();
  const handler = ui.handlers.get("#channel-cancel-button:click");

  await handler();

  assert.equal(ui.dialogCloseCount, 1);
});

test("招待候補がいなくてもメンバー管理ダイアログを開ける", async () => {
  const ui = await loadUi();
  await ui.channelButtons[0].onclick();
  const openDialog = ui.handlers.get("#invite-button:click");

  await openDialog();

  assert.equal(ui.dialogOpenCount, 1);
  assert.deepEqual(ui.alertMessages, []);
});

test("メンバー管理ダイアログに現在のメンバー一覧と追加操作領域がある", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");

  assert.match(html, /id="current-member-list"/);
  assert.match(html, /id="invite-add-button"/);
  assert.match(source, /メンバー削除は管理者またはチャンネル作成者だけができます/);
});

test("返信用の引用表示と解除操作が画面にある", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");

  assert.match(html, /id="reply-preview"/);
  assert.match(html, /id="reply-cancel-button"/);
  assert.match(source, /function beginReply/);
  assert.match(source, /replyToMessageId/);
});

test("管理者画面に承認・却下履歴の表示領域がある", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");

  assert.match(html, /id="admin-audit-list"/);
  assert.match(source, /auditEvents/);
  assert.match(source, /user\.registered/);
  assert.match(source, /auth\.login_success/);
  assert.match(source, /mfa\.setup_failed/);
  assert.match(source, /mfa\.setup_rate_limited/);
});

test("管理者は非メンバーでも承認済みユーザーの追加操作を使える", async () => {
  const ui = await loadUi({ admin: true });
  await ui.channelButtons[0].onclick();
  await ui.handlers.get("#invite-button:click")();

  assert.equal(ui.elements.get("#invite-options").disabled, false);
  assert.equal(ui.elements.get("#invite-add-button").disabled, false);
  assert.equal(ui.elements.get("#invite-options").children.some((option) => option.value === "admin-1"), true);
});

test("チャンネル作成者はメンバー一覧から外れていても追加操作を使える", async () => {
  const ui = await loadUi({ creatorOutsideMembers: true });
  await ui.channelButtons[0].onclick();
  await ui.handlers.get("#invite-button:click")();

  assert.equal(ui.elements.get("#invite-options").disabled, false);
  assert.equal(ui.elements.get("#invite-add-button").disabled, false);
});

test("TOTP QRの登録先と6桁コード入力手順を表示する", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");

  assert.match(html, /認証アプリ内/);
  assert.match(html, /パスワード/);
  assert.match(html, /確認コードを設定/);
  assert.match(html, /6桁コード/);
  assert.match(html, /ユーザー一覧には追加されません/);
});

test("メッセージ入力欄にドラッグ＆ドロップ領域があり、本文入力は必須ではない", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");

  assert.match(html, /id="file-drop-zone"/);
  assert.match(html, /ドラッグ＆ドロップ/);
  assert.doesNotMatch(html, /textarea[^>]+required/);
});

test("リアクションは選択欄から追加・解除する", async () => {
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");

  assert.match(source, /reaction-menu/);
  assert.match(source, /reaction-options/);
  assert.match(source, /body: JSON\.stringify\(\{ emoji \}\)/);
});

test("ログイン後にパスワード変更フォームを開ける", async () => {
  const html = await fs.readFile(path.join(ROOT, "..", "public", "index.html"), "utf8");
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");

  assert.match(html, /id="password-change-button"/);
  assert.match(html, /id="password-change-dialog"/);
  assert.match(html, /id="password-change-form"/);
  assert.match(source, /\/api\/auth\/password/);
  assert.match(source, /パスワードを変更しました/);
});
