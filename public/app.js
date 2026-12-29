const state = { user: null, channels: [], activeChannel: null, users: [] };
const $ = (selector) => document.querySelector(selector);

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "content-type": "application/json", ...(options.headers || {}) }, ...options });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "通信に失敗しました");
  return payload;
}

function setMessage(text) { $("#auth-message").textContent = text || ""; }
function show(view) { $("#auth-view").classList.toggle("hidden", view !== "auth"); $("#app-view").classList.toggle("hidden", view !== "app"); }

async function checkSession() {
  const result = await api("/api/me");
  if (result.user) { state.user = result.user; show("app"); await loadApp(); } else show("auth");
}

async function loadApp() {
  $("#current-user").textContent = `${state.user.displayName}（${state.user.role === "admin" ? "管理者" : "利用者"}）`;
  $("#admin-button").classList.toggle("hidden", state.user.role !== "admin");
  const users = await api("/api/users"); state.users = users.users;
  await loadChannels();
}

async function loadChannels() {
  const result = await api("/api/channels"); state.channels = result.channels; renderChannels();
  if (state.activeChannel && !state.channels.some((channel) => channel.id === state.activeChannel.id)) state.activeChannel = null;
  if (state.activeChannel) await selectChannel(state.activeChannel.id);
}

function renderChannels() {
  const list = $("#channel-list"); list.replaceChildren();
  for (const channel of state.channels) {
    const button = document.createElement("button"); button.className = `channel-item ${state.activeChannel?.id === channel.id ? "active" : ""}`; button.textContent = channel.name;
    button.onclick = () => selectChannel(channel.id); list.append(button);
  }
  if (!state.channels.length) list.innerHTML = '<p class="muted">まだチャンネルがありません。</p>';
}

async function selectChannel(channelId) {
  state.activeChannel = state.channels.find((channel) => channel.id === channelId); renderChannels();
  if (!state.activeChannel) return;
  const isMember = state.activeChannel.members.some((member) => member.id === state.user.id);
  const canManageMembers = state.user.role === "admin" || state.activeChannel.createdBy === state.user.id;
  $("#channel-title").textContent = state.activeChannel.name;
  $("#message-form").classList.toggle("hidden", !isMember);
  $("#invite-button").classList.toggle("hidden", !isMember && !canManageMembers);
  if (!isMember) {
    $("#message-list").innerHTML = '<p class="muted">管理者はメンバー管理のみ利用できます。</p>';
    return;
  }
  const result = await api(`/api/channels/${channelId}/messages`); renderMessages(result.messages);
}

function renderMessages(messages) {
  const list = $("#message-list"); list.replaceChildren();
  if (!messages.length) { list.innerHTML = '<p class="muted">最初のメッセージを送信しましょう。</p>'; return; }
  for (const message of messages) {
    const wrapper = document.createElement("article"); wrapper.className = `message ${message.author.id === state.user.id ? "mine" : ""}`;
    const bubble = document.createElement("div"); bubble.className = "bubble";
    const meta = document.createElement("div"); meta.className = "message-meta"; meta.textContent = `${message.author.displayName} · ${new Date(message.createdAt).toLocaleString()}`;
    bubble.append(meta);
    if (message.text) { const text = document.createElement("div"); text.className = "message-text"; text.textContent = message.text; bubble.append(text); }
    if (message.attachment) { const link = document.createElement("a"); link.className = "attachment"; link.href = `/api/files/${encodeURIComponent(message.attachment.id)}`; link.textContent = `📎 ${message.attachment.filename}（${Math.ceil(message.attachment.size / 1024)}KB）`; link.download = message.attachment.filename; bubble.append(link); }
    wrapper.append(bubble); list.append(wrapper);
  }
  list.scrollTop = list.scrollHeight;
}

async function register(event) {
  event.preventDefault(); setMessage(""); const data = Object.fromEntries(new FormData(event.target));
  try { const result = await api("/api/auth/register", { method: "POST", body: JSON.stringify(data) }); setMessage(result.message); event.target.reset(); }
  catch (error) { setMessage(error.message); }
}

async function login(event) {
  event.preventDefault(); setMessage("");
  try { const result = await api("/api/auth/login", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(event.target))) }); state.user = result.user; show("app"); await loadApp(); event.target.reset(); }
  catch (error) { setMessage(error.message); }
}

