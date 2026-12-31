const state = { user: null, channels: [], activeChannel: null, users: [], selectedFile: null, replyToMessage: null };
const REACTION_EMOJIS = ["👍", "❤️", "😂", "🎉", "😢", "😮"];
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
  if (state.activeChannel?.id !== channelId) clearReply();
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
  const result = await api(`/api/channels/${channelId}/messages`); await renderMessages(result.messages);
}

async function renderMessages(messages) {
  const list = $("#message-list"); list.replaceChildren();
  if (!messages.length) { list.innerHTML = '<p class="muted">最初のメッセージを送信しましょう。</p>'; return; }
  for (const message of messages) {
    const wrapper = document.createElement("article"); wrapper.className = `message ${message.author.id === state.user.id ? "mine" : ""}`;
    const bubble = document.createElement("div"); bubble.className = "bubble";
    const meta = document.createElement("div"); meta.className = "message-meta"; meta.textContent = `${message.author.displayName} · ${new Date(message.createdAt).toLocaleString()}${message.updatedAt ? " · 編集済み" : ""}`;
    bubble.append(meta);
    if (message.replyTo) {
      const quote = document.createElement("div"); quote.className = "reply-quote";
      quote.textContent = `↪ ${message.replyTo.author.displayName}: ${message.replyTo.text || "添付ファイル"}`;
      bubble.append(quote);
    }
    if (message.text) { const text = document.createElement("div"); text.className = "message-text"; text.textContent = message.text; bubble.append(text); }
    if (message.attachment) {
      const fileUrl = `/api/files/${encodeURIComponent(message.attachment.id)}`;
      const inlineImage = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(message.attachment.mimeType);
      const inlinePdf = message.attachment.mimeType === "application/pdf";
      const inlineMarkdown = message.attachment.mimeType === "text/markdown" || /\.md$/i.test(message.attachment.filename);
      if (inlineImage) {
        const preview = document.createElement("img");
        preview.className = "attachment-preview";
        preview.src = fileUrl;
        preview.alt = message.attachment.filename;
        preview.loading = "lazy";
        preview.decoding = "async";
        bubble.append(preview);
      }
      if (inlineMarkdown) {
        const preview = document.createElement("div");
        preview.className = "attachment-markdown";
        preview.textContent = "Markdownを読み込んでいます…";
        bubble.append(preview);
        try {
          const result = await api(`${fileUrl}/markdown`);
          preview.innerHTML = result.html;
        } catch {
          preview.textContent = "Markdownプレビューを表示できません。下のリンクからダウンロードしてください。";
        }
      }
      const link = document.createElement("a");
      link.className = "attachment";
      link.href = fileUrl;
      link.textContent = `📎 ${message.attachment.filename}（${Math.ceil(message.attachment.size / 1024)}KB${inlineImage ? "・画像表示" : inlinePdf ? "・ブラウザ表示" : inlineMarkdown ? "・Markdown表示" : ""}）`;
      if (inlinePdf) {
        link.target = "_blank";
        link.rel = "noopener";
      } else {
        link.download = message.attachment.filename;
      }
      bubble.append(link);
    }
    const messageActions = document.createElement("div"); messageActions.className = "message-actions";
    const replyButton = document.createElement("button"); replyButton.type = "button"; replyButton.className = "message-action secondary"; replyButton.textContent = "返信";
    replyButton.addEventListener("click", () => beginReply(message)); messageActions.append(replyButton);
    if (message.author.id === state.user.id && message.text && !message.attachment) {
      const editButton = document.createElement("button"); editButton.type = "button"; editButton.className = "message-action secondary"; editButton.textContent = "編集";
      editButton.addEventListener("click", () => editMessage(message)); messageActions.append(editButton);
    }
    const reactionBar = document.createElement("div"); reactionBar.className = "reaction-bar";
    for (const reaction of message.reactions || []) {
      const badge = document.createElement("span"); badge.className = `reaction-badge${reaction.userIds?.includes(state.user.id) ? " active" : ""}`;
      badge.textContent = `${reaction.emoji} ${reaction.count}`; reactionBar.append(badge);
    }
    const picker = document.createElement("details"); picker.className = "reaction-menu";
    const pickerButton = document.createElement("summary"); pickerButton.className = "reaction-add"; pickerButton.textContent = "+"; pickerButton.title = "リアクションを選択"; pickerButton.setAttribute("aria-label", "リアクションを選択"); picker.append(pickerButton);
    const pickerOptions = document.createElement("div"); pickerOptions.className = "reaction-options";
    for (const emoji of REACTION_EMOJIS) {
      const reaction = (message.reactions || []).find((item) => item.emoji === emoji);
      const option = document.createElement("button"); option.type = "button"; option.className = `reaction-choice${reaction?.userIds?.includes(state.user.id) ? " selected" : ""}`; option.textContent = emoji; option.title = reaction?.userIds?.includes(state.user.id) ? `${emoji}を解除` : `${emoji}を追加`; option.setAttribute("aria-label", option.title);
      option.addEventListener("click", async () => await toggleReaction(message, emoji)); pickerOptions.append(option);
    }
    picker.append(pickerOptions);
    reactionBar.append(picker);
    messageActions.append(reactionBar); bubble.append(messageActions);
    wrapper.append(bubble); list.append(wrapper);
  }
  list.scrollTop = list.scrollHeight;
}

