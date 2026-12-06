/**
 * KODE Chat UI Controller
 */
(function () {
  const api = window.WhatsChatAPI;
  // Legacy storage key retained so existing themes and sessions are preserved.
  const THEME_KEY = "whatschat_theme_v1";
  const BASE_TITLE = "KODE Chat — Connect. Converse. Create.";
  const DEFAULT_AVATAR_COLOR = "#00B879";
  const DEFAULT_ABOUT = "Hey there! I am using KODE Chat.";
  const LEGACY_DEFAULT_ABOUTS = new Set([
    "Hey there! I am using Calm Chat.",
    "Hey there! I am using WhatsChat."
  ]);
  const EMOJIS = [
    "😀", "😂", "😍", "🥰", "😎", "🤔",
    "👍", "🙏", "🔥", "🎉", "❤️", "✨",
    "😢", "😮", "👏", "🤝", "💯", "🚀",
    "☕", "🌙", "⚡", "✅", "👀", "💬"
  ];

  // Attachments and voice notes are encoded into the existing message body
  // column, so no database schema changes are required.
  const MEDIA_PREFIX = "KODE_MEDIA::";
  const MAX_MEDIA_DATA_URL = 900 * 1024;
  const MAX_ATTACHMENT_FILES = 4;
  const MAX_VOICE_SECONDS = 90;
  const ONLINE_WINDOW_MS = 2 * 60 * 1000;
  const PRESENCE_TICK_MS = 45 * 1000;
  const PINS_KEY_PREFIX = "whatschat_pins_v1:";
  const MIGRATION_NOTICE_KEY = "whatschat_migration_notice_v1";
  const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

  let backend = null;
  let unsubRealtime = null;
  let state = {
    user: null,
    profile: null,
    conversations: [],
    groups: [],
    activeConversationId: null,
    activeKind: "direct",
    messages: [],
    searchQuery: "",
    sidebarTab: "chats",
    contacts: [],
    contactsLoaded: false,
    signupColor: api.AVATAR_COLORS[0],
    profileColor: api.AVATAR_COLORS[0],
    pendingOtp: null, // { email, otpType }
    recoveryMode: false,
    pendingConfirmEmail: "",
    resetContext: null,
    authRedirectNotice: "",
    resendSeconds: 0,
    resendTimer: null,
    typing: { conversationId: null, kind: "direct", name: "", timer: null },
    typingSent: false,
    typingTimer: null,
    lastTypingSentAt: 0,
    pendingAttachments: [],
    recorder: null,
    recordingStream: null,
    recordingChunks: [],
    recordingStartedAt: 0,
    recordingTimer: null,
    recordingSend: false,
    recordingConversationId: null,
    recordingKind: "direct",
    presenceTimer: null,
    presenceBound: false,
    pinned: new Set(),
    replyTo: null,
    editing: null,
    menuMessage: null,
    menuKind: "direct",
    renderedMessageIds: new Set(),
    loadingConversations: false,
    loadingMessages: false,
    groupDraftMembers: new Set(),
    groupsError: false
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || "?").slice(0, 2).toUpperCase();
  }

  // Keep initials readable on every avatar color, including bright emerald.
  function contrastInk(hex) {
    const raw = String(hex || "").replace("#", "");
    if (!/^[0-9a-f]{6}$/i.test(raw)) return "#FFFFFF";
    const channels = [0, 2, 4].map((i) => parseInt(raw.slice(i, i + 2), 16) / 255);
    const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    return luminance > 0.21 ? "#10251D" : "#FFFFFF";
  }

  function paintAvatar(el, color) {
    const c = color || DEFAULT_AVATAR_COLOR;
    el.style.backgroundColor = c;
    el.style.color = contrastInk(c);
  }

  // Existing profiles may still store the old default bio in the database.
  // Normalize it for display without modifying anyone's data.
  function normalizeAbout(text) {
    const clean = String(text || "").trim();
    return LEGACY_DEFAULT_ABOUTS.has(clean) ? DEFAULT_ABOUT : clean;
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatDayLabel(iso) {
    const d = new Date(iso);
    const now = new Date();
    const startOf = (dt) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
    const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
    if (diffDays === 0) return "Today";
    if (diffDays === 1) return "Yesterday";
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function isOnline(lastSeen) {
    if (!lastSeen) return false;
    const ts = new Date(lastSeen).getTime();
    return Number.isFinite(ts) && Date.now() - ts < ONLINE_WINDOW_MS;
  }

  function formatPresence(lastSeen) {
    if (!lastSeen) return "Offline";
    if (isOnline(lastSeen)) return "Online";
    const diff = Math.max(0, Date.now() - new Date(lastSeen).getTime());
    const mins = Math.floor(diff / 60_000);
    if (mins < 1) return "Last seen just now";
    if (mins < 60) return `Last seen ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `Last seen ${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "Last seen yesterday";
    if (days < 7) return `Last seen ${days}d ago`;
    return "Last seen " + new Date(lastSeen).toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, "") + " KB";
    return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function parseMedia(body) {
    const text = String(body || "");
    if (!text.startsWith(MEDIA_PREFIX)) return null;
    try {
      const data = JSON.parse(text.slice(MEDIA_PREFIX.length));
      if (!data || typeof data !== "object" || !data.kind || !data.data) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  function mediaPreviewText(body) {
    const media = parseMedia(body);
    if (!media) return null;
    if (media.kind === "image") return "Photo";
    if (media.kind === "voice") return "Voice message";
    return media.name || "Attachment";
  }

  function bodyPreview(body) {
    return mediaPreviewText(body) || String(body || "");
  }

  function chatKey(kind, id) {
    return kind + ":" + id;
  }

  function pinsStorageKey() {
    return PINS_KEY_PREFIX + (state.user ? state.user.id : "anon");
  }

  function loadPins() {
    try {
      const raw = localStorage.getItem(pinsStorageKey());
      const list = raw ? JSON.parse(raw) : [];
      state.pinned = new Set(Array.isArray(list) ? list : []);
    } catch (_) {
      state.pinned = new Set();
    }
  }

  function savePins() {
    try {
      localStorage.setItem(pinsStorageKey(), JSON.stringify(Array.from(state.pinned)));
    } catch (_) {
      // Pins are a local convenience; ignore storage limits.
    }
  }

  function isPinned(kind, id) {
    return state.pinned.has(chatKey(kind, id));
  }

  function togglePin(kind, id) {
    const key = chatKey(kind, id);
    if (state.pinned.has(key)) state.pinned.delete(key);
    else state.pinned.add(key);
    savePins();
    renderConversationList();
    if (state.sidebarTab === "groups") renderGroupsList();
    showToast(state.pinned.has(key) ? "Conversation pinned." : "Conversation unpinned.");
  }

  function activeChat() {
    if (!state.activeConversationId) return null;
    if (state.activeKind === "group") {
      return state.groups.find((g) => g.id === state.activeConversationId) || null;
    }
    return state.conversations.find((c) => c.id === state.activeConversationId) || null;
  }

  function messagePreviewName(msg, kind) {
    if (!msg) return "";
    if (kind === "group") {
      if (msg.sender_id === state.user.id) return "You";
      return msg.sender_name || "Member";
    }
    return msg.sender_id === state.user.id ? "You" : "";
  }

  function showToast(msg, isError = false) {
    const el = document.createElement("div");
    el.className = "toast" + (isError ? " toast-error" : "");
    el.textContent = msg;
    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function setAuthError(msg) {
    const box = $("auth-error");
    if (!box) return;
    if (!msg) {
      box.textContent = "";
      box.classList.add("hidden");
    } else {
      box.textContent = msg;
      box.classList.remove("hidden");
    }
  }

  function hideBootSplash() {
    const splash = $("boot-splash");
    if (!splash) return;
    splash.classList.add("boot-splash-hide");
    setTimeout(() => splash.remove(), 500);
  }

  function updateDocumentTitle() {
    const unread = [...state.conversations, ...state.groups].reduce(
      (total, conv) => total + (conv.unreadCount || 0),
      0
    );
    document.title = unread > 0 ? `(${unread}) KODE Chat` : BASE_TITLE;
  }

  // =========================================================================
  // THEME
  // =========================================================================
  function applyTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.classList.add("theme-switching");
    document.documentElement.setAttribute("data-theme", t);
    document.documentElement.style.colorScheme = t;
    localStorage.setItem(THEME_KEY, t);
    setTimeout(() => document.documentElement.classList.remove("theme-switching"), 360);

    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute("content", t === "dark" ? "#08110D" : "#00B879");

    document.querySelectorAll(".theme-icon-moon").forEach((el) => el.classList.toggle("hidden", t === "dark"));
    document.querySelectorAll(".theme-icon-sun").forEach((el) => el.classList.toggle("hidden", t === "light"));
    syncThemeChoice();
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme");
    applyTheme(current === "dark" ? "light" : "dark");
  }

  // =========================================================================
  // COLOR PICKERS & EMOJI PICKER
  // =========================================================================
  function renderColorPicker(containerEl, selectedColor, onSelect) {
    containerEl.innerHTML = "";
    api.AVATAR_COLORS.forEach((color) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-swatch" + (color === selectedColor ? " selected" : "");
      btn.style.backgroundColor = color;
      btn.setAttribute("aria-label", "Choose color " + color);
      btn.addEventListener("click", () => {
        onSelect(color);
        renderColorPicker(containerEl, color, onSelect);
      });
      containerEl.appendChild(btn);
    });
  }

  function initEmojiPicker() {
    const pop = $("emoji-popover");
    pop.innerHTML = "";
    EMOJIS.forEach((em) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "emoji-btn";
      btn.textContent = em;
      btn.addEventListener("click", () => {
        const input = $("message-input");
        const start = input.selectionStart || input.value.length;
        const end = input.selectionEnd || input.value.length;
        input.value = input.value.slice(0, start) + em + input.value.slice(end);
        input.focus();
        input.selectionStart = input.selectionEnd = start + em.length;
        pop.classList.add("hidden");
      });
      pop.appendChild(btn);
    });
  }

  // =========================================================================
  // MODE INDICATORS & DEMO OTP BANNER
  // =========================================================================
  function updateModeIndicators() {
    const isSupa = backend && backend.mode === "supabase";
    const pill = $("auth-mode-pill");
    pill.textContent = isSupa ? "Supabase Connected" : "Demo Mode";
    pill.className = "mode-pill " + (isSupa ? "mode-supabase" : "mode-demo");
    $("app-mode-label").textContent = isSupa ? "Supabase Realtime" : "Local Demo Mode";
    const settingsMode = $("settings-mode-label");
    if (settingsMode) settingsMode.textContent = isSupa ? "Supabase Realtime" : "Local Demo Mode";
    $("demo-credentials-note").classList.toggle("hidden", isSupa);
    updateMigrationBanner();
  }

  function updateMigrationBanner() {
    const banner = $("migration-banner");
    if (!banner) return;
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(MIGRATION_NOTICE_KEY) === "1";
    } catch (_) {
      dismissed = false;
    }
    const caps = backend && backend.capabilities ? backend.capabilities : {};
    const missing =
      backend &&
      backend.mode === "supabase" &&
      (!caps.groups || !caps.messageActions || !caps.reactions);
    banner.classList.toggle("hidden", !missing || dismissed);
  }

  function featureCaps() {
    return backend && backend.capabilities ? backend.capabilities : {};
  }

  // =========================================================================
  // AUTH VIEW
  // =========================================================================
  function switchAuthTab(tabName) {
    showAuthScreen(tabName === "signup" ? "signup" : "signin");
  }

  function showAuthScreen(screen) {
    setAuthError("");
    const forms = ["form-signin", "form-signup", "form-forgot", "form-reset"];
    forms.forEach((id) => {
      const el = $(id);
      if (el) el.classList.add("hidden");
    });
    const messageEl = $("auth-message");
    if (messageEl) messageEl.classList.add("hidden");

    const isTabScreen = screen === "signin" || screen === "signup";
    $("auth-tabs").classList.toggle("hidden", !isTabScreen);
    document.querySelectorAll(".auth-tab").forEach((btn) => {
      const active = btn.dataset.tab === screen;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    if (screen === "signin") $("form-signin").classList.remove("hidden");
    else if (screen === "signup") $("form-signup").classList.remove("hidden");
    else if (screen === "forgot") $("form-forgot").classList.remove("hidden");
    else if (screen === "reset") $("form-reset").classList.remove("hidden");
    else if (screen === "message") $("auth-message").classList.remove("hidden");
  }

  function showAuthMessage({ title, text, actionLabel, onAction }) {
    showAuthScreen("message");
    $("auth-message-title").textContent = title;
    $("auth-message-text").textContent = text;
    const action = $("btn-auth-message-action");
    if (action) {
      if (actionLabel && typeof onAction === "function") {
        action.textContent = actionLabel;
        action.classList.remove("hidden");
        action.onclick = onAction;
      } else {
        action.textContent = "";
        action.classList.add("hidden");
        action.onclick = null;
      }
    }
  }

  function showConfirmEmailScreen(email, intro) {
    state.pendingConfirmEmail = email;
    showAuthMessage({
      title: "Confirm your email",
      text:
        intro ||
        "We sent a confirmation link to " +
          email +
          ". Open it to activate your account, then come back and sign in.",
      actionLabel: "Resend confirmation email",
      onAction: async () => {
        try {
          await backend.resendConfirmation({ email });
          showToast("Confirmation email sent again.");
        } catch (err) {
          setAuthError(err.message || "Could not resend the confirmation email.");
        }
      }
    });
  }

  function enterRecoveryMode(message) {
    state.recoveryMode = true;
    if (state.user) leaveApp();
    $("app-view").classList.add("hidden");
    $("auth-view").classList.remove("hidden");
    showAuthScreen("reset");
    if (message) setAuthError(message);
  }

  function openForgotPassword() {
    const identifier = ($("signin-identifier").value || "").trim();
    if (identifier.includes("@") && identifier.includes(".")) {
      $("forgot-email").value = identifier;
    }
    showAuthScreen("forgot");
  }

  // =========================================================================
  // ENTERING / LEAVING CHAT APP
  // =========================================================================
  async function enterApp(session) {
    state.user = session.user;
    state.profile = session.profile;
    state.conversations = [];
    state.groups = [];
    state.activeConversationId = null;
    state.activeKind = "direct";
    state.messages = [];
    state.contacts = [];
    state.contactsLoaded = false;
    state.typing = { conversationId: null, kind: "direct", name: "", timer: null };
    state.typingSent = false;
    state.replyTo = null;
    state.editing = null;
    state.menuMessage = null;
    state.renderedMessageIds = new Set();
    loadPins();
    updateMigrationBanner();

    $("auth-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    $("app-view").classList.remove("mobile-chat-open");
    $("app-view").classList.add("view-enter");
    setTimeout(() => $("app-view") && $("app-view").classList.remove("view-enter"), 420);

    renderOwnHeader();
    await refreshConversations({ showSkeleton: true });
    await loadContacts();
    renderActiveChatPane();
    setSidebarTab(state.sidebarTab || "chats");
    startPresenceHeartbeat();

    if (unsubRealtime) unsubRealtime();
    unsubRealtime = backend.subscribeRealtime({
      onMessageInsert: async (msg) => {
        if (!msg) return;
        const isActive =
          state.activeKind === "direct" &&
          msg.conversation_id === state.activeConversationId;
        if (isActive) {
          if (msg.sender_id !== state.user.id) hideTypingIndicator();
          if (!state.messages.some((m) => m.id === msg.id)) {
            state.messages.push(msg);
            renderMessages();
          }
          if (msg.sender_id !== state.user.id) {
            await backend.markConversationRead(msg.conversation_id);
          }
        }
        await refreshConversations({ silent: true });
      },
      onGroupMessageInsert: async (msg) => {
        if (!msg) return;
        const isActive =
          state.activeKind === "group" &&
          msg.group_id === state.activeConversationId;
        if (isActive) {
          if (msg.sender_id !== state.user.id) hideTypingIndicator();
          if (!state.messages.some((m) => m.id === msg.id)) {
            state.messages.push(msg);
            renderMessages();
            if (msg.sender_id !== state.user.id) {
              await backend.markGroupRead(msg.group_id);
            }
          }
        }
        await refreshConversations({ silent: true });
      },
      onMessageUpdate: async (msg, kind) => {
        if (!msg) return;
        const active =
          (kind === "group" && state.activeKind === "group") ||
          (kind !== "group" && state.activeKind === "direct");
        if (!active) return;
        const belongs =
          kind === "group"
            ? msg.group_id === state.activeConversationId
            : msg.conversation_id === state.activeConversationId;
        if (!belongs) return;
        await reloadActiveMessages({ silent: true });
      },
      onReactionChange: async (payload) => {
        if (!state.activeConversationId) return;
        const targetId =
          state.activeKind === "group"
            ? payload && payload.groupMessageId
            : payload && payload.messageId;
        if (!targetId) return;
        const msg = state.messages.find((m) => m.id === targetId);
        if (!msg) return;
        await reloadActiveMessages({ silent: true });
      },
      onConversationChange: async () => {
        await refreshConversations({ silent: true });
      },
      onGroupChange: async () => {
        await refreshConversations({ silent: true });
        if (state.activeKind === "group" && state.activeConversationId) {
          const stillMember = state.groups.some(
            (g) => g.id === state.activeConversationId
          );
          if (!stillMember) {
            state.activeConversationId = null;
            state.activeKind = "direct";
            state.messages = [];
            renderActiveChatPane();
            renderMessages();
          }
        }
      },
      onTyping: handleTypingEvent
    });
  }

  function leaveApp() {
    stopTyping();
    stopPresenceHeartbeat();
    hideTypingIndicator();
    cancelVoiceRecording(true);
    state.pendingAttachments = [];
    renderAttachmentPreview();

    if (unsubRealtime) {
      unsubRealtime();
      unsubRealtime = null;
    }
    state.user = null;
    state.profile = null;
    state.conversations = [];
    state.groups = [];
    state.activeConversationId = null;
    state.activeKind = "direct";
    state.messages = [];
    state.contacts = [];
    state.contactsLoaded = false;
    state.sidebarTab = "chats";
    state.pinned = new Set();
    state.replyTo = null;
    state.editing = null;
    state.menuMessage = null;
    state.renderedMessageIds = new Set();

    $("app-view").classList.add("hidden");
    $("app-view").classList.remove("mobile-chat-open");
    $("profile-drawer").classList.add("hidden");
    $("settings-drawer").classList.add("hidden");
    $("media-lightbox").classList.add("hidden");
    $("message-menu").classList.add("hidden");
    $("reply-bar").classList.add("hidden");
    $("edit-bar").classList.add("hidden");
    document.querySelectorAll(".modal-backdrop").forEach((el) => el.classList.add("hidden"));
    $("auth-view").classList.remove("hidden");
    ["signin-password", "signup-password", "reset-password", "reset-password-confirm"].forEach((id) => {
      const field = $(id);
      if (field) field.value = "";
    });
    document.title = BASE_TITLE;
    switchAuthTab("signin");
  }

  function renderOwnHeader() {
    const p = state.profile;
    if (!p) return;
    $("me-avatar").textContent = initials(p.full_name);
    paintAvatar($("me-avatar"), p.avatar_color);
    $("me-name").textContent = p.full_name;
    $("me-username").textContent = "@" + p.username;

    const settingsAvatar = $("settings-avatar");
    if (settingsAvatar) {
      settingsAvatar.textContent = initials(p.full_name);
      paintAvatar(settingsAvatar, p.avatar_color);
    }
    const settingsName = $("settings-name");
    if (settingsName) settingsName.textContent = p.full_name;
    const settingsUsername = $("settings-username");
    if (settingsUsername) settingsUsername.textContent = "@" + p.username;
  }

  // =========================================================================
  // CONVERSATION LIST & MESSAGES RENDERING
  // =========================================================================
  async function refreshConversations(options = {}) {
    const shouldSkeleton = options.showSkeleton && !state.conversations.length && !state.groups.length;
    if (shouldSkeleton) {
      state.loadingConversations = true;
      renderConversationList();
    }
    try {
      const [directs, groups] = await Promise.all([
        backend.listConversations(),
        backend.listGroups ? backend.listGroups() : Promise.resolve([])
      ]);
      if (!state.user) return;
      state.conversations = Array.isArray(directs) ? directs : [];
      state.groups = Array.isArray(groups) ? groups : [];
      state.groupsError = false;
    } catch (err) {
      state.groupsError = true;
      if (!options.silent) showToast(err.message || "Could not refresh conversations.", true);
    } finally {
      state.loadingConversations = false;
      updateDocumentTitle();
      updateNavCounts();
      if (state.sidebarTab === "groups") renderGroupsList();
      else renderConversationList();
      updateMobileNav();
    }
  }

  function buildChatItems() {
    const directItems = state.conversations
      .filter((c) => c.otherUser)
      .map((c) => ({
        kind: "direct",
        id: c.id,
        title: c.otherUser.full_name,
        subtitle: "@" + c.otherUser.username,
        avatarColor: c.otherUser.avatar_color,
        lastSeen: c.otherUser.last_seen,
        unread: c.unreadCount || 0,
        updated_at: c.updated_at,
        lastMessage: c.lastMessage,
        peer: c.otherUser,
        raw: c
      }));

    const groupItems = state.groups.map((g) => ({
      kind: "group",
      id: g.id,
      title: g.name,
      subtitle: (g.memberCount || 1) + (g.memberCount === 1 ? " member" : " members"),
      avatarColor: g.avatar_color,
      lastSeen: null,
      unread: g.unreadCount || 0,
      updated_at: g.updated_at,
      lastMessage: g.lastMessage,
      role: g.role,
      memberCount: g.memberCount,
      members: g.members,
      raw: g
    }));

    return [...groupItems, ...directItems];
  }

  function chatItemPreview(item) {
    if (state.typing.kind === item.kind && state.typing.conversationId === item.id) {
      return { text: "typing…", typing: true };
    }
    if (item.lastMessage) {
      const prefix = messagePreviewName(item.lastMessage, item.kind);
      const body = item.lastMessage.deleted_at
        ? "This message was deleted"
        : bodyPreview(item.lastMessage.body);
      return { text: (prefix ? prefix + ": " : "") + body, typing: false };
    }
    return {
      text: item.kind === "group" ? "No messages yet • Say hello!" : item.subtitle + " • Say hello!",
      typing: false
    };
  }

  function createChatRow(item) {
    const row = document.createElement("div");
    const isActive =
      item.id === state.activeConversationId && item.kind === state.activeKind;
    row.className =
      "chat-item" +
      (isActive ? " active" : "") +
      (item.unread > 0 ? " unread" : "") +
      (item.kind === "group" ? " group-chat-item" : "");
    row.setAttribute("role", "listitem");
    row.dataset.chatId = item.id;
    row.dataset.kind = item.kind;
    if (item.kind === "direct") row.dataset.conversationId = item.id;
    if (item.kind === "direct") row.dataset.lastSeen = item.lastSeen || "";

    const avatarWrap = document.createElement("div");
    avatarWrap.className = "avatar-wrap";
    const av = document.createElement("div");
    av.className = "avatar" + (item.kind === "group" ? " group-avatar" : "");
    paintAvatar(av, item.avatarColor);
    av.textContent = initials(item.title);
    avatarWrap.appendChild(av);
    if (item.kind === "direct" && isOnline(item.lastSeen)) {
      const dot = document.createElement("span");
      dot.className = "presence-dot";
      dot.setAttribute("aria-label", "Online");
      avatarWrap.appendChild(dot);
    }

    const body = document.createElement("div");
    body.className = "chat-item-body";

    const top = document.createElement("div");
    top.className = "chat-item-top";

    const nameEl = document.createElement("span");
    nameEl.className = "chat-item-name";
    nameEl.textContent = item.title;

    const timeEl = document.createElement("span");
    timeEl.className = "chat-item-time";
    timeEl.textContent = item.lastMessage ? formatTime(item.lastMessage.created_at) : "";

    top.appendChild(nameEl);
    top.appendChild(timeEl);

    const bottom = document.createElement("div");
    bottom.className = "chat-item-bottom";

    const preview = document.createElement("span");
    preview.className = "chat-item-preview";
    const previewInfo = chatItemPreview(item);
    preview.textContent = previewInfo.text;
    if (previewInfo.typing) preview.classList.add("typing-preview");

    bottom.appendChild(preview);

    if (item.unread > 0) {
      const badge = document.createElement("span");
      badge.className = "unread-badge";
      badge.textContent = String(item.unread);
      bottom.appendChild(badge);
    }

    body.appendChild(top);
    body.appendChild(bottom);

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "chat-item-pin" + (isPinned(item.kind, item.id) ? " pinned" : "");
    pinBtn.setAttribute(
      "aria-label",
      isPinned(item.kind, item.id) ? "Unpin conversation" : "Pin conversation"
    );
    pinBtn.title = isPinned(item.kind, item.id) ? "Unpin" : "Pin";
    pinBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="' +
      (isPinned(item.kind, item.id) ? "currentColor" : "none") +
      '" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M12 17v5"/><path d="M5 17h14l-1.5-3.5V7a4.5 4.5 0 0 0-9 0v6.5z"/></svg>';
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePin(item.kind, item.id);
    });

    row.appendChild(avatarWrap);
    row.appendChild(body);
    row.appendChild(pinBtn);
    row.addEventListener("click", () => selectConversation(item.id, item.kind));
    return row;
  }

  function renderChatSkeleton(listEl, rows = 6) {
    listEl.innerHTML = "";
    for (let i = 0; i < rows; i += 1) {
      const row = document.createElement("div");
      row.className = "chat-skeleton";
      row.innerHTML =
        '<span class="skeleton-avatar shimmer"></span>' +
        '<span class="skeleton-lines"><span class="skeleton-line shimmer"></span>' +
        '<span class="skeleton-line short shimmer"></span></span>';
      listEl.appendChild(row);
    }
  }

  function renderConversationList() {
    const listEl = $("conversation-list");
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!state.user) return;

    if (state.loadingConversations) {
      renderChatSkeleton(listEl);
      return;
    }

    const q = state.searchQuery.trim().toLowerCase().replace(/^@+/, "");
    const filtered = buildChatItems().filter((item) => {
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.subtitle || "").toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sidebar-empty";
      if (q) {
        const msg = document.createElement("p");
        msg.textContent = `No chat matches "${state.searchQuery}".`;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-primary";
        btn.textContent = `Start chat with @${q}`;
        btn.addEventListener("click", () => openAddChatModal(q));
        empty.appendChild(msg);
        empty.appendChild(btn);
      } else {
        empty.innerHTML =
          '<div class="empty-mini-icon" aria-hidden="true">💬</div>' +
          "<p>No chats yet.</p>" +
          '<span class="muted-sm">Add someone by @username or create a group to get started.</span>';
        const actions = document.createElement("div");
        actions.className = "empty-mini-actions";
        const add = document.createElement("button");
        add.type = "button";
        add.className = "btn-primary btn-sm";
        add.textContent = "New chat";
        add.addEventListener("click", () => openAddChatModal(""));
        actions.appendChild(add);
        if (featureCaps().groups) {
          const group = document.createElement("button");
          group.type = "button";
          group.className = "btn-secondary btn-sm";
          group.textContent = "New group";
          group.addEventListener("click", openCreateGroupModal);
          actions.appendChild(group);
        }
        empty.appendChild(actions);
      }
      listEl.appendChild(empty);
      updateNavCounts();
      return;
    }

    filtered.sort((a, b) => {
      const pa = isPinned(a.kind, a.id) ? 1 : 0;
      const pb = isPinned(b.kind, b.id) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return new Date(b.updated_at || 0) - new Date(a.updated_at || 0);
    });

    let pinnedHeaderAdded = false;
    let allHeaderAdded = false;
    filtered.forEach((item) => {
      const pinned = isPinned(item.kind, item.id);
      if (pinned && !pinnedHeaderAdded) {
        const header = document.createElement("div");
        header.className = "chat-section-label";
        header.textContent = "Pinned";
        listEl.appendChild(header);
        pinnedHeaderAdded = true;
      }
      if (!pinned && !allHeaderAdded) {
        const header = document.createElement("div");
        header.className = "chat-section-label";
        header.textContent = pinnedHeaderAdded ? "All conversations" : "Recent";
        listEl.appendChild(header);
        allHeaderAdded = true;
      }
      listEl.appendChild(createChatRow(item));
    });

    updateNavCounts();
  }

  async function selectConversation(convId, kind = "direct") {
    const switching =
      state.activeConversationId &&
      (state.activeConversationId !== convId || state.activeKind !== kind);
    if (switching) {
      stopTyping();
      cancelVoiceRecording(true);
      state.pendingAttachments = [];
      renderAttachmentPreview();
      clearReply();
      cancelEditing();
      closeMessageMenu();
    }
    state.activeConversationId = convId;
    state.activeKind = kind;
    state.messages = [];
    state.renderedMessageIds = new Set();
    state.loadingMessages = true;
    hideTypingIndicator();
    $("app-view").classList.add("mobile-chat-open");
    updateMobileNav();
    renderConversationList();
    renderActiveChatPane();
    renderMessages();

    try {
      state.messages =
        kind === "group"
          ? await backend.listGroupMessages(convId)
          : await backend.listMessages(convId);
    } catch (err) {
      showToast(err.message || "Could not load messages.", true);
      state.messages = [];
    }
    if (state.activeConversationId !== convId || state.activeKind !== kind) return;
    state.loadingMessages = false;
    renderMessages();
    await refreshConversations({ silent: true });
    updateComposerState();
    $("message-input").focus();
  }

  async function reloadActiveMessages(options = {}) {
    if (!state.activeConversationId) return;
    const id = state.activeConversationId;
    const kind = state.activeKind;
    try {
      const messages =
        kind === "group"
          ? await backend.listGroupMessages(id)
          : await backend.listMessages(id);
      if (state.activeConversationId !== id || state.activeKind !== kind) return;
      state.messages = messages;
      renderMessages();
    } catch (err) {
      if (!options.silent) showToast(err.message || "Could not refresh messages.", true);
    }
  }

  function renderActiveChatPane() {
    const chat = activeChat();
    if (!chat) {
      $("chat-empty-state").classList.remove("hidden");
      $("chat-active").classList.add("hidden");
      $("typing-indicator").classList.add("hidden");
      return;
    }
    $("chat-empty-state").classList.add("hidden");
    $("chat-active").classList.remove("hidden");

    const isGroup = state.activeKind === "group";
    const title = isGroup ? chat.name : chat.otherUser.full_name;
    const color = isGroup ? chat.avatar_color : chat.otherUser.avatar_color;
    $("peer-avatar").textContent = initials(title);
    paintAvatar($("peer-avatar"), color);
    $("peer-avatar").classList.toggle("group-avatar", isGroup);
    $("peer-name").textContent = title;

    const online = !isGroup && isOnline(chat.otherUser.last_seen);
    const presenceDot = $("peer-presence-dot");
    presenceDot.classList.toggle("hidden", !online);
    presenceDot.setAttribute("aria-label", online ? "Online" : "Offline");

    const statusEl = $("peer-sub");
    const statusText = $("peer-status-text");
    const isTyping =
      state.typing.conversationId === chat.id && state.typing.kind === state.activeKind;
    statusEl.classList.toggle("is-typing", isTyping);
    statusEl.classList.toggle("is-online", !isTyping && online);
    if (isTyping) {
      statusText.textContent =
        isGroup && state.typing.name ? `${state.typing.name} is typing…` : "typing…";
    } else if (isGroup) {
      statusText.textContent = `${chat.memberCount || 1} members • ${
        chat.role === "owner" ? "You own this group" : "Group chat"
      }`;
    } else {
      statusText.textContent = online ? "Online" : formatPresence(chat.otherUser.last_seen);
    }
    statusEl.title = isGroup
      ? `${chat.memberCount || 1} members • Private to group members`
      : `@${chat.otherUser.username} • ${formatPresence(chat.otherUser.last_seen)} • ${
          normalizeAbout(chat.otherUser.about) || "Private chat"
        }`;

    $("chat-scope-label").textContent = isGroup ? "Group" : "Private";
    $("message-input").placeholder = isGroup
      ? `Message ${chat.name}`
      : `Message @${chat.otherUser.username}`;
    $("btn-open-contact-info").title = isGroup ? "Group info" : "Contact info";
    updateReplyBar();
    updateEditBar();
  }

  function createTickSvg(isRead) {
    const span = document.createElement("span");
    span.className = "ticks" + (isRead ? " read" : "");
    span.setAttribute("aria-label", isRead ? "Read" : "Sent");
    span.innerHTML = isRead
      ? '<svg viewBox="0 0 18 12" width="16" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M1 6.5l3.2 3.2L10.5 2"/><path d="M6.5 6.5l3.2 3.2L16 2"/></svg>'
      : '<svg viewBox="0 0 18 12" width="16" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.5l3.2 3.2L13.5 2"/></svg>';
    return span;
  }

  function renderMessageSkeleton(container) {
    for (let i = 0; i < 5; i += 1) {
      const row = document.createElement("div");
      row.className = "msg-skeleton " + (i % 2 === 0 ? "in" : "out");
      row.innerHTML =
        '<span class="skeleton-bubble shimmer"><span class="skeleton-line"></span>' +
        '<span class="skeleton-line short"></span></span>';
      container.appendChild(row);
    }
  }

  function findMessageById(id) {
    return state.messages.find((m) => m.id === id) || null;
  }

  function replyTargetName(msg) {
    if (!msg) return "Message";
    if (state.activeKind === "group") {
      return msg.sender_id === state.user.id ? "You" : msg.sender_name || "Member";
    }
    return msg.sender_id === state.user.id ? "You" : activeChat()?.otherUser?.full_name || "Contact";
  }

  function createReplyQuote(msg) {
    const target = findMessageById(msg.reply_to_id);
    const quote = document.createElement("button");
    quote.type = "button";
    quote.className = "reply-quote";
    const name = document.createElement("span");
    name.className = "reply-quote-name";
    name.textContent = replyTargetName(target);
    const text = document.createElement("span");
    text.className = "reply-quote-text";
    text.textContent = target
      ? target.deleted_at
        ? "Deleted message"
        : bodyPreview(target.body)
      : msg.reply_to_id
      ? "Original message unavailable"
      : "";
    quote.appendChild(name);
    quote.appendChild(text);
    if (target) {
      quote.addEventListener("click", () => {
        const targetRow = document.querySelector(
          '.msg-row[data-message-id="' + target.id + '"]'
        );
        if (targetRow) {
          targetRow.scrollIntoView({ behavior: "smooth", block: "center" });
          targetRow.classList.add("msg-highlight");
          setTimeout(() => targetRow.classList.remove("msg-highlight"), 1200);
        }
      });
    }
    return quote;
  }

  function createReactionsRow(message) {
    const row = document.createElement("div");
    row.className = "reaction-row";
    const reactions = Array.isArray(message.reactions) ? message.reactions : [];
    reactions.forEach((reaction) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "reaction-chip" + (reaction.mine ? " mine" : "");
      chip.title =
        (reaction.names && reaction.names.length
          ? reaction.names.join(", ")
          : "Reaction") + " reacted with " + reaction.emoji;
      chip.innerHTML =
        '<span class="reaction-emoji">' +
        reaction.emoji +
        '</span><span class="reaction-count">' +
        reaction.count +
        "</span>";
      chip.addEventListener("click", () => {
        toggleReaction(message.id, state.activeKind, reaction.emoji);
      });
      row.appendChild(chip);
    });

    const add = document.createElement("button");
    add.type = "button";
    add.className = "reaction-add";
    add.setAttribute("aria-label", "Add reaction");
    add.title = "Add reaction";
    add.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 14s1.2 1.8 3.5 1.8 3.5-1.8 3.5-1.8"/><path d="M9 9.5h.01M15 9.5h.01"/><path d="M17 3v4M15 5h4"/></svg>';
    add.addEventListener("click", (e) => {
      openMessageMenu(e, message, state.activeKind, add);
    });
    row.appendChild(add);
    return row;
  }

  function renderMessages() {
    const container = $("message-list");
    if (!container) return;
    container.innerHTML = "";
    if (!state.user || !state.activeConversationId) return;

    if (state.loadingMessages) {
      renderMessageSkeleton(container);
      return;
    }

    const chat = activeChat();
    if (chat) {
      const privacy = document.createElement("div");
      privacy.className = "privacy-pill";
      privacy.textContent =
        state.activeKind === "group"
          ? `Only the ${chat.memberCount || 1} members of this group can read these messages.`
          : `Messages in this chat are private between you and @${chat.otherUser.username}.`;
      container.appendChild(privacy);
    }

    let lastDay = "";
    state.messages.forEach((m) => {
      const dayLabel = formatDayLabel(m.created_at);
      if (dayLabel !== lastDay) {
        lastDay = dayLabel;
        const pill = document.createElement("div");
        pill.className = "date-pill";
        pill.textContent = dayLabel;
        container.appendChild(pill);
      }

      const isOut = m.sender_id === state.user.id;
      const isGroup = state.activeKind === "group";
      const deleted = Boolean(m.deleted_at);
      const media = deleted ? null : parseMedia(m.body);
      const isNew = !state.renderedMessageIds.has(m.id);

      const row = document.createElement("div");
      row.className =
        "msg-row " +
        (isOut ? "out" : "in") +
        (deleted ? " deleted" : "") +
        (isNew ? " msg-enter" : "");
      row.dataset.messageId = m.id;
      row.dataset.kind = state.activeKind;

      const stack = document.createElement("div");
      stack.className = "msg-stack";

      if (isGroup && !isOut && !deleted) {
        const senderEl = document.createElement("span");
        senderEl.className = "msg-sender";
        senderEl.textContent = m.sender_name || "Member";
        if (m.sender_color) senderEl.style.color = m.sender_color;
        stack.appendChild(senderEl);
      }

      const bubble = document.createElement("div");
      bubble.className = "bubble" + (media ? " media-bubble" : "") + (deleted ? " deleted-bubble" : "");
      if (media && media.kind === "voice") bubble.classList.add("voice-bubble");

      if (deleted) {
        const deletedText = document.createElement("span");
        deletedText.className = "deleted-text";
        deletedText.textContent = "This message was deleted";
        bubble.appendChild(deletedText);
      } else {
        if (m.reply_to_id) bubble.appendChild(createReplyQuote(m));
        if (media) {
          bubble.appendChild(renderMediaContent(media));
        } else {
          const textSpan = document.createElement("span");
          textSpan.className = "bubble-text";
          textSpan.textContent = m.body;
          bubble.appendChild(textSpan);
        }
      }

      const meta = document.createElement("span");
      meta.className = "bubble-meta";
      const timeSpan = document.createElement("span");
      timeSpan.textContent = formatTime(m.created_at);
      meta.appendChild(timeSpan);
      if (m.edited_at && !deleted) {
        const edited = document.createElement("span");
        edited.className = "edited-label";
        edited.textContent = "edited";
        meta.appendChild(edited);
      }
      if (isOut && !deleted) {
        if (isGroup) {
          const readTotal = Number(m.read_total) || 0;
          const readCount = Number(m.read_count) || 0;
          const readSpan = document.createElement("span");
          readSpan.className = "group-read";
          readSpan.title = `${readCount} of ${readTotal} members read this`;
          readSpan.appendChild(createTickSvg(readTotal > 0 && readCount >= readTotal));
          if (readTotal > 0) {
            const count = document.createElement("span");
            count.textContent = `${readCount}/${readTotal}`;
            readSpan.appendChild(count);
          }
          meta.appendChild(readSpan);
        } else {
          meta.appendChild(createTickSvg(Boolean(m.read_at)));
        }
      }

      bubble.appendChild(meta);
      stack.appendChild(bubble);

      if (!deleted && featureCaps().reactions) {
        stack.appendChild(createReactionsRow(m));
      }

      row.appendChild(stack);

      if (!deleted) {
        const menuBtn = document.createElement("button");
        menuBtn.type = "button";
        menuBtn.className = "msg-menu-btn";
        menuBtn.setAttribute("aria-label", "Message actions");
        menuBtn.title = "Message actions";
        menuBtn.innerHTML =
          '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
        menuBtn.addEventListener("click", (e) => {
          openMessageMenu(e, m, state.activeKind, menuBtn);
        });
        row.appendChild(menuBtn);

        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          openMessageMenu(e, m, state.activeKind, row);
        });
      }

      state.renderedMessageIds.add(m.id);
      container.appendChild(row);
    });

    container.scrollTop = container.scrollHeight;
  }

  function mediaBody(att) {
    return MEDIA_PREFIX + JSON.stringify(att);
  }

  async function sendChatMessage(body, options = {}) {
    if (state.activeKind === "group") {
      return backend.sendGroupMessage(state.activeConversationId, body, options);
    }
    return backend.sendMessage(state.activeConversationId, body, options);
  }

  function appendSentMessage(msg) {
    if (!msg) return;
    if (!state.messages.some((m) => m.id === msg.id)) {
      state.messages.push(msg);
      renderMessages();
    }
  }

  async function handleSendMessage() {
    if (!state.activeConversationId) return;
    const input = $("message-input");
    const text = input.value.trim();
    const kind = state.activeKind;

    if (state.editing) {
      if (!text) {
        showToast("Message cannot be empty.", true);
        return;
      }
      const editing = state.editing;
      try {
        const updated = await backend.editMessage(editing.id, text, editing.kind);
        const existing = state.messages.find((m) => m.id === editing.id);
        if (existing && updated) {
          existing.body = updated.body;
          existing.edited_at = updated.edited_at;
        } else {
          await reloadActiveMessages({ silent: true });
        }
        input.value = "";
        input.style.height = "auto";
        cancelEditing();
        renderMessages();
        await refreshConversations({ silent: true });
      } catch (err) {
        showToast(err.message || "Could not edit message.", true);
      }
      updateComposerState();
      return;
    }

    const attachments = state.pendingAttachments.slice();
    if (!text && attachments.length === 0) return;

    input.value = "";
    input.style.height = "auto";
    stopTyping();

    let sentAny = false;
    let replyConsumed = false;
    const replyToId = state.replyTo ? state.replyTo.id : null;

    const dispatch = async (body) => {
      const options = {};
      if (replyToId && !replyConsumed) {
        options.replyToId = replyToId;
        replyConsumed = true;
      }
      const msg = await sendChatMessage(body, options);
      sentAny = true;
      appendSentMessage(msg);
      return msg;
    };

    try {
      while (state.pendingAttachments.length > 0) {
        const att = state.pendingAttachments[0];
        const uploaded = await backend.uploadMedia(
          { kind, id: state.activeConversationId },
          att
        );
        const body = mediaBody(uploaded);
        if (backend.mode === "supabase" && body.length > 3900) {
          throw new Error(
            "This file is too large for the current database setup. Run the KODE Chat migration to enable Supabase Storage uploads."
          );
        }
        await dispatch(body);
        state.pendingAttachments.shift();
        renderAttachmentPreview();
      }

      if (text) await dispatch(text);

      clearReply();
      await refreshConversations({ silent: true });
    } catch (err) {
      if (!sentAny) input.value = text;
      showToast(err.message || "Failed to send message.", true);
    }
    updateComposerState();
  }

  // =========================================================================
  // SIDEBAR SECTIONS, CONTACTS & GROUPS
  // =========================================================================
  function updateNavCounts() {
    const countEl = $("nav-chats-count");
    if (countEl) {
      const unread = [...state.conversations, ...state.groups].reduce(
        (sum, conv) => sum + (conv.unreadCount || 0),
        0
      );
      if (unread > 0) {
        countEl.textContent = String(unread);
        countEl.classList.add("has-unread");
        countEl.classList.remove("hidden");
      } else {
        const total = state.conversations.length + state.groups.length;
        countEl.textContent = String(total);
        countEl.classList.remove("has-unread");
        countEl.classList.toggle("hidden", total === 0);
      }
    }
    updateMobileNav();
  }

  function updateMobileNav() {
    const countEl = $("mobile-chats-count");
    if (countEl) {
      const unread = [...state.conversations, ...state.groups].reduce(
        (sum, conv) => sum + (conv.unreadCount || 0),
        0
      );
      if (unread > 0) {
        countEl.textContent = String(unread);
        countEl.classList.remove("hidden");
      } else {
        countEl.classList.add("hidden");
      }
    }
    const settingsOpen = !$("settings-drawer").classList.contains("hidden");
    document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
      const tab = btn.dataset.mobileTab;
      const active = settingsOpen ? tab === "settings" : tab === state.sidebarTab;
      btn.classList.toggle("active", active);
    });
  }

  function setSidebarTab(tab) {
    const next = ["chats", "groups", "contacts"].includes(tab) ? tab : "chats";
    state.sidebarTab = next;

    document.querySelectorAll(".sidebar-nav-btn").forEach((btn) => {
      const active = btn.dataset.sidebarTab === next;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    $("conversation-list").classList.toggle("hidden", next !== "chats");
    $("groups-list").classList.toggle("hidden", next !== "groups");
    $("contacts-list").classList.toggle("hidden", next !== "contacts");

    const search = $("chat-search-input");
    if (search) {
      search.placeholder =
        next === "contacts" ? "Search contacts or @username" :
        next === "groups" ? "Search groups" :
        "Search chats or @username";
    }

    if (next === "chats") renderConversationList();
    if (next === "groups") renderGroupsList();
    if (next === "contacts") renderContactsList();
    updateMobileNav();
  }

  async function loadContacts() {
    try {
      state.contacts = await backend.listContacts();
    } catch (_) {
      state.contacts = [];
    }
    state.contactsLoaded = true;
    if (state.sidebarTab === "contacts") renderContactsList();
  }

  function renderContactsList() {
    const listEl = $("contacts-list");
    listEl.innerHTML = "";

    if (!state.contactsLoaded) {
      const loading = document.createElement("div");
      loading.className = "sidebar-empty";
      loading.textContent = "Loading contacts…";
      listEl.appendChild(loading);
      loadContacts();
      return;
    }

    const q = state.searchQuery.trim().toLowerCase().replace(/^@+/, "");
    const filtered = state.contacts.filter((u) => {
      if (!q) return true;
      return u.full_name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q);
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sidebar-empty";
      empty.textContent = q
        ? `No contacts match "${state.searchQuery}".`
        : "No contacts yet. Add someone by @username to start a private chat.";
      listEl.appendChild(empty);
      return;
    }

    filtered.forEach((u) => {
      const online = isOnline(u.last_seen);
      const row = document.createElement("div");
      row.className = "chat-item contact-item";
      row.setAttribute("role", "listitem");

      const avatarWrap = document.createElement("div");
      avatarWrap.className = "avatar-wrap";
      const av = document.createElement("div");
      av.className = "avatar";
      paintAvatar(av, u.avatar_color);
      av.textContent = initials(u.full_name);
      avatarWrap.appendChild(av);
      if (online) {
        const dot = document.createElement("span");
        dot.className = "presence-dot";
        avatarWrap.appendChild(dot);
      }

      const body = document.createElement("div");
      body.className = "chat-item-body";

      const top = document.createElement("div");
      top.className = "chat-item-top";
      const nameEl = document.createElement("span");
      nameEl.className = "chat-item-name";
      nameEl.textContent = u.full_name;
      const statusEl = document.createElement("span");
      statusEl.className = "contact-presence" + (online ? " online" : "");
      statusEl.textContent = online ? "Online" : "Offline";
      top.appendChild(nameEl);
      top.appendChild(statusEl);

      const bottom = document.createElement("div");
      bottom.className = "chat-item-bottom";
      const preview = document.createElement("span");
      preview.className = "chat-item-preview";
      preview.textContent = "@" + u.username;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-chip";
      btn.textContent = "Message";
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        startChatWith(u.username);
      });
      bottom.appendChild(preview);
      bottom.appendChild(btn);

      body.appendChild(top);
      body.appendChild(bottom);
      row.appendChild(avatarWrap);
      row.appendChild(body);
      row.addEventListener("click", () => startChatWith(u.username));
      listEl.appendChild(row);
    });
  }

  function renderGroupsList() {
    const listEl = $("groups-list");
    listEl.innerHTML = "";
    const groupsSupported = Boolean(featureCaps().groups);

    const header = document.createElement("div");
    header.className = "groups-toolbar";
    const label = document.createElement("span");
    label.className = "groups-toolbar-label";
    label.textContent = `${state.groups.length} ${
      state.groups.length === 1 ? "group" : "groups"
    }`;
    header.appendChild(label);
    if (groupsSupported) {
      const newBtn = document.createElement("button");
      newBtn.type = "button";
      newBtn.className = "btn-chip btn-chip-primary";
      newBtn.textContent = "+ New group";
      newBtn.addEventListener("click", openCreateGroupModal);
      header.appendChild(newBtn);
    }
    listEl.appendChild(header);

    if (state.loadingConversations) {
      renderChatSkeleton(listEl, 4);
      return;
    }

    const q = state.searchQuery.trim().toLowerCase();
    const groups = state.groups.filter(
      (g) => !q || g.name.toLowerCase().includes(q)
    );

    if (groups.length === 0) {
      const card = document.createElement("div");
      card.className = "group-empty-card";
      const title = q
        ? "No groups match your search"
        : groupsSupported
        ? "No group chats yet"
        : "Group chats update required";
      const copy = q
        ? "Try a different group name."
        : groupsSupported
        ? "Create a group, add your contacts, and everyone can talk together."
        : "Run supabase_features_migration.sql in Supabase to enable group chats. Private chats keep working normally.";
      card.innerHTML =
        '<div class="group-empty-icon" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>' +
        '<path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg></div>' +
        `<h3>${title}</h3>` +
        `<p>${copy}</p>`;

      if (groupsSupported && !q) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-primary btn-full";
        btn.textContent = "Create a group";
        btn.addEventListener("click", openCreateGroupModal);
        card.appendChild(btn);
      }
      listEl.appendChild(card);
      return;
    }

    groups
      .slice()
      .sort((a, b) => {
        const pa = isPinned("group", a.id) ? 1 : 0;
        const pb = isPinned("group", b.id) ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return new Date(b.updated_at || 0) - new Date(a.updated_at || 0);
      })
      .forEach((g) => {
        const item = {
          kind: "group",
          id: g.id,
          title: g.name,
          subtitle: (g.memberCount || 1) + (g.memberCount === 1 ? " member" : " members"),
          avatarColor: g.avatar_color,
          lastMessage: g.lastMessage,
          unread: g.unreadCount || 0,
          updated_at: g.updated_at
        };
        listEl.appendChild(createChatRow(item));
      });
  }

  // =========================================================================
  // GROUPS, REPLIES, MESSAGE ACTIONS
  // =========================================================================
  function updateReplyBar() {
    const bar = $("reply-bar");
    if (!bar) return;
    if (!state.replyTo) {
      bar.classList.add("hidden");
      return;
    }
    const target = findMessageById(state.replyTo.id);
    $("reply-bar-name").textContent = "Replying to " + replyTargetName(target || state.replyTo);
    $("reply-bar-text").textContent = target
      ? target.deleted_at
        ? "Deleted message"
        : bodyPreview(target.body)
      : bodyPreview(state.replyTo.body || "");
    bar.classList.remove("hidden");
  }

  function setReply(message) {
    if (!message) return;
    cancelEditing();
    state.replyTo = { id: message.id, body: message.body, sender_id: message.sender_id };
    updateReplyBar();
    $("message-input").focus();
  }

  function clearReply() {
    state.replyTo = null;
    updateReplyBar();
  }

  function updateEditBar() {
    const bar = $("edit-bar");
    if (!bar) return;
    if (!state.editing) {
      bar.classList.add("hidden");
      return;
    }
    $("edit-bar-text").textContent = bodyPreview(state.editing.body || "");
    bar.classList.remove("hidden");
  }

  function startEditing(message) {
    if (!message) return;
    if (message.deleted_at) return;
    if (parseMedia(message.body)) {
      showToast("Media messages cannot be edited.", true);
      return;
    }
    clearReply();
    state.editing = {
      id: message.id,
      kind: state.activeKind,
      body: message.body
    };
    const input = $("message-input");
    input.value = message.body;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
    updateEditBar();
    updateComposerState();
    input.focus();
    input.selectionStart = input.selectionEnd = input.value.length;
  }

  function cancelEditing() {
    if (!state.editing) return;
    state.editing = null;
    updateEditBar();
    const input = $("message-input");
    if (input) {
      input.value = "";
      input.style.height = "auto";
    }
    updateComposerState();
  }

  function closeMessageMenu() {
    const menu = $("message-menu");
    if (!menu) return;
    menu.classList.add("hidden");
    state.menuMessage = null;
  }

  function openMessageMenu(event, message, kind, anchorEl) {
    if (!message) return;
    const menu = $("message-menu");
    state.menuMessage = message;
    state.menuKind = kind;

    const reactionWrap = $("message-menu-reactions");
    reactionWrap.innerHTML = "";
    const caps = featureCaps();
    reactionWrap.classList.toggle("hidden", !caps.reactions);
    if (caps.reactions) {
      QUICK_REACTIONS.forEach((emoji) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "message-menu-reaction";
        btn.textContent = emoji;
        btn.setAttribute("aria-label", "React with " + emoji);
        btn.addEventListener("click", () => {
          closeMessageMenu();
          toggleReaction(message.id, kind, emoji);
        });
        reactionWrap.appendChild(btn);
      });
    }

    const isMine = message.sender_id === state.user.id;
    const isMedia = Boolean(parseMedia(message.body));
    const canEditDelete = Boolean(caps.messageActions);
    document.querySelectorAll("#message-menu [data-message-action]").forEach((btn) => {
      const action = btn.dataset.messageAction;
      let show = true;
      if (action === "reply") show = canEditDelete;
      if (action === "edit" || action === "delete") show = isMine && canEditDelete;
      if (action === "edit" && isMedia) show = false;
      if (action === "copy") show = !isMedia;
      btn.classList.toggle("hidden", !show);
      btn.onclick = async () => {
        const target = state.menuMessage;
        const targetKind = state.menuKind;
        closeMessageMenu();
        if (!target) return;
        if (action === "reply") {
          setReply(target);
        } else if (action === "copy") {
          await copyMessageText(target.body);
        } else if (action === "edit") {
          startEditing(target);
        } else if (action === "delete") {
          await deleteChatMessage(target, targetKind);
        }
      };
    });

    menu.classList.remove("hidden");
    const rect = anchorEl && anchorEl.getBoundingClientRect
      ? anchorEl.getBoundingClientRect()
      : null;
    const px = event && Number.isFinite(event.clientX)
      ? event.clientX
      : rect
      ? rect.left + rect.width / 2
      : window.innerWidth / 2;
    const py = event && Number.isFinite(event.clientY)
      ? event.clientY
      : rect
      ? rect.bottom
      : window.innerHeight / 2;
    const menuRect = menu.getBoundingClientRect();
    let left = Math.min(px + 8, window.innerWidth - menuRect.width - 10);
    let top = Math.min(py + 8, window.innerHeight - menuRect.height - 10);
    left = Math.max(10, left);
    top = Math.max(10, top);
    menu.style.left = left + "px";
    menu.style.top = top + "px";
  }

  async function toggleReaction(messageId, kind, emoji) {
    try {
      const reactions = await backend.toggleReaction({
        messageId: kind === "group" ? null : messageId,
        groupMessageId: kind === "group" ? messageId : null,
        emoji
      });
      const target = state.messages.find((m) => m.id === messageId);
      if (target) {
        target.reactions = reactions;
        renderMessages();
      }
    } catch (err) {
      showToast(err.message || "Could not update reaction.", true);
    }
  }

  async function copyMessageText(body) {
    const text = bodyPreview(body);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      showToast("Message copied.");
    } catch (_) {
      showToast("Could not copy message.", true);
    }
  }

  async function deleteChatMessage(message, kind) {
    if (!message) return;
    const ok = window.confirm("Delete this message for everyone?");
    if (!ok) return;
    try {
      const updated = await backend.deleteMessage(message.id, kind);
      const target = state.messages.find((m) => m.id === message.id);
      if (target) {
        target.deleted_at = (updated && updated.deleted_at) || new Date().toISOString();
        target.edited_at = null;
      }
      renderMessages();
      await refreshConversations({ silent: true });
      showToast("Message deleted.");
    } catch (err) {
      showToast(err.message || "Could not delete message.", true);
    }
  }

  function renderGroupMemberPicker() {
    const wrap = $("group-member-picker");
    if (!wrap) return;
    wrap.innerHTML = "";
    if (!state.contactsLoaded) {
      const loading = document.createElement("p");
      loading.className = "muted-sm";
      loading.textContent = "Loading contacts…";
      wrap.appendChild(loading);
      loadContacts().then(renderGroupMemberPicker);
      return;
    }
    if (state.contacts.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted-sm";
      empty.textContent =
        "No contacts yet. Add people by @username first, then create a group with them.";
      wrap.appendChild(empty);
      return;
    }
    state.contacts.forEach((u) => {
      const label = document.createElement("label");
      label.className = "group-member-option";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = u.id;
      input.checked = state.groupDraftMembers.has(u.id);
      input.addEventListener("change", () => {
        if (input.checked) state.groupDraftMembers.add(u.id);
        else state.groupDraftMembers.delete(u.id);
      });
      const av = document.createElement("span");
      av.className = "avatar avatar-sm";
      paintAvatar(av, u.avatar_color);
      av.textContent = initials(u.full_name);
      const meta = document.createElement("span");
      meta.className = "group-member-meta";
      const name = document.createElement("strong");
      name.textContent = u.full_name;
      const username = document.createElement("span");
      username.textContent = "@" + u.username;
      meta.appendChild(name);
      meta.appendChild(username);
      label.appendChild(input);
      label.appendChild(av);
      label.appendChild(meta);
      wrap.appendChild(label);
    });
  }

  function openCreateGroupModal() {
    const modal = $("create-group-modal");
    if (!modal) return;
    if (!featureCaps().groups) {
      showToast(
        "Group chats need the one-time KODE Chat database update. Run supabase_features_migration.sql in Supabase.",
        true
      );
      return;
    }
    state.groupDraftMembers = new Set();
    const nameInput = $("group-name-input");
    nameInput.value = "";
    $("group-create-error").classList.add("hidden");
    $("group-create-error").textContent = "";
    renderGroupMemberPicker();
    modal.classList.remove("hidden");
    setTimeout(() => nameInput.focus(), 30);
  }

  async function handleCreateGroup() {
    const name = $("group-name-input").value.trim();
    const errorEl = $("group-create-error");
    if (!name) {
      errorEl.textContent = "Please enter a group name.";
      errorEl.classList.remove("hidden");
      return;
    }
    if (state.groupDraftMembers.size === 0) {
      errorEl.textContent = "Choose at least one contact for this group.";
      errorEl.classList.remove("hidden");
      return;
    }
    errorEl.classList.add("hidden");
    const btn = $("btn-create-group");
    btn.disabled = true;
    try {
      const groupId = await backend.createGroup(
        name,
        Array.from(state.groupDraftMembers)
      );
      $("create-group-modal").classList.add("hidden");
      await refreshConversations({ silent: true });
      setSidebarTab("groups");
      await selectConversation(groupId, "group");
      showToast("Group created.");
    } catch (err) {
      errorEl.textContent = err.message || "Could not create group.";
      errorEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  }

  function openGroupInfoModal() {
    if (state.activeKind !== "group") return;
    const group = activeChat();
    if (!group) return;
    $("group-info-avatar").textContent = initials(group.name);
    paintAvatar($("group-info-avatar"), group.avatar_color);
    $("group-info-name").textContent = group.name;
    $("group-info-meta").textContent = `${group.memberCount || 1} ${
      group.memberCount === 1 ? "member" : "members"
    } • ${group.role === "owner" ? "You are the owner" : "Group chat"}`;

    const membersEl = $("group-info-members");
    membersEl.innerHTML = "";
    (group.members || []).forEach((member) => {
      const row = document.createElement("div");
      row.className = "group-info-member";
      const av = document.createElement("span");
      av.className = "avatar avatar-sm";
      paintAvatar(av, member.avatar_color);
      av.textContent = initials(member.full_name);
      const meta = document.createElement("span");
      meta.className = "group-member-meta";
      const name = document.createElement("strong");
      name.textContent =
        member.id === state.user.id ? member.full_name + " (You)" : member.full_name;
      const username = document.createElement("span");
      username.textContent = "@" + member.username;
      meta.appendChild(name);
      meta.appendChild(username);
      row.appendChild(av);
      row.appendChild(meta);
      if (member.id === group.created_by) {
        const badge = document.createElement("span");
        badge.className = "group-owner-badge";
        badge.textContent = "Owner";
        row.appendChild(badge);
      }
      membersEl.appendChild(row);
    });

    const leaveBtn = $("btn-leave-group");
    leaveBtn.textContent = group.role === "owner" ? "Leave & hand over group" : "Leave group";
    $("group-info-modal").classList.remove("hidden");
  }

  async function leaveActiveGroup() {
    if (state.activeKind !== "group") return;
    const group = activeChat();
    if (!group) return;
    const ok = window.confirm(
      group.role === "owner"
        ? "Leave this group? Ownership will pass to the longest-standing member."
        : "Leave this group?"
    );
    if (!ok) return;
    try {
      await backend.leaveGroup(group.id);
      $("group-info-modal").classList.add("hidden");
      state.activeConversationId = null;
      state.activeKind = "direct";
      state.messages = [];
      renderActiveChatPane();
      renderMessages();
      await refreshConversations({ silent: true });
      $("app-view").classList.remove("mobile-chat-open");
      showToast("You left the group.");
    } catch (err) {
      showToast(err.message || "Could not leave group.", true);
    }
  }

  function handleMobileTab(tab) {
    if (tab === "settings") {
      openSettingsDrawer();
      updateMobileNav();
      return;
    }
    $("app-view").classList.remove("mobile-chat-open");
    setSidebarTab(tab);
    updateMobileNav();
  }

  // =========================================================================
  // ATTACHMENTS
  // =========================================================================
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Could not read file."));
      reader.readAsDataURL(file);
    });
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const maxSide = 1280;
          let width = img.naturalWidth || img.width;
          let height = img.naturalHeight || img.height;
          if (!width || !height) throw new Error("Empty image.");
          if (width > maxSide || height > maxSide) {
            const scale = maxSide / Math.max(width, height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          URL.revokeObjectURL(objectUrl);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        } catch (err) {
          URL.revokeObjectURL(objectUrl);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("Could not read image."));
      };
      img.src = objectUrl;
    });
  }

  async function prepareAttachment(file) {
    const isImage = String(file.type || "").startsWith("image/");
    const kind = isImage ? "image" : "file";
    let dataUrl;

    if (isImage && !/^image\/(gif|svg\+xml)$/i.test(file.type)) {
      try {
        dataUrl = await compressImage(file);
      } catch (_) {
        dataUrl = await fileToDataUrl(file);
      }
    } else {
      dataUrl = await fileToDataUrl(file);
    }

    if (!dataUrl || dataUrl.length > MAX_MEDIA_DATA_URL) {
      throw new Error(`"${file.name}" is too large. Please choose a file under ${formatBytes(MAX_MEDIA_DATA_URL * 0.75)}.`);
    }

    return {
      kind,
      name: file.name || "attachment",
      mime: file.type || "application/octet-stream",
      size: file.size || 0,
      data: dataUrl
    };
  }

  async function handleAttachmentSelection(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (!state.activeConversationId) {
      showToast("Open a chat before attaching a file.", true);
      return;
    }

    const room = MAX_ATTACHMENT_FILES - state.pendingAttachments.length;
    if (room <= 0) {
      showToast(`You can attach up to ${MAX_ATTACHMENT_FILES} files at once.`, true);
      return;
    }

    for (const file of files.slice(0, room)) {
      try {
        const att = await prepareAttachment(file);
        if (att) state.pendingAttachments.push(att);
      } catch (err) {
        showToast(err.message || "Could not attach that file.", true);
      }
    }

    renderAttachmentPreview();
    $("attachment-input").value = "";
  }

  function updateComposerState() {
    const input = $("message-input");
    const sendBtn = $("btn-send");
    const micBtn = $("btn-mic");
    if (!input || !sendBtn || !micBtn) return;
    const hasContent = input.value.trim().length > 0 || state.pendingAttachments.length > 0;
    sendBtn.classList.toggle("hidden", !hasContent);
    micBtn.classList.toggle("hidden", hasContent);
  }

  function renderAttachmentPreview() {
    const wrap = $("attachment-preview");
    wrap.innerHTML = "";

    if (state.pendingAttachments.length === 0) {
      wrap.classList.add("hidden");
      updateComposerState();
      return;
    }

    wrap.classList.remove("hidden");
    state.pendingAttachments.forEach((att) => {
      const chip = document.createElement("div");
      chip.className = "attachment-chip";

      if (att.kind === "image") {
        const img = document.createElement("img");
        img.className = "attachment-thumb";
        img.src = att.data;
        img.alt = att.name;
        chip.appendChild(img);
      } else {
        const icon = document.createElement("span");
        icon.className = "attachment-file-icon";
        icon.innerHTML =
          '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
        chip.appendChild(icon);
      }

      const meta = document.createElement("div");
      meta.className = "attachment-chip-meta";
      const name = document.createElement("span");
      name.className = "attachment-chip-name";
      name.textContent = att.name;
      const size = document.createElement("span");
      size.className = "attachment-chip-size";
      size.textContent = formatBytes(att.size);
      meta.appendChild(name);
      meta.appendChild(size);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-remove";
      remove.setAttribute("aria-label", "Remove " + att.name);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        state.pendingAttachments = state.pendingAttachments.filter((item) => item !== att);
        renderAttachmentPreview();
      });

      chip.appendChild(meta);
      chip.appendChild(remove);
      wrap.appendChild(chip);
    });

    updateComposerState();
  }

  // =========================================================================
  // MEDIA RENDERING
  // =========================================================================
  function renderMediaContent(media) {
    if (media.kind === "image") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "media-image-wrap";
      btn.setAttribute("aria-label", "Open image preview");
      const img = document.createElement("img");
      img.className = "media-image";
      img.src = media.data;
      img.alt = media.name || "Image attachment";
      img.loading = "lazy";
      btn.appendChild(img);
      btn.addEventListener("click", () => openLightbox(media.data, media.name));
      return btn;
    }

    if (media.kind === "voice") {
      return renderVoiceBubble(media);
    }

    const link = document.createElement("a");
    link.className = "media-file";
    link.href = media.data;
    link.download = media.name || "download";

    const icon = document.createElement("span");
    icon.className = "media-file-icon";
    icon.innerHTML =
      '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

    const meta = document.createElement("span");
    meta.className = "media-file-meta";
    const name = document.createElement("span");
    name.className = "media-file-name";
    name.textContent = media.name || "Attachment";
    const size = document.createElement("span");
    size.className = "media-file-size";
    size.textContent = formatBytes(media.size);
    meta.appendChild(name);
    meta.appendChild(size);

    const download = document.createElement("span");
    download.className = "media-file-download";
    download.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

    link.appendChild(icon);
    link.appendChild(meta);
    link.appendChild(download);
    return link;
  }

  function renderVoiceBubble(media) {
    const wrap = document.createElement("div");
    wrap.className = "voice-player";

    const audio = new Audio(media.data);
    audio.preload = "metadata";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "voice-play-btn";
    playBtn.setAttribute("aria-label", "Play voice message");
    const playIcon =
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    const pauseIcon =
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
    playBtn.innerHTML = playIcon;

    const track = document.createElement("div");
    track.className = "voice-track";

    const range = document.createElement("input");
    range.type = "range";
    range.className = "voice-range";
    range.min = "0";
    range.step = "0.1";
    const storedDuration = Number(media.duration) || 0;
    range.max = String(storedDuration || 0);
    range.value = "0";

    const sub = document.createElement("div");
    sub.className = "voice-sub";
    const timeEl = document.createElement("span");
    timeEl.className = "voice-time";
    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "voice-speed-btn";
    speedBtn.textContent = "1x";

    const updateTime = () => {
      const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : storedDuration;
      timeEl.textContent = `${formatDuration(current)} / ${formatDuration(total)}`;
      if (total > 0) range.max = String(total);
      range.value = String(Math.min(current, total || current));
    };
    updateTime();

    playBtn.addEventListener("click", () => {
      if (audio.paused) {
        audio.play().catch(() => showToast("Could not play voice message.", true));
      } else {
        audio.pause();
      }
    });
    audio.addEventListener("play", () => {
      playBtn.innerHTML = pauseIcon;
      playBtn.setAttribute("aria-label", "Pause voice message");
    });
    audio.addEventListener("pause", () => {
      playBtn.innerHTML = playIcon;
      playBtn.setAttribute("aria-label", "Play voice message");
    });
    audio.addEventListener("ended", () => {
      audio.currentTime = 0;
      updateTime();
    });
    audio.addEventListener("timeupdate", updateTime);
    audio.addEventListener("loadedmetadata", updateTime);
    range.addEventListener("input", () => {
      audio.currentTime = Number(range.value) || 0;
      updateTime();
    });
    speedBtn.addEventListener("click", () => {
      const next = audio.playbackRate === 1 ? 1.5 : audio.playbackRate === 1.5 ? 2 : 1;
      audio.playbackRate = next;
      speedBtn.textContent = next + "x";
    });

    sub.appendChild(timeEl);
    sub.appendChild(speedBtn);
    track.appendChild(range);
    track.appendChild(sub);
    wrap.appendChild(playBtn);
    wrap.appendChild(track);
    return wrap;
  }

  function openLightbox(data, name) {
    $("lightbox-image").src = data;
    $("lightbox-image").alt = name || "Attachment preview";
    $("media-lightbox").classList.remove("hidden");
  }

  function closeLightbox() {
    $("media-lightbox").classList.add("hidden");
    $("lightbox-image").removeAttribute("src");
  }

  // =========================================================================
  // TYPING INDICATOR
  // =========================================================================
  function clearTypingTimer() {
    if (state.typing.timer) {
      clearTimeout(state.typing.timer);
      state.typing.timer = null;
    }
  }

  function hideTypingIndicator() {
    clearTypingTimer();
    state.typing = { conversationId: null, kind: "direct", name: "", timer: null };
    $("typing-indicator").classList.add("hidden");
    if (state.activeConversationId) renderActiveChatPane();
    renderConversationList();
    if (state.sidebarTab === "groups") renderGroupsList();
  }

  function showTypingIndicator(name) {
    $("typing-text").textContent = name ? `${name} is typing…` : "typing…";
    $("typing-indicator").classList.remove("hidden");
    if (state.activeConversationId) renderActiveChatPane();
  }

  function handleTypingEvent(payload) {
    if (!payload || !payload.conversationId) return;
    if (!state.user || payload.userId === state.user.id) return;
    if (payload.conversationId !== state.activeConversationId) return;
    if ((payload.kind || "direct") !== state.activeKind) return;

    if (!payload.isTyping) {
      if (
        state.typing.conversationId === payload.conversationId &&
        state.typing.kind === state.activeKind
      ) {
        hideTypingIndicator();
      }
      return;
    }

    const conv =
      state.activeKind === "group"
        ? state.groups.find((g) => g.id === payload.conversationId)
        : state.conversations.find((c) => c.id === payload.conversationId);
    const name =
      payload.name ||
      (conv && conv.otherUser ? conv.otherUser.full_name : "");
    clearTypingTimer();
    state.typing = {
      conversationId: payload.conversationId,
      kind: state.activeKind,
      name,
      timer: null
    };
    showTypingIndicator(name);
    state.typing.timer = setTimeout(() => {
      if (state.typing.conversationId === payload.conversationId) hideTypingIndicator();
    }, 4000);
  }

  function notifyTyping() {
    if (!state.activeConversationId || !backend) return;
    const now = Date.now();
    if (!state.typingSent || now - state.lastTypingSentAt > 2200) {
      state.typingSent = true;
      state.lastTypingSentAt = now;
      backend.setTyping(state.activeConversationId, true, state.activeKind);
    }
    if (state.typingTimer) clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => stopTyping(), 1800);
  }

  function stopTyping() {
    if (state.typingTimer) {
      clearTimeout(state.typingTimer);
      state.typingTimer = null;
    }
    if (state.typingSent && state.activeConversationId && backend) {
      state.typingSent = false;
      state.lastTypingSentAt = 0;
      backend.setTyping(state.activeConversationId, false, state.activeKind);
    }
  }

  // =========================================================================
  // PRESENCE
  // =========================================================================
  function startPresenceHeartbeat() {
    stopPresenceHeartbeat();
    if (!backend) return;

    backend.touchPresence().catch(() => {});
    state.presenceTimer = setInterval(() => {
      if (!backend || !state.user) return;
      backend.touchPresence().catch(() => {});
      pollPresence();
    }, PRESENCE_TICK_MS);

    if (!state.presenceBound) {
      state.presenceBound = true;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && backend && state.user) {
          backend.touchPresence().catch(() => {});
          pollPresence();
        }
      });
    }
  }

  async function pollPresence() {
    if (!backend || !state.user) return;
    await refreshConversations({ silent: true });
    refreshPresenceUI();
    if (state.sidebarTab === "contacts") loadContacts();
  }

  function stopPresenceHeartbeat() {
    if (state.presenceTimer) {
      clearInterval(state.presenceTimer);
      state.presenceTimer = null;
    }
  }

  function refreshPresenceUI() {
    const listEl = $("conversation-list");
    listEl.querySelectorAll(".chat-item[data-conversation-id]").forEach((row) => {
      const conv = state.conversations.find((c) => c.id === row.dataset.conversationId);
      if (!conv) return;
      const online = isOnline(conv.otherUser.last_seen);
      const dot = row.querySelector(".presence-dot");
      if (online && !dot) {
        const wrap = row.querySelector(".avatar-wrap");
        if (wrap) {
          const nextDot = document.createElement("span");
          nextDot.className = "presence-dot";
          nextDot.setAttribute("aria-label", "Online");
          wrap.appendChild(nextDot);
        }
      } else if (!online && dot) {
        dot.remove();
      }
    });

    if (!state.activeConversationId) return;
    const active = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!active) return;
    if (state.typing.conversationId !== active.id) renderActiveChatPane();
  }

  // =========================================================================
  // VOICE MESSAGES
  // =========================================================================
  function resetRecordingUI() {
    $("voice-recording-bar").classList.add("hidden");
    $("composer-normal").classList.remove("hidden");
    $("rec-timer").textContent = "0:00";
    updateComposerState();
  }

  function stopRecordingTracks() {
    if (state.recordingStream) {
      state.recordingStream.getTracks().forEach((track) => track.stop());
      state.recordingStream = null;
    }
  }

  function updateRecordingTimer() {
    const elapsed = Math.floor((Date.now() - state.recordingStartedAt) / 1000);
    $("rec-timer").textContent = formatDuration(elapsed);
    if (elapsed >= MAX_VOICE_SECONDS) stopVoiceRecording(true);
  }

  async function startVoiceRecording() {
    if (!state.activeConversationId) {
      showToast("Open a chat before recording a voice message.", true);
      return;
    }
    if (!navigator.mediaDevices || typeof MediaRecorder === "undefined") {
      showToast("Voice recording is not supported in this browser.", true);
      return;
    }
    if (state.recorder) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.recordingStream = stream;
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
      const mimeType = preferred.find((type) => MediaRecorder.isTypeSupported(type)) || "";

      let recorder;
      try {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 24000 })
          : new MediaRecorder(stream, { audioBitsPerSecond: 24000 });
      } catch (_) {
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      }

      state.recorder = recorder;
      state.recordingChunks = [];
      state.recordingSend = false;
      state.recordingStartedAt = Date.now();
      state.recordingConversationId = state.activeConversationId;
      state.recordingKind = state.activeKind;

      recorder.addEventListener("dataavailable", (event) => {
        if (event.data && event.data.size > 0) state.recordingChunks.push(event.data);
      });

      recorder.addEventListener("stop", () => {
        const shouldSend = state.recordingSend;
        const chunks = state.recordingChunks.slice();
        const duration = (Date.now() - state.recordingStartedAt) / 1000;
        const type = recorder.mimeType || "audio/webm";
        const convId = state.recordingConversationId;
        const recordingKind = state.recordingKind;

        state.recorder = null;
        state.recordingChunks = [];
        state.recordingSend = false;
        state.recordingConversationId = null;
        stopRecordingTracks();
        if (state.recordingTimer) {
          clearInterval(state.recordingTimer);
          state.recordingTimer = null;
        }
        resetRecordingUI();

        if (shouldSend && chunks.length) {
          finishVoiceRecording(new Blob(chunks, { type }), duration, convId, recordingKind);
        }
      });

      recorder.start(250);
      $("composer-normal").classList.add("hidden");
      $("voice-recording-bar").classList.remove("hidden");
      $("rec-timer").textContent = "0:00";
      state.recordingTimer = setInterval(updateRecordingTimer, 500);
    } catch (_) {
      stopRecordingTracks();
      state.recorder = null;
      resetRecordingUI();
      showToast("Microphone access was blocked. Allow mic access and try again.", true);
    }
  }

  function stopVoiceRecording(send) {
    if (!state.recorder) return;
    state.recordingSend = Boolean(send);
    if (state.recordingTimer) {
      clearInterval(state.recordingTimer);
      state.recordingTimer = null;
    }
    try {
      state.recorder.stop();
    } catch (_) {
      // ignore recorder state errors
    }
  }

  function cancelVoiceRecording(silent) {
    if (state.recorder) {
      state.recordingSend = false;
      if (state.recordingTimer) {
        clearInterval(state.recordingTimer);
        state.recordingTimer = null;
      }
      try {
        state.recorder.stop();
      } catch (_) {
        // ignore recorder state errors
      }
    } else {
      stopRecordingTracks();
      if (state.recordingTimer) {
        clearInterval(state.recordingTimer);
        state.recordingTimer = null;
      }
      resetRecordingUI();
    }
    if (!silent) showToast("Voice recording discarded.");
  }

  async function finishVoiceRecording(blob, duration, convId, kind = "direct") {
    if (!convId) return;
    if (duration < 0.6) {
      showToast("Voice message is too short.", true);
      return;
    }

    try {
      const dataUrl = await blobToDataUrl(blob);
      if (dataUrl.length > MAX_MEDIA_DATA_URL) {
        showToast("Voice message is too long. Try a shorter recording.", true);
        return;
      }

      const att = await backend.uploadMedia(
        { kind, id: convId },
        {
          kind: "voice",
          name: "Voice message",
          mime: blob.type || "audio/webm",
          size: blob.size,
          duration: Math.max(1, Math.round(duration)),
          data: dataUrl
        }
      );
      const body = mediaBody(att);
      if (backend.mode === "supabase" && body.length > 3900) {
        showToast(
          "Voice message is too large for the current database setup. Run the KODE Chat migration to enable Supabase Storage uploads.",
          true
        );
        return;
      }

      const msg =
        kind === "group"
          ? await backend.sendGroupMessage(convId, body)
          : await backend.sendMessage(convId, body);
      if (
        convId === state.activeConversationId &&
        kind === state.activeKind &&
        !state.messages.some((m) => m.id === msg.id)
      ) {
        state.messages.push(msg);
        renderMessages();
      }
      await refreshConversations({ silent: true });
    } catch (err) {
      showToast(err.message || "Could not send voice message.", true);
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Could not read recording."));
      reader.readAsDataURL(blob);
    });
  }

  // =========================================================================
  // SETTINGS
  // =========================================================================
  function syncThemeChoice() {
    const current = document.documentElement.getAttribute("data-theme") || "light";
    document.querySelectorAll(".theme-choice-btn").forEach((btn) => {
      const active = btn.dataset.themeChoice === current;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  function openSettingsDrawer() {
    const p = state.profile;
    if (p) {
      const av = $("settings-avatar");
      av.textContent = initials(p.full_name);
      paintAvatar(av, p.avatar_color);
      $("settings-name").textContent = p.full_name;
      $("settings-username").textContent = "@" + p.username;
    }
    $("settings-mode-label").textContent =
      backend && backend.mode === "supabase" ? "Supabase Realtime" : "Local Demo Mode";
    syncThemeChoice();
    $("settings-drawer").classList.remove("hidden");
    updateMobileNav();
  }

  // =========================================================================
  // ADD BY USERNAME MODAL
  // =========================================================================
  function openAddChatModal(prefill = "") {
    $("add-chat-modal").classList.remove("hidden");
    const inp = $("add-username-input");
    inp.value = prefill;
    inp.focus();
    runUserSearch(prefill);
  }

  async function runUserSearch(query) {
    const resultsEl = $("user-search-results");
    resultsEl.innerHTML = "";
    const q = api.cleanUsername(query);

    if (!q) {
      const hint = document.createElement("p");
      hint.className = "muted-sm";
      hint.textContent =
        backend.mode === "demo"
          ? "Type a username to search (try alex, maya, or sam)."
          : "Enter your friend's exact or partial @username to find them.";
      resultsEl.appendChild(hint);
      return;
    }

    try {
      const users = await backend.searchUsersByUsername(q);
      if (users.length === 0) {
        const none = document.createElement("p");
        none.className = "muted-sm";
        none.textContent = `No user found matching "@${q}".`;
        resultsEl.appendChild(none);
        return;
      }

      users.forEach((u) => {
        const row = document.createElement("div");
        row.className = "search-user-row";

        const left = document.createElement("div");
        left.className = "search-user-left";

        const av = document.createElement("div");
        av.className = "avatar";
        paintAvatar(av, u.avatar_color);
        av.textContent = initials(u.full_name);

        const meta = document.createElement("div");
        meta.className = "search-user-meta";
        const nameEl = document.createElement("strong");
        nameEl.textContent = u.full_name;
        const unameEl = document.createElement("span");
        unameEl.textContent = "@" + u.username;
        meta.appendChild(nameEl);
        meta.appendChild(unameEl);

        left.appendChild(av);
        left.appendChild(meta);

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-chip";
        btn.textContent = "Message";
        btn.addEventListener("click", () => startChatWith(u.username));

        row.appendChild(left);
        row.appendChild(btn);
        resultsEl.appendChild(row);
      });
    } catch (err) {
      showToast(err.message || "Search failed.", true);
    }
  }

  async function startChatWith(username) {
    try {
      const convId = await backend.startChatByUsername(username);
      $("add-chat-modal").classList.add("hidden");
      await refreshConversations();
      await selectConversation(convId);
    } catch (err) {
      showToast(err.message || "Could not start chat.", true);
    }
  }

  // =========================================================================
  // PROFILE DRAWER & CONTACT INFO MODAL
  // =========================================================================
  function openProfileDrawer() {
    const p = state.profile;
    if (!p) return;
    state.profileColor = p.avatar_color || api.AVATAR_COLORS[0];
    $("profile-avatar-lg").textContent = initials(p.full_name);
    paintAvatar($("profile-avatar-lg"), state.profileColor);
    $("profile-name").value = p.full_name;
    $("profile-username").value = p.username;
    $("profile-about").value = normalizeAbout(p.about);
    $("new-password").value = "";

    renderColorPicker($("profile-color-picker"), state.profileColor, (c) => {
      state.profileColor = c;
      paintAvatar($("profile-avatar-lg"), c);
    });

    $("profile-drawer").classList.remove("hidden");
  }

  function openContactInfoModal() {
    if (state.activeKind === "group") {
      openGroupInfoModal();
      return;
    }
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv) return;
    const p = conv.otherUser;
    $("contact-info-avatar").textContent = initials(p.full_name);
    paintAvatar($("contact-info-avatar"), p.avatar_color);
    $("contact-info-name").textContent = p.full_name;
    $("contact-info-username").textContent = "@" + p.username;
    const statusEl = $("contact-info-status");
    statusEl.textContent = formatPresence(p.last_seen);
    statusEl.classList.toggle("online", isOnline(p.last_seen));
    $("contact-info-about").textContent = normalizeAbout(p.about) || DEFAULT_ABOUT;
    $("contact-info-modal").classList.remove("hidden");
  }

  function openSupabaseModal() {
    const cfg = api.getStoredConfig();
    $("cfg-supabase-url").value = cfg.url || "";
    $("cfg-supabase-key").value = cfg.anonKey || "";
    $("supabase-modal").classList.remove("hidden");
  }

  // =========================================================================
  // INITIALIZATION & EVENT BINDINGS
  // =========================================================================
  async function bootBackend() {
    // Read the auth redirect payload before the Supabase client consumes it.
    const rawHash = window.location.hash || "";
    let hashParams = new URLSearchParams();
    let queryParams = new URLSearchParams();
    try {
      hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
    } catch (_) {
      hashParams = new URLSearchParams();
    }
    try {
      queryParams = new URLSearchParams(window.location.search || "");
    } catch (_) {
      queryParams = new URLSearchParams();
    }
    const redirectType = hashParams.get("type") || queryParams.get("type");
    const redirectError =
      hashParams.get("error_description") ||
      hashParams.get("error") ||
      queryParams.get("error_description") ||
      queryParams.get("error");
    if (redirectError) {
      state.authRedirectNotice = String(redirectError);
    }
    if (redirectType === "recovery") state.recoveryMode = true;
    const cameFromSignup = redirectType === "signup" || redirectType === "email";

    try {
      backend = api.createActiveBackend();
    } catch (err) {
      showToast(err.message, true);
      api.saveStoredConfig("", "");
      backend = api.createActiveBackend();
    }
    updateModeIndicators();

    if (backend.onAuthStateChange) {
      backend.onAuthStateChange((event) => {
        if (event === "PASSWORD_RECOVERY") {
          state.recoveryMode = true;
          enterRecoveryMode();
        }
      });
    }

    try {
      const session = await backend.init();
      if (window.location.hash) {
        try {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch (_) {
          // ignore
        }
      }

      if (state.recoveryMode) {
        if (session) {
          enterRecoveryMode();
        } else {
          leaveApp();
          showAuthScreen("forgot");
          setAuthError("This password reset link is invalid or expired. Request a new one.");
        }
        return;
      }

      if (session) {
        await enterApp(session);
        if (cameFromSignup) showToast("Email confirmed — welcome to KODE Chat!");
      } else {
        leaveApp();
        if (state.authRedirectNotice) {
          setAuthError(state.authRedirectNotice);
        } else if (cameFromSignup) {
          showToast("Email confirmed. Please sign in.");
        }
      }
    } catch (err) {
      showToast("Session restore error: " + (err.message || err), true);
      leaveApp();
    } finally {
      hideBootSplash();
    }
  }

  function bindEvents() {
    // Password visibility toggles
    document.querySelectorAll(".toggle-pw").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = $(btn.dataset.target);
        const show = target.type === "password";
        target.type = show ? "text" : "password";
        btn.textContent = show ? "Hide" : "Show";
        btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      });
    });

    // Auth tabs
    document.querySelectorAll(".auth-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchAuthTab(tab.dataset.tab));
    });

    // Sign In with password
    $("form-signin").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAuthError("");
      try {
        const res = await backend.signInWithPassword({
          identifier: $("signin-identifier").value,
          password: $("signin-password").value
        });
        $("signin-password").value = "";
        await enterApp(res);
      } catch (err) {
        const message = err.message || "Sign in failed.";
        if (/email not confirmed/i.test(message)) {
          const identifier = $("signin-identifier").value.trim();
          if (identifier.includes("@")) {
            const email = identifier.toLowerCase();
            showConfirmEmailScreen(
              email,
              "Your account is waiting for email confirmation. We can send a new confirmation link to " +
                email +
                "."
            );
            return;
          }
          setAuthError(
            "This account’s email is not confirmed yet. Check your inbox for the confirmation link, then sign in."
          );
          return;
        }
        setAuthError(message);
      }
    });

    // Sign Up (name + username + email + password)
    $("form-signup").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAuthError("");
      try {
        const res = await backend.signUp({
          fullName: $("signup-name").value,
          username: $("signup-username").value,
          email: $("signup-email").value,
          password: $("signup-password").value,
          avatarColor: state.signupColor
        });
        if (res && res.needsConfirmation) {
          $("signup-password").value = "";
          showConfirmEmailScreen(res.email);
          return;
        }
        $("signup-password").value = "";
        await enterApp(res);
        showToast("Account created! Welcome to KODE Chat.");
      } catch (err) {
        setAuthError(err.message || "Could not create account.");
      }
    });

    // Forgot password
    $("btn-forgot-password").addEventListener("click", openForgotPassword);

    $("form-forgot").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAuthError("");
      const email = $("forgot-email").value.trim();
      try {
        const res = await backend.requestPasswordReset({ email });
        if (res && res.demo) {
          state.resetContext = { demo: true, email: res.email, username: res.username };
          showAuthScreen("reset");
          showToast("Demo Mode: choose a new password for @" + res.username + ".");
          return;
        }
        showAuthMessage({
          title: "Check your email",
          text:
            "If an account exists for " +
            email +
            ", we sent a password reset link. Open it on this device to choose a new password.",
          actionLabel: "Resend reset email",
          onAction: async () => {
            try {
              await backend.requestPasswordReset({ email });
              showToast("Password reset email sent again.");
            } catch (err) {
              setAuthError(err.message || "Could not resend the reset email.");
            }
          }
        });
      } catch (err) {
        setAuthError(err.message || "Could not send the password reset email.");
      }
    });

    $("form-reset").addEventListener("submit", async (e) => {
      e.preventDefault();
      setAuthError("");
      const newPassword = $("reset-password").value;
      const confirmPassword = $("reset-password-confirm").value;
      if (!newPassword || newPassword.length < 6) {
        setAuthError("New password must be at least 6 characters.");
        return;
      }
      if (newPassword !== confirmPassword) {
        setAuthError("The two passwords do not match.");
        return;
      }
      try {
        await backend.updatePassword({ newPassword });
        state.recoveryMode = false;
        state.resetContext = null;
        $("reset-password").value = "";
        $("reset-password-confirm").value = "";
        const session = await backend.init();
        if (session) {
          await enterApp(session);
          showToast("Password updated. You are signed in.");
        } else {
          leaveApp();
          showAuthScreen("signin");
          showToast("Password updated. Please sign in with your new password.");
        }
      } catch (err) {
        setAuthError(err.message || "Could not update your password.");
      }
    });

    $("btn-forgot-back").addEventListener("click", () => switchAuthTab("signin"));
    $("btn-reset-cancel").addEventListener("click", async () => {
      state.recoveryMode = false;
      state.resetContext = null;
      if (backend && backend.mode === "supabase") {
        try {
          await backend.signOut();
        } catch (_) {
          // ignore
        }
      }
      leaveApp();
      showAuthScreen("signin");
    });
    $("btn-auth-message-back").addEventListener("click", () => switchAuthTab("signin"));

    // Header & Sidebar controls
    document.querySelectorAll(".theme-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", toggleTheme);
    });

    document.querySelectorAll(".theme-choice-btn").forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
    });

    document.querySelectorAll(".sidebar-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => setSidebarTab(btn.dataset.sidebarTab));
    });

    $("btn-open-settings").addEventListener("click", openSettingsDrawer);
    $("btn-close-settings").addEventListener("click", () => {
      $("settings-drawer").classList.add("hidden");
      updateMobileNav();
    });
    $("btn-settings-edit-profile").addEventListener("click", () => {
      $("settings-drawer").classList.add("hidden");
      openProfileDrawer();
    });
    $("btn-settings-supabase").addEventListener("click", () => {
      $("settings-drawer").classList.add("hidden");
      openSupabaseModal();
    });
    $("btn-settings-logout").addEventListener("click", async () => {
      $("settings-drawer").classList.add("hidden");
      await backend.signOut();
      leaveApp();
      showToast("Signed out.");
    });

    $("btn-logout").addEventListener("click", async () => {
      await backend.signOut();
      leaveApp();
      showToast("Signed out.");
    });

    $("btn-open-profile").addEventListener("click", openProfileDrawer);
    $("btn-close-profile").addEventListener("click", () => {
      $("profile-drawer").classList.add("hidden");
    });

    $("form-profile").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const updated = await backend.updateProfile({
          fullName: $("profile-name").value,
          username: $("profile-username").value,
          about: $("profile-about").value,
          avatarColor: state.profileColor
        });
        state.profile = updated;
        renderOwnHeader();
        showToast("Profile updated!");
      } catch (err) {
        showToast(err.message || "Failed to update profile.", true);
      }
    });

    $("form-change-password").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await backend.updatePassword({ newPassword: $("new-password").value });
        $("new-password").value = "";
        showToast("Password updated successfully.");
      } catch (err) {
        showToast(err.message || "Failed to update password.", true);
      }
    });

    // Search chats, contacts, or groups
    $("chat-search-input").addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      if (state.sidebarTab === "contacts") renderContactsList();
      else if (state.sidebarTab === "groups") renderGroupsList();
      else renderConversationList();
    });

    // Add chat by username modal
    $("btn-new-chat").addEventListener("click", () => openAddChatModal(""));
    $("btn-open-add-chat").addEventListener("click", () => openAddChatModal(""));
    $("btn-empty-add-chat").addEventListener("click", () => openAddChatModal(""));
    $("btn-quick-add-banner").addEventListener("click", () => openAddChatModal(""));

    $("add-username-input").addEventListener("input", (e) => {
      runUserSearch(e.target.value);
    });

    $("form-add-by-username").addEventListener("submit", (e) => {
      e.preventDefault();
      startChatWith($("add-username-input").value);
    });

    // Active chat controls
    $("btn-mobile-back").addEventListener("click", () => {
      stopTyping();
      cancelVoiceRecording(true);
      hideTypingIndicator();
      $("app-view").classList.remove("mobile-chat-open");
      updateMobileNav();
    });
    $("btn-open-contact-info").addEventListener("click", openContactInfoModal);

    // Composer context bars
    $("btn-cancel-reply").addEventListener("click", clearReply);
    $("btn-cancel-edit").addEventListener("click", cancelEditing);

    // Groups
    $("btn-create-group").addEventListener("click", handleCreateGroup);
    $("btn-leave-group").addEventListener("click", leaveActiveGroup);
    $("group-name-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleCreateGroup();
      }
    });

    // Dedicated mobile navigation
    document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => handleMobileTab(btn.dataset.mobileTab));
    });

    // Migration banner dismiss
    $("btn-migration-dismiss").addEventListener("click", () => {
      try {
        localStorage.setItem(MIGRATION_NOTICE_KEY, "1");
      } catch (_) {
        // ignore storage limits
      }
      updateMigrationBanner();
    });

    // Message composer
    $("btn-send").addEventListener("click", handleSendMessage);
    const msgInput = $("message-input");
    msgInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSendMessage();
      }
    });
    msgInput.addEventListener("input", () => {
      msgInput.style.height = "auto";
      msgInput.style.height = Math.min(msgInput.scrollHeight, 120) + "px";
      updateComposerState();
      notifyTyping();
    });
    msgInput.addEventListener("blur", () => stopTyping());

    // Attachments & voice messages
    $("btn-attach").addEventListener("click", () => {
      if (!state.activeConversationId) {
        showToast("Open a chat before attaching a file.", true);
        return;
      }
      $("attachment-input").click();
    });
    $("attachment-input").addEventListener("change", (e) => {
      handleAttachmentSelection(e.target.files);
    });
    $("btn-mic").addEventListener("click", startVoiceRecording);
    $("btn-cancel-voice").addEventListener("click", () => cancelVoiceRecording(false));
    $("btn-send-voice").addEventListener("click", () => stopVoiceRecording(true));

    // Emoji popover
    $("btn-emoji").addEventListener("click", (e) => {
      e.stopPropagation();
      $("emoji-popover").classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      if (!$("emoji-popover").contains(e.target) && e.target !== $("btn-emoji")) {
        $("emoji-popover").classList.add("hidden");
      }
      const menu = $("message-menu");
      if (
        menu &&
        !menu.classList.contains("hidden") &&
        !menu.contains(e.target) &&
        !e.target.closest(".msg-menu-btn") &&
        !e.target.closest(".reaction-add")
      ) {
        closeMessageMenu();
      }
    });

    // Supabase setup modal
    $("btn-auth-supabase").addEventListener("click", openSupabaseModal);
    $("btn-open-supabase").addEventListener("click", openSupabaseModal);

    $("form-supabase-config").addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = $("cfg-supabase-url").value.trim();
      const key = $("cfg-supabase-key").value.trim();
      if (!url || !key) {
        showToast("Please provide both Project URL and Anon Key.", true);
        return;
      }
      if (backend && state.user) await backend.signOut();
      api.saveStoredConfig(url, key);
      $("supabase-modal").classList.add("hidden");
      await bootBackend();
      showToast("Connected to Supabase!");
    });

    $("btn-reset-demo").addEventListener("click", async () => {
      if (backend && state.user) await backend.signOut();
      api.saveStoredConfig("", "");
      $("supabase-modal").classList.add("hidden");
      await bootBackend();
      showToast("Switched to Local Demo Mode.");
    });

    // Generic modal close
    document.querySelectorAll(".modal-close").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(btn.dataset.close).classList.add("hidden");
      });
    });
    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) backdrop.classList.add("hidden");
      });
    });

    // Media lightbox
    $("btn-close-lightbox").addEventListener("click", closeLightbox);
    $("media-lightbox").addEventListener("click", (e) => {
      if (e.target === $("media-lightbox")) closeLightbox();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("message-menu").classList.contains("hidden")) {
        closeMessageMenu();
        return;
      }
      if (!$("media-lightbox").classList.contains("hidden")) {
        closeLightbox();
        return;
      }
      if (state.recorder) {
        cancelVoiceRecording(false);
        return;
      }
      if (!$("settings-drawer").classList.contains("hidden")) {
        $("settings-drawer").classList.add("hidden");
        updateMobileNav();
        return;
      }
      if (!$("profile-drawer").classList.contains("hidden")) {
        $("profile-drawer").classList.add("hidden");
        return;
      }
      const openModal = document.querySelector(".modal-backdrop:not(.hidden)");
      if (openModal) openModal.classList.add("hidden");
    });
  }

  // =========================================================================
  // BOOTSTRAP
  // =========================================================================
 
document.addEventListener("DOMContentLoaded", () => {
    // Hide both views while checking the saved login session
    $("auth-view").classList.add("hidden");
    $("app-view").classList.add("hidden");

    const footerYear = $("footer-year");
    if (footerYear) footerYear.textContent = String(new Date().getFullYear());

    applyTheme(localStorage.getItem(THEME_KEY) || "light");

    renderColorPicker($("signup-color-picker"), state.signupColor, (c) => {
      state.signupColor = c;
    });

    initEmojiPicker();
    bindEvents();

    // Restore the existing login session
    bootBackend();
  });
})();