async function sendMessage(event) {
  event.preventDefault(); if (!state.activeChannel) return;
  const form = event.target; const text = form.elements.text.value.trim(); const file = $("#file-input").files[0];
  try {
    if (text) await api(`/api/channels/${state.activeChannel.id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    if (file) {
      if (file.size > 20 * 1024 * 1024) throw new Error("ファイルサイズは20MB以下にしてください");
      const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await api(`/api/channels/${state.activeChannel.id}/files`, { method: "POST", body: JSON.stringify({ filename: file.name, mimeType: file.type, dataBase64: btoa(binary) }) });
    }
    form.reset(); await selectChannel(state.activeChannel.id);
  } catch (error) { alert(error.message); }
}

async function openChannelDialog() {
  const options = $("#member-options"); options.replaceChildren();
  for (const user of state.users.filter((item) => item.id !== state.user.id)) {
    const label = document.createElement("label"); label.className = "checkbox-row"; label.innerHTML = `<input type="checkbox" name="memberIds" value="${user.id}">`;
    label.append(document.createTextNode(user.displayName)); options.append(label);
  }
  $("#channel-dialog").showModal();
}

async function createChannel(event) {
  event.preventDefault(); const form = event.target; const memberIds = [...form.querySelectorAll("input[name=memberIds]:checked")].map((input) => input.value);
  try { const result = await api("/api/channels", { method: "POST", body: JSON.stringify({ name: form.elements.name.value, memberIds }) }); form.reset(); $("#channel-dialog").close(); await loadChannels(); await selectChannel(result.channel.id); }
  catch (error) { alert(error.message); }
}

function openInviteDialog() {
  const select = $("#invite-options"); select.replaceChildren();
  const memberList = $("#current-member-list"); memberList.replaceChildren();
  const memberIds = new Set(state.activeChannel.members.map((member) => member.id));
  const canInvite = memberIds.has(state.user.id) || state.user.role === "admin";
  const canManageMembers = state.user.role === "admin" || state.activeChannel.createdBy === state.user.id;
  for (const member of state.activeChannel.members) {
    const row = document.createElement("div"); row.className = "member-row";
    const name = document.createElement("span"); name.textContent = member.displayName; row.append(name);
    if (canManageMembers && member.id !== state.activeChannel.createdBy) {
      const removeButton = document.createElement("button"); removeButton.type = "button"; removeButton.className = "secondary"; removeButton.textContent = "削除";
      removeButton.onclick = () => removeMember(member.id, member.displayName); row.append(removeButton);
    }
    memberList.append(row);
  }
  const candidates = state.users.filter((item) => item.status === "approved" && !memberIds.has(item.id));
  const addButton = $("#invite-add-button");
  const message = $("#invite-message");
  if (!canInvite) {
    select.disabled = true; addButton.disabled = true; message.textContent = "管理者はメンバーの削除だけ実行できます";
  } else if (!candidates.length) {
    select.disabled = true; addButton.disabled = true; message.textContent = "追加できる承認済みユーザーがいません";
  } else {
    select.disabled = false; addButton.disabled = false; message.textContent = "";
    for (const user of candidates) { const option = document.createElement("option"); option.value = user.id; option.textContent = user.displayName; select.append(option); }
  }
  $("#invite-dialog").showModal();
}

async function inviteMember(event) {
  event.preventDefault(); if (!state.activeChannel) return;
  const userId = event.target.elements.userId.value;
  if (!userId) { alert("追加するユーザーを選択してください"); return; }
  try { await api(`/api/channels/${state.activeChannel.id}/members`, { method: "POST", body: JSON.stringify({ userId }) }); $("#invite-dialog").close(); await loadChannels(); }
  catch (error) { alert(error.message); }
}

async function removeMember(memberId, displayName) {
  if (!confirm(`${displayName} をチャンネルから削除しますか？`)) return;
  try { await api(`/api/channels/${state.activeChannel.id}/members/${memberId}`, { method: "DELETE" }); await loadChannels(); }
  catch (error) { alert(error.message); }
}

async function openAdmin() {
  const result = await api("/api/admin/users"); const list = $("#admin-user-list"); list.replaceChildren();
  for (const user of result.users) {
    const row = document.createElement("div"); row.className = "admin-user"; const info = document.createElement("div"); info.textContent = `${user.displayName}（${user.loginId}） - ${user.status}`; row.append(info);
    if (user.status === "pending") { const actions = document.createElement("div"); actions.className = "admin-actions"; for (const decision of ["approve", "reject"]) { const button = document.createElement("button"); button.type = "button"; button.textContent = decision === "approve" ? "承認" : "却下"; button.className = decision === "reject" ? "secondary" : ""; button.onclick = async () => { await api(`/api/admin/users/${user.id}/${decision}`, { method: "POST" }); openAdmin(); }; actions.append(button); } row.append(actions); }
    list.append(row);
  }
  $("#admin-dialog").showModal();
}

document.querySelectorAll("[data-auth-tab]").forEach((button) => button.addEventListener("click", () => { document.querySelectorAll(".tab").forEach((item) => item.classList.remove("active")); button.classList.add("active"); $("#login-form").classList.toggle("hidden", button.dataset.authTab !== "login"); $("#register-form").classList.toggle("hidden", button.dataset.authTab !== "register"); setMessage(""); }));
$("#login-form").addEventListener("submit", login); $("#register-form").addEventListener("submit", register); $("#message-form").addEventListener("submit", sendMessage); $("#channel-form").addEventListener("submit", createChannel); $("#invite-form").addEventListener("submit", inviteMember);
$("#new-channel-button").addEventListener("click", openChannelDialog); $("#invite-button").addEventListener("click", openInviteDialog); $("#invite-cancel-button").addEventListener("click", () => $("#invite-dialog").close()); $("#admin-button").addEventListener("click", openAdmin);
$("#logout-button").addEventListener("click", async () => { await api("/api/auth/logout", { method: "POST" }); state.user = null; state.channels = []; state.activeChannel = null; show("auth"); });
checkSession().catch(() => show("auth"));