async function editMessage(message) {
  const text = prompt("メッセージを編集", message.text);
  if (text === null || !text.trim()) return;
  try {
    await api(`/api/channels/${state.activeChannel.id}/messages/${encodeURIComponent(message.id)}`, { method: "PATCH", body: JSON.stringify({ text }) });
    await selectChannel(state.activeChannel.id);
  } catch (error) { alert(error.message); }
}

async function toggleReaction(message, emoji) {
  const reaction = (message.reactions || []).find((item) => item.emoji === emoji);
  const method = reaction?.userIds?.includes(state.user.id) ? "DELETE" : "POST";
  try {
    await api(`/api/channels/${state.activeChannel.id}/messages/${encodeURIComponent(message.id)}/reactions`, { method, body: JSON.stringify({ emoji }) });
    await selectChannel(state.activeChannel.id);
  } catch (error) { alert(error.message); }
}

function beginReply(message) {
  state.replyToMessage = message;
  $("#reply-preview-text").textContent = `返信先: ${message.author.displayName}「${message.text || "添付ファイル"}」`;
  $("#reply-preview").classList.toggle("hidden", false);
  $("#message-form textarea").focus();
}

function clearReply() {
  state.replyToMessage = null;
  const preview = $("#reply-preview");
  if (!preview) return;
  preview.classList.toggle("hidden", true);
  $("#reply-preview-text").textContent = "";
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
  const form = event.target; const text = form.elements.text.value.trim(); const file = state.selectedFile || $("#file-input").files[0];
  const replyToMessageId = state.replyToMessage?.id || null;
  try {
    if (!text && !file) throw new Error("メッセージまたはファイルを指定してください");
    if (text) await api(`/api/channels/${state.activeChannel.id}/messages`, { method: "POST", body: JSON.stringify({ text, replyToMessageId }) });
    if (file) {
      if (file.size > 20 * 1024 * 1024) throw new Error("ファイルサイズは20MB以下にしてください");
      const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await api(`/api/channels/${state.activeChannel.id}/files`, { method: "POST", body: JSON.stringify({ filename: file.name, mimeType: file.type, dataBase64: btoa(binary), ...(text ? {} : { replyToMessageId }) }) });
    }
    form.reset(); state.selectedFile = null; $("#file-name").textContent = "ファイル未選択"; clearReply(); await selectChannel(state.activeChannel.id);
  } catch (error) { alert(error.message); }
}

function setSelectedFile(file) {
  if (!file) return;
  state.selectedFile = file;
  $("#file-name").textContent = `${file.name}（${Math.ceil(file.size / 1024)}KB）`;
  try {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    $("#file-input").files = transfer.files;
  } catch {
    // DataTransfer is not available in some browsers; state.selectedFile is the fallback.
  }
}

