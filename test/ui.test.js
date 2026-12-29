import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

async function loadUi() {
  const source = await fs.readFile(path.join(ROOT, "..", "public", "app.js"), "utf8");
  const handlers = new Map();
  const elements = new Map();
  const channelButtons = [];
  let dialogCloseCount = 0;
  let dialogOpenCount = 0;
  let alertMessages = [];

  const createElement = (selector) => ({
    classList: { toggle() {}, remove() {} },
    elements: { userId: { value: "" } },
    files: [],
    addEventListener(type, handler) { handlers.set(`${selector}:${type}`, handler); },
    close() { dialogCloseCount += 1; },
    showModal() { dialogOpenCount += 1; },
    replaceChildren() {},
    append(child) {
      if (selector === "#channel-list") channelButtons.push(child);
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
      if (url === "/api/me") return { ok: true, json: async () => ({ user: { id: "user-1", displayName: "利用者", role: "user" } }) };
      if (url === "/api/users") return { ok: true, json: async () => ({ users: [{ id: "user-1", displayName: "利用者" }] }) };
      if (url === "/api/channels") return { ok: true, json: async () => ({ channels: [{ id: "channel-1", name: "連絡", members: [{ id: "user-1" }] }] }) };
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

test("招待候補がいない場合は空のメンバー追加ダイアログを開かない", async () => {
  const ui = await loadUi();
  await ui.channelButtons[0].onclick();
  const openDialog = ui.handlers.get("#invite-button:click");

  await openDialog();

  assert.equal(ui.dialogOpenCount, 0);
  assert.deepEqual(ui.alertMessages, ["招待できる承認済みユーザーがいません"]);
});