$("#file-input").addEventListener("change", (event) => setSelectedFile(event.target.files[0]));
$("#file-drop-zone").addEventListener("dragover", (event) => { event.preventDefault(); $("#file-drop-zone").classList.add("dragging"); });
$("#file-drop-zone").addEventListener("dragleave", () => $("#file-drop-zone").classList.remove("dragging"));
$("#file-drop-zone").addEventListener("drop", (event) => { event.preventDefault(); $("#file-drop-zone").classList.remove("dragging"); setSelectedFile(event.dataTransfer.files[0]); });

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
  const canInvite = memberIds.has(state.user.id) || state.user.role === "admin" || state.activeChannel.createdBy === state.user.id;
  const canManageMembers = state.user.role === "admin" || state.activeChannel.createdBy === state.user.id;
  let removableMemberCount = 0;
  for (const member of state.activeChannel.members) {
    const row = document.createElement("div"); row.className = "member-row";
    const name = document.createElement("span"); name.textContent = member.displayName; row.append(name);
    if (canManageMembers && member.id !== state.activeChannel.createdBy) {
      removableMemberCount += 1;
      const removeButton = document.createElement("button"); removeButton.type = "button"; removeButton.className = "secondary"; removeButton.textContent = "削除";
      removeButton.onclick = () => removeMember(member.id, member.displayName); row.append(removeButton);
    }
    memberList.append(row);
  }
  if (!canManageMembers || !removableMemberCount) {
    const notice = document.createElement("p"); notice.className = "muted";
    notice.textContent = canManageMembers ? "削除できるメンバーはいません（チャンネル作成者本人は削除できません）。" : "メンバー削除は管理者またはチャンネル作成者だけができます。";
    memberList.append(notice);
  }
  const candidates = state.users.filter((item) => item.status === "approved" && !memberIds.has(item.id));
  const addButton = $("#invite-add-button");
  const message = $("#invite-message");
  if (!canInvite) {
    select.disabled = true; addButton.disabled = true; message.textContent = "このチャンネルのメンバー追加権限がありません";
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
  const auditList = $("#admin-audit-list"); auditList.replaceChildren();
  $("#mfa-status").textContent = state.user.mfaEnabled ? "管理者MFAは有効です。ログイン時に認証コードが必要です。" : "管理者MFAは未設定です。初回ログイン後に設定してください。";
  $("#mfa-setup-button").classList.toggle("hidden", state.user.mfaEnabled);
  const auditEvents = [...(result.auditEvents || [])].reverse();
  if (!auditEvents.length) {
    auditList.textContent = "承認・却下の履歴はありません。";
  } else {
    for (const event of auditEvents) {
      const row = document.createElement("div"); row.className = "audit-row";
      const actionLabel = { "user.registered": "登録申請", "user.approve": "承認", "user.reject": "却下", "mfa.enabled": "MFA有効化", "mfa.setup_started": "MFA設定開始", "mfa.setup_failed": "MFA設定失敗", "mfa.setup_rate_limited": "MFA設定試行制限", "password.changed": "パスワード変更", "password.change_failed": "パスワード変更失敗", "password.change_rate_limited": "パスワード変更試行制限", "channel.member_added": "チャンネルメンバー追加", "channel.member_removed": "チャンネルメンバー削除", "auth.login_success": "ログイン成功", "auth.login_failed": "ログイン失敗", "auth.login_rate_limited": "ログイン制限", "auth.login_rejected": "ログイン拒否", "auth.logout": "ログアウト" }[event.type] || event.type;
      const contextLabel = event.channelName ? `（${event.channelName}）` : "";
      const actorLabel = event.actor?.displayName || "認証システム";
      const targetLabel = event.target?.displayName || "ログイン要求";
      row.textContent = `${new Date(event.at).toLocaleString()}　${actorLabel} が ${targetLabel} を${actionLabel}${contextLabel}`;
      auditList.append(row);
    }
  }
  for (const user of result.users) {
    const row = document.createElement("div"); row.className = "admin-user"; const info = document.createElement("div");
    const statusActor = result.users.find((candidate) => candidate.id === user.statusChangedBy);
    const statusAudit = user.statusChangedAt ? `（${new Date(user.statusChangedAt).toLocaleString()} / ${statusActor?.displayName || user.statusChangedBy || "不明"}）` : "";
    info.textContent = `${user.displayName}（${user.loginId}） - ${user.status}${statusAudit}`; row.append(info);
    if (user.status === "pending") { const actions = document.createElement("div"); actions.className = "admin-actions"; for (const decision of ["approve", "reject"]) { const button = document.createElement("button"); button.type = "button"; button.textContent = decision === "approve" ? "承認" : "却下"; button.className = decision === "reject" ? "secondary" : ""; button.onclick = async () => { await api(`/api/admin/users/${user.id}/${decision}`, { method: "POST" }); openAdmin(); }; actions.append(button); } row.append(actions); }
    list.append(row);
  }
  $("#admin-dialog").showModal();
}

async function openMfaSetup() {
  try {
    const result = await api("/api/auth/mfa/setup/start", { method: "POST" });
    $("#mfa-secret").textContent = result.secret;
    $("#mfa-otpauth-uri").textContent = result.otpauthUri;
    $("#mfa-qr").src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(result.qrSvg)}`;
    $("#mfa-dialog").showModal();
  } catch (error) { alert(error.message); }
}

async function confirmMfa(event) {
  event.preventDefault();
  try {
    const result = await api("/api/auth/mfa/setup/confirm", { method: "POST", body: JSON.stringify({ code: event.target.elements.code.value }) });
    state.user = result.user;
    event.target.reset();
    $("#mfa-dialog").close();
    await openAdmin();
  } catch (error) { alert(error.message); }
}

function openPasswordChange() {
  $("#password-change-form").reset();
  $("#password-change-message").textContent = "";
  $("#password-change-dialog").showModal();
}

async function changePassword(event) {
  event.preventDefault();
  const form = event.target;
  $("#password-change-message").textContent = "";
  try {
    await api("/api/auth/password", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    form.reset();
    $("#password-change-dialog").close();
    state.user = null;
    state.channels = [];
    state.activeChannel = null;
    show("auth");
    setMessage("パスワードを変更しました。新しいパスワードでログインしてください。");
  } catch (error) {
    $("#password-change-message").textContent = error.message;
  }
}

document.querySelectorAll("[data-auth-tab]").forEach((button) => button.addEventListener("click", () => { document.querySelectorAll(".tab").forEach((item) => item.classList.remove("active")); button.classList.add("active"); $("#login-form").classList.toggle("hidden", button.dataset.authTab !== "login"); $("#register-form").classList.toggle("hidden", button.dataset.authTab !== "register"); setMessage(""); }));
$("#login-form").addEventListener("submit", login); $("#register-form").addEventListener("submit", register); $("#message-form").addEventListener("submit", sendMessage); $("#channel-form").addEventListener("submit", createChannel); $("#invite-form").addEventListener("submit", inviteMember); $("#reply-cancel-button").addEventListener("click", clearReply);
$("#new-channel-button").addEventListener("click", openChannelDialog); $("#invite-button").addEventListener("click", openInviteDialog); $("#channel-cancel-button").addEventListener("click", () => { $("#channel-form").reset(); $("#channel-dialog").close(); }); $("#invite-cancel-button").addEventListener("click", () => $("#invite-dialog").close()); $("#admin-button").addEventListener("click", openAdmin);
$("#mfa-setup-button").addEventListener("click", openMfaSetup); $("#mfa-form").addEventListener("submit", confirmMfa); $("#mfa-cancel-button").addEventListener("click", () => $("#mfa-dialog").close());
$("#password-change-button").addEventListener("click", openPasswordChange); $("#password-change-form").addEventListener("submit", changePassword); $("#password-change-cancel-button").addEventListener("click", () => $("#password-change-dialog").close());
$("#logout-button").addEventListener("click", async () => { await api("/api/auth/logout", { method: "POST" }); state.user = null; state.channels = []; state.activeChannel = null; show("auth"); });
checkSession().catch(() => show("auth"));
