/**
 * KODE Chat Backend Adapter
 * Supports two seamless modes:
 * 1. SupabaseBackend — real Postgres + Auth + OTP + Realtime when configured.
 * 2. DemoBackend — full localStorage + BroadcastChannel simulation when Supabase
 *    credentials are not yet set, so you can test every feature immediately.
 *
 * NOTE: The storage keys and the `WHATSCHAT_CONFIG` / `WhatsChatAPI` global names
 * are intentionally retained from the original build. Changing them would orphan
 * existing demo accounts, chat history, saved themes and Supabase settings.
 */
(function () {
  const LS_CONFIG_KEY = "whatschat_supabase_config_v1";
  const LS_DEMO_DB_KEY = "whatschat_demo_db_v1";
  const LS_DEMO_SESSION_KEY = "whatschat_demo_session_v1";
  const BC_CHANNEL_NAME = "whatschat_demo_sync_v1";
  const MEDIA_PREFIX = "KODE_MEDIA::";
  const STORAGE_BUCKET = "chat-media";

  // Additive-only shape upgrade so existing demo databases keep working.
  function upgradeDb(db) {
    if (!db || typeof db !== "object") return db;
    if (!Array.isArray(db.users)) db.users = [];
    if (!Array.isArray(db.contacts)) db.contacts = [];
    if (!Array.isArray(db.conversations)) db.conversations = [];
    if (!Array.isArray(db.messages)) db.messages = [];
    if (!Array.isArray(db.groups)) db.groups = [];
    if (!Array.isArray(db.group_members)) db.group_members = [];
    if (!Array.isArray(db.group_messages)) db.group_messages = [];
    if (!Array.isArray(db.message_reactions)) db.message_reactions = [];
    if (!db.otps || typeof db.otps !== "object") db.otps = {};
    db.messages.forEach((m) => {
      if (m.reply_to_id === undefined) m.reply_to_id = null;
      if (m.edited_at === undefined) m.edited_at = null;
      if (m.deleted_at === undefined) m.deleted_at = null;
    });
    return db;
  }

  const AVATAR_COLORS = [
    "#00B879",
    "#009B65",
    "#0E7490",
    "#2563EB",
    "#7C3AED",
    "#DB2777",
    "#EA580C",
    "#64748B"
  ];

  function cleanUsername(raw) {
    return String(raw || "")
      .trim()
      .replace(/^@+/, "")
      .toLowerCase();
  }

  function isValidUsername(u) {
    return /^[a-z0-9_]{3,24}$/.test(u);
  }

  function isValidEmail(e) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
  }

  function genId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function genOtp() {
    return String(Math.floor(100000 + Math.random() * 900000));
  }

  async function hashPassword(password) {
    const text = "wc_salt_v1:" + String(password);
    if (window.crypto && window.crypto.subtle && window.TextEncoder) {
      const bytes = new TextEncoder().encode(text);
      const digest = await window.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Lightweight fallback for non-secure file:// contexts
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return "fnv1a_" + (h >>> 0).toString(16);
  }

  function getStoredConfig() {
    const fileCfg = window.WHATSCHAT_CONFIG || {};
    let lsCfg = {};
    try {
      const raw = localStorage.getItem(LS_CONFIG_KEY);
      if (raw) lsCfg = JSON.parse(raw);
    } catch (_) {
      lsCfg = {};
    }
    // An explicit demo choice must win over the bundled config, otherwise the
    // "Use Demo Mode" button could never take effect.
    if (lsCfg && lsCfg.DEMO === true) {
      return { url: "", anonKey: "" };
    }
    return {
      url: (lsCfg.SUPABASE_URL || fileCfg.SUPABASE_URL || "").trim(),
      anonKey: (lsCfg.SUPABASE_ANON_KEY || fileCfg.SUPABASE_ANON_KEY || "").trim()
    };
  }

  function saveStoredConfig(url, anonKey) {
    const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
    const cleanKey = String(anonKey || "").trim();
    if (!cleanUrl && !cleanKey) {
      localStorage.setItem(LS_CONFIG_KEY, JSON.stringify({ DEMO: true }));
    } else {
      localStorage.setItem(
        LS_CONFIG_KEY,
        JSON.stringify({ SUPABASE_URL: cleanUrl, SUPABASE_ANON_KEY: cleanKey })
      );
    }
  }

  // =========================================================================
  // DEMO BACKEND (localStorage + BroadcastChannel)
  // =========================================================================
  function createDemoBackend() {
    let currentUserId = null;
    let resetUserId = null;
    let bc = null;
    let listeners = [];

    function readDb() {
      try {
        const raw = localStorage.getItem(LS_DEMO_DB_KEY);
        if (raw) return upgradeDb(JSON.parse(raw));
      } catch (_) {
        // ignore parse errors
      }
      return null;
    }

    async function ensureSeededDb() {
      let db = readDb();
      if (db && Array.isArray(db.users) && db.users.length > 0) return db;

      const demoPwHash = await hashPassword("password123");
      const now = Date.now();
      const alexId = "demo-alex-0001";
      const mayaId = "demo-maya-0002";
      const samId = "demo-sam-0003";

      db = {
        users: [
          {
            id: alexId,
            username: "alex",
            full_name: "Alex Rivera",
            email: "alex@example.com",
            passwordHash: demoPwHash,
            about: "Building things & sipping coffee.",
            avatar_color: "#027eb5",
            verified: true,
            last_seen: new Date(now - 60_000).toISOString(),
            created_at: new Date(now - 86_400_000).toISOString()
          },
          {
            id: mayaId,
            username: "maya",
            full_name: "Maya Lin",
            email: "maya@example.com",
            passwordHash: demoPwHash,
            about: "Available for private chats!",
            avatar_color: "#7c4dff",
            verified: true,
            last_seen: new Date(now - 180_000).toISOString(),
            created_at: new Date(now - 86_400_000).toISOString()
          },
          {
            id: samId,
            username: "sam",
            full_name: "Sam Patel",
            email: "sam@example.com",
            passwordHash: demoPwHash,
            about: "At work",
            avatar_color: "#e91e63",
            verified: true,
            last_seen: new Date(now - 600_000).toISOString(),
            created_at: new Date(now - 86_400_000).toISOString()
          }
        ],
        otps: {},
        contacts: [],
        conversations: [],
        messages: [],
        groups: [],
        group_members: [],
        group_messages: [],
        message_reactions: []
      };
      localStorage.setItem(LS_DEMO_DB_KEY, JSON.stringify(db));
      return db;
    }

    function writeDb(db) {
      localStorage.setItem(LS_DEMO_DB_KEY, JSON.stringify(db));
    }

    function broadcast(event) {
      if (bc) {
        try {
          bc.postMessage(event);
        } catch (_) {
          // ignore
        }
      }
    }

    function toPublicProfile(u) {
      if (!u) return null;
      return {
        id: u.id,
        username: u.username,
        full_name: u.full_name,
        about: u.about,
        avatar_color: u.avatar_color,
        last_seen: u.last_seen
      };
    }

    function getSessionUser(db) {
      if (!currentUserId) return null;
      return db.users.find((u) => u.id === currentUserId) || null;
    }

    function reactionSummary(db, targetField, targetId) {
      const groups = new Map();
      db.message_reactions
        .filter((r) => r[targetField] === targetId)
        .forEach((r) => {
          const user = db.users.find((u) => u.id === r.user_id);
          if (!groups.has(r.emoji)) {
            groups.set(r.emoji, {
              emoji: r.emoji,
              count: 0,
              userIds: [],
              names: [],
              mine: false
            });
          }
          const item = groups.get(r.emoji);
          item.count += 1;
          item.userIds.push(r.user_id);
          item.names.push(user ? user.full_name : "Someone");
          if (r.user_id === currentUserId) item.mine = true;
        });
      return Array.from(groups.values());
    }

    function withReactions(db, message, targetField) {
      if (!message) return message;
      return {
        ...message,
        reactions: reactionSummary(db, targetField, message.id)
      };
    }

    function groupMessageView(db, m) {
      const sender = db.users.find((u) => u.id === m.sender_id);
      return withReactions(db, {
        ...m,
        sender_name: sender ? sender.full_name : "Member",
        sender_username: sender ? sender.username : "",
        sender_color: sender ? sender.avatar_color : "#00B879"
      }, "group_message_id");
    }

    function requireMembership(db, groupId) {
      return db.group_members.some(
        (gm) => gm.group_id === groupId && gm.user_id === currentUserId
      );
    }

    return {
      mode: "demo",
      capabilities: {
        groups: true,
        messageActions: true,
        reactions: true,
        storage: false
      },

      async init() {
        const db = await ensureSeededDb();
        try {
          currentUserId = localStorage.getItem(LS_DEMO_SESSION_KEY);
        } catch (_) {
          currentUserId = null;
        }
        const user = getSessionUser(db);
        if (!user) {
          currentUserId = null;
          return null;
        }
        user.last_seen = new Date().toISOString();
        writeDb(db);
        return { user: { id: user.id, email: user.email }, profile: toPublicProfile(user) };
      },

      async signUp({ fullName, username, email, password, avatarColor }) {
        const db = await ensureSeededDb();
        const uname = cleanUsername(username);
        const cleanEmail = String(email || "").trim().toLowerCase();
        const cleanName = String(fullName || "").trim();

        if (!cleanName) throw new Error("Please enter your full name.");
        if (!isValidUsername(uname)) {
          throw new Error("Username must be 3–24 characters (lowercase letters, numbers, underscores).");
        }
        if (!isValidEmail(cleanEmail)) throw new Error("Please enter a valid email address.");
        if (!password || password.length < 6) {
          throw new Error("Password must be at least 6 characters.");
        }

        if (db.users.some((u) => u.username === uname)) {
          throw new Error("That username is already taken. Try another one.");
        }
        if (db.users.some((u) => u.email === cleanEmail)) {
          throw new Error("An account with this email already exists.");
        }

        const pwHash = await hashPassword(password);
        const color = avatarColor || AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
        const user = {
          id: genId(),
          username: uname,
          full_name: cleanName,
          email: cleanEmail,
          passwordHash: pwHash,
          about: "Hey there! I am using KODE Chat.",
          avatar_color: color,
          verified: true,
          last_seen: new Date().toISOString(),
          created_at: new Date().toISOString()
        };
        db.users.push(user);
        currentUserId = user.id;
        localStorage.setItem(LS_DEMO_SESSION_KEY, user.id);
        writeDb(db);

        return {
          needsOtp: false,
          user: { id: user.id, email: user.email },
          profile: toPublicProfile(user)
        };
      },

      async signInWithPassword({ identifier, password }) {
        const db = await ensureSeededDb();
        const clean = String(identifier || "").trim().toLowerCase();
        const uname = cleanUsername(clean);
        const user = db.users.find((u) => u.email === clean || u.username === uname);
        if (!user) throw new Error("No account found with that username or email.");

        const pwHash = await hashPassword(password);
        if (user.passwordHash !== pwHash) {
          throw new Error("Incorrect password. Please try again.");
        }

        user.verified = true;
        currentUserId = user.id;
        user.last_seen = new Date().toISOString();
        localStorage.setItem(LS_DEMO_SESSION_KEY, user.id);
        writeDb(db);
        return {
          needsOtp: false,
          user: { id: user.id, email: user.email },
          profile: toPublicProfile(user)
        };
      },

      async requestPasswordReset({ email }) {
        const db = await ensureSeededDb();
        const clean = String(email || "").trim().toLowerCase();
        const uname = cleanUsername(clean);
        const user = db.users.find((u) => u.email === clean || u.username === uname);
        if (!user) throw new Error("No account found with that email address.");
        resetUserId = user.id;
        return { email: user.email, username: user.username, demo: true };
      },

      async resendConfirmation() {
        return { demo: true };
      },

      onAuthStateChange() {
        return () => {};
      },

      async requestOtp({ identifier }) {
        const db = await ensureSeededDb();
        const clean = String(identifier || "").trim().toLowerCase();
        const uname = cleanUsername(clean);
        const user = db.users.find((u) => u.email === clean || u.username === uname);
        if (!user) throw new Error("No account found with that username or email.");

        const code = genOtp();
        db.otps[user.email] = {
          code,
          type: "email",
          expiresAt: Date.now() + 10 * 60_000
        };
        writeDb(db);
        return { email: user.email, otpType: "email", demoOtp: code };
      },

      async verifyOtp({ email, token }) {
        const db = await ensureSeededDb();
        const cleanEmail = String(email || "").trim().toLowerCase();
        const record = db.otps[cleanEmail];
        if (!record) throw new Error("No active OTP found. Please request a new code.");
        if (Date.now() > record.expiresAt) throw new Error("OTP code expired. Please resend a new code.");
        if (String(token || "").trim() !== record.code) {
          throw new Error("Invalid 6-digit OTP code. Please check and try again.");
        }

        const user = db.users.find((u) => u.email === cleanEmail);
        if (!user) throw new Error("Account not found.");

        user.verified = true;
        user.last_seen = new Date().toISOString();
        delete db.otps[cleanEmail];
        currentUserId = user.id;
        localStorage.setItem(LS_DEMO_SESSION_KEY, user.id);
        writeDb(db);

        return {
          user: { id: user.id, email: user.email },
          profile: toPublicProfile(user)
        };
      },

      async resendOtp({ email, otpType }) {
        const db = await ensureSeededDb();
        const cleanEmail = String(email || "").trim().toLowerCase();
        const code = genOtp();
        db.otps[cleanEmail] = {
          code,
          type: otpType || "email",
          expiresAt: Date.now() + 10 * 60_000
        };
        writeDb(db);
        return { demoOtp: code };
      },

      async signOut() {
        currentUserId = null;
        localStorage.removeItem(LS_DEMO_SESSION_KEY);
      },

      async updateProfile({ fullName, username, about, avatarColor }) {
        const db = await ensureSeededDb();
        const me = getSessionUser(db);
        if (!me) throw new Error("Not signed in.");

        const uname = cleanUsername(username);
        const cleanName = String(fullName || "").trim();
        if (!cleanName) throw new Error("Display name cannot be empty.");
        if (!isValidUsername(uname)) {
          throw new Error("Username must be 3–24 characters (lowercase letters, numbers, underscores).");
        }
        if (db.users.some((u) => u.username === uname && u.id !== me.id)) {
          throw new Error("That username is already taken.");
        }

        me.full_name = cleanName;
        me.username = uname;
        me.about = String(about || "").trim() || "Hey there! I am using KODE Chat.";
        if (avatarColor) me.avatar_color = avatarColor;
        me.last_seen = new Date().toISOString();
        writeDb(db);
        broadcast({ type: "profile_update", userId: me.id });
        return toPublicProfile(me);
      },

      async updatePassword({ newPassword }) {
        const db = await ensureSeededDb();
        const me = getSessionUser(db) || db.users.find((u) => u.id === resetUserId);
        if (!me) throw new Error("Not signed in.");
        if (!newPassword || newPassword.length < 6) {
          throw new Error("New password must be at least 6 characters.");
        }
        me.passwordHash = await hashPassword(newPassword);
        resetUserId = null;
        writeDb(db);
      },

      async searchUsersByUsername(query) {
        const db = await ensureSeededDb();
        const q = cleanUsername(query);
        if (!q) return [];
        return db.users
          .filter((u) => u.id !== currentUserId && u.verified && (u.username.includes(q) || u.full_name.toLowerCase().includes(q)))
          .slice(0, 15)
          .map(toPublicProfile);
      },

      async listContacts() {
        const db = await ensureSeededDb();
        return db.users
          .filter((u) => u.id !== currentUserId && u.verified)
          .sort((a, b) => a.full_name.localeCompare(b.full_name))
          .map(toPublicProfile);
      },

      async touchPresence() {
        if (!currentUserId) return;
        const db = await ensureSeededDb();
        const me = getSessionUser(db);
        if (!me) return;
        me.last_seen = new Date().toISOString();
        writeDb(db);
      },

      async startChatByUsername(username) {
        const db = await ensureSeededDb();
        const me = getSessionUser(db);
        if (!me) throw new Error("Not signed in.");
        const uname = cleanUsername(username);
        if (!uname) throw new Error("Enter a username to add.");

        const target = db.users.find((u) => u.username === uname && u.verified);
        if (!target) throw new Error(`No user found with username @${uname}.`);
        if (target.id === me.id) throw new Error("You cannot start a chat with yourself.");

        const [u1, u2] = me.id < target.id ? [me.id, target.id] : [target.id, me.id];
        let conv = db.conversations.find((c) => c.user1_id === u1 && c.user2_id === u2);
        if (!conv) {
          const now = new Date().toISOString();
          conv = {
            id: genId(),
            user1_id: u1,
            user2_id: u2,
            created_at: now,
            updated_at: now
          };
          db.conversations.push(conv);
          writeDb(db);
          broadcast({ type: "conversation", conversation: conv });
        }
        return conv.id;
      },

      async listConversations() {
        const db = await ensureSeededDb();
        if (!currentUserId) return [];
        const mine = db.conversations.filter(
          (c) => c.user1_id === currentUserId || c.user2_id === currentUserId
        );
        return mine
          .map((c) => {
            const otherId = c.user1_id === currentUserId ? c.user2_id : c.user1_id;
            const other = db.users.find((u) => u.id === otherId);
            const msgs = db.messages
              .filter((m) => m.conversation_id === c.id)
              .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            const lastRaw = msgs.length ? msgs[msgs.length - 1] : null;
            const lastMessage = withReactions(db, lastRaw, "message_id");
            const unreadCount = msgs.filter(
              (m) => m.sender_id !== currentUserId && !m.read_at && !m.deleted_at
            ).length;
            return {
              id: c.id,
              kind: "direct",
              otherUser: toPublicProfile(other),
              lastMessage,
              unreadCount,
              updated_at: c.updated_at
            };
          })
          .filter((c) => Boolean(c.otherUser))
          .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
      },

      async listMessages(conversationId) {
        const db = await ensureSeededDb();
        if (!currentUserId) return [];
        let changed = false;
        const now = new Date().toISOString();
        const msgs = db.messages
          .filter((m) => m.conversation_id === conversationId)
          .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
          .map((m) => {
            if (m.sender_id !== currentUserId && !m.read_at) {
              m.read_at = now;
              changed = true;
            }
            return withReactions(db, { ...m }, "message_id");
          });
        if (changed) {
          writeDb(db);
          broadcast({ type: "read_receipt", conversationId });
        }
        return msgs;
      },

      async markConversationRead(conversationId) {
        const db = await ensureSeededDb();
        if (!currentUserId) return;
        let changed = false;
        const now = new Date().toISOString();
        for (const m of db.messages) {
          if (m.conversation_id === conversationId && m.sender_id !== currentUserId && !m.read_at) {
            m.read_at = now;
            changed = true;
          }
        }
        if (changed) {
          writeDb(db);
          broadcast({ type: "read_receipt", conversationId });
        }
      },

      async sendMessage(conversationId, body, options = {}) {
        const db = await ensureSeededDb();
        if (!currentUserId) throw new Error("Not signed in.");
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");

        const conv = db.conversations.find((c) => c.id === conversationId);
        if (!conv || (conv.user1_id !== currentUserId && conv.user2_id !== currentUserId)) {
          throw new Error("Conversation not found.");
        }

        let replyToId = options.replyToId || null;
        if (replyToId) {
          const target = db.messages.find(
            (m) => m.id === replyToId && m.conversation_id === conversationId
          );
          if (!target) replyToId = null;
        }

        const now = new Date().toISOString();
        const msg = {
          id: genId(),
          conversation_id: conversationId,
          sender_id: currentUserId,
          body: cleanBody,
          reply_to_id: replyToId,
          edited_at: null,
          deleted_at: null,
          read_at: null,
          created_at: now
        };
        db.messages.push(msg);
        conv.updated_at = now;
        writeDb(db);
        const view = withReactions(db, msg, "message_id");
        broadcast({ type: "message", message: view });
        return view;
      },

      async editMessage(messageId, body, kind = "direct") {
        const db = await ensureSeededDb();
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");
        const collection = kind === "group" ? db.group_messages : db.messages;
        const msg = collection.find((m) => m.id === messageId);
        if (!msg) throw new Error("Message not found.");
        if (msg.sender_id !== currentUserId) throw new Error("You can only edit your own messages.");
        if (msg.deleted_at) throw new Error("Deleted messages cannot be edited.");
        msg.body = cleanBody;
        msg.edited_at = new Date().toISOString();
        writeDb(db);
        const view = kind === "group"
          ? groupMessageView(db, msg)
          : withReactions(db, msg, "message_id");
        broadcast({ type: "message_update", message: view, kind });
        return view;
      },

      async deleteMessage(messageId, kind = "direct") {
        const db = await ensureSeededDb();
        const collection = kind === "group" ? db.group_messages : db.messages;
        const msg = collection.find((m) => m.id === messageId);
        if (!msg) throw new Error("Message not found.");
        if (msg.sender_id !== currentUserId) throw new Error("You can only delete your own messages.");
        msg.deleted_at = new Date().toISOString();
        msg.edited_at = null;
        writeDb(db);
        const view = kind === "group"
          ? groupMessageView(db, msg)
          : withReactions(db, msg, "message_id");
        broadcast({ type: "message_update", message: view, kind });
        return view;
      },

      async toggleReaction({ messageId, groupMessageId, emoji }) {
        const db = await ensureSeededDb();
        if (!currentUserId) throw new Error("Not signed in.");
        const cleanEmoji = String(emoji || "").trim();
        if (!cleanEmoji) throw new Error("Choose a reaction.");
        const field = groupMessageId ? "group_message_id" : "message_id";
        const targetId = groupMessageId || messageId;
        if (!targetId) throw new Error("Message not found.");

        const existing = db.message_reactions.find(
          (r) =>
            r[field] === targetId &&
            r.user_id === currentUserId &&
            r.emoji === cleanEmoji
        );
        if (existing) {
          db.message_reactions = db.message_reactions.filter((r) => r.id !== existing.id);
        } else {
          db.message_reactions.push({
            id: genId(),
            message_id: groupMessageId ? null : targetId,
            group_message_id: groupMessageId || null,
            user_id: currentUserId,
            emoji: cleanEmoji,
            created_at: new Date().toISOString()
          });
        }
        writeDb(db);
        const payload = {
          type: "reaction",
          messageId: groupMessageId ? null : targetId,
          groupMessageId: groupMessageId || null
        };
        broadcast(payload);
        return reactionSummary(db, field, targetId);
      },

      async createGroup(name, memberIds = []) {
        const db = await ensureSeededDb();
        if (!currentUserId) throw new Error("Not signed in.");
        const cleanName = String(name || "").trim();
        if (!cleanName) throw new Error("Please enter a group name.");
        if (cleanName.length > 60) throw new Error("Group name must be 60 characters or fewer.");

        const now = new Date().toISOString();
        const group = {
          id: genId(),
          name: cleanName,
          avatar_color: AVATAR_COLORS[db.groups.length % AVATAR_COLORS.length],
          created_by: currentUserId,
          created_at: now,
          updated_at: now
        };
        db.groups.push(group);
        db.group_members.push({
          group_id: group.id,
          user_id: currentUserId,
          role: "owner",
          last_read_at: now,
          joined_at: now
        });
        memberIds
          .filter((id) => id !== currentUserId && db.users.some((u) => u.id === id))
          .forEach((id) => {
            if (!db.group_members.some((gm) => gm.group_id === group.id && gm.user_id === id)) {
              db.group_members.push({
                group_id: group.id,
                user_id: id,
                role: "member",
                last_read_at: now,
                joined_at: now
              });
            }
          });
        writeDb(db);
        broadcast({ type: "group_change", groupId: group.id });
        return group.id;
      },

      async listGroups() {
        const db = await ensureSeededDb();
        if (!currentUserId) return [];
        const memberships = db.group_members.filter((gm) => gm.user_id === currentUserId);
        const result = memberships
          .map((membership) => {
            const group = db.groups.find((g) => g.id === membership.group_id);
            if (!group) return null;
            const members = db.group_members.filter((gm) => gm.group_id === group.id);
            const memberProfiles = members
              .map((gm) => db.users.find((u) => u.id === gm.user_id))
              .filter(Boolean);
            const msgs = db.group_messages
              .filter((m) => m.group_id === group.id)
              .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            const lastRaw = msgs.length ? msgs[msgs.length - 1] : null;
            const lastSender = lastRaw ? db.users.find((u) => u.id === lastRaw.sender_id) : null;
            const lastMessage = lastRaw
              ? {
                  ...lastRaw,
                  sender_name: lastSender ? lastSender.full_name : "Member"
                }
              : null;
            const lastRead = new Date(membership.last_read_at || 0).getTime();
            const unreadCount = msgs.filter(
              (m) =>
                m.sender_id !== currentUserId &&
                !m.deleted_at &&
                new Date(m.created_at).getTime() > lastRead
            ).length;
            return {
              id: group.id,
              kind: "group",
              name: group.name,
              avatar_color: group.avatar_color,
              created_by: group.created_by,
              created_at: group.created_at,
              updated_at: group.updated_at,
              memberCount: memberProfiles.length,
              members: memberProfiles.map(toPublicProfile),
              role: membership.role,
              lastMessage,
              unreadCount
            };
          })
          .filter(Boolean);
        return result.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
      },

      async listGroupMessages(groupId) {
        const db = await ensureSeededDb();
        if (!currentUserId || !requireMembership(db, groupId)) return [];
        const membership = db.group_members.find(
          (gm) => gm.group_id === groupId && gm.user_id === currentUserId
        );
        const now = new Date();
        membership.last_read_at = now.toISOString();
        writeDb(db);
        broadcast({ type: "read_receipt", groupId });

        const members = db.group_members.filter((gm) => gm.group_id === groupId);
        const msgs = db.group_messages
          .filter((m) => m.group_id === groupId)
          .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        return msgs.map((m) => {
          const view = groupMessageView(db, m);
          const readCount = members.filter(
            (gm) =>
              gm.user_id !== m.sender_id &&
              new Date(gm.last_read_at || 0).getTime() >= new Date(m.created_at).getTime()
          ).length;
          view.read_count = readCount;
          view.read_total = Math.max(0, members.length - 1);
          return view;
        });
      },

      async markGroupRead(groupId) {
        const db = await ensureSeededDb();
        const membership = db.group_members.find(
          (gm) => gm.group_id === groupId && gm.user_id === currentUserId
        );
        if (membership) {
          membership.last_read_at = new Date().toISOString();
          writeDb(db);
          broadcast({ type: "read_receipt", groupId });
        }
      },

      async sendGroupMessage(groupId, body, options = {}) {
        const db = await ensureSeededDb();
        if (!currentUserId) throw new Error("Not signed in.");
        if (!requireMembership(db, groupId)) throw new Error("Group not found.");
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");
        let replyToId = options.replyToId || null;
        if (replyToId) {
          const target = db.group_messages.find(
            (m) => m.id === replyToId && m.group_id === groupId
          );
          if (!target) replyToId = null;
        }
        const now = new Date().toISOString();
        const msg = {
          id: genId(),
          group_id: groupId,
          sender_id: currentUserId,
          body: cleanBody,
          reply_to_id: replyToId,
          edited_at: null,
          deleted_at: null,
          created_at: now
        };
        db.group_messages.push(msg);
        const group = db.groups.find((g) => g.id === groupId);
        if (group) group.updated_at = now;
        writeDb(db);
        const view = groupMessageView(db, msg);
        broadcast({ type: "group_message", message: view });
        return view;
      },

      async leaveGroup(groupId) {
        const db = await ensureSeededDb();
        if (!currentUserId) throw new Error("Not signed in.");
        const group = db.groups.find((g) => g.id === groupId);
        if (!group) return;
        db.group_members = db.group_members.filter(
          (gm) => !(gm.group_id === groupId && gm.user_id === currentUserId)
        );
        const remaining = db.group_members.filter((gm) => gm.group_id === groupId);
        if (remaining.length === 0) {
          db.groups = db.groups.filter((g) => g.id !== groupId);
          db.group_messages = db.group_messages.filter((m) => m.group_id !== groupId);
        } else if (group.created_by === currentUserId) {
          const next = remaining[0];
          group.created_by = next.user_id;
          next.role = "owner";
        }
        writeDb(db);
        broadcast({ type: "group_change", groupId });
      },

      async uploadMedia(_ref, att) {
        return att;
      },

      async resolveMedia(messages) {
        return messages;
      },

      async resolveMediaMessage(message) {
        return message;
      },

      async setTyping(conversationId, isTyping, kind = "direct") {
        if (!currentUserId || !conversationId) return;
        const db = await ensureSeededDb();
        const me = getSessionUser(db);
        if (!me) return;
        const payload = {
          type: "typing",
          conversationId,
          kind,
          userId: me.id,
          name: me.full_name,
          isTyping: Boolean(isTyping),
          at: Date.now()
        };
        broadcast(payload);
        try {
          localStorage.setItem("whatschat_typing_v1", JSON.stringify(payload));
        } catch (_) {
          // ignore storage limits
        }
      },

      subscribeRealtime({
        onMessageInsert,
        onMessageUpdate,
        onConversationChange,
        onTyping,
        onGroupChange,
        onReactionChange,
        onGroupMessageInsert
      }) {
        if (typeof BroadcastChannel !== "undefined") {
          bc = new BroadcastChannel(BC_CHANNEL_NAME);
          const handler = (ev) => {
            const data = ev.data || {};
            if (data.type === "message" && onMessageInsert) onMessageInsert(data.message);
            if (data.type === "group_message" && onGroupMessageInsert) onGroupMessageInsert(data.message);
            if (data.type === "message_update" && onMessageUpdate) onMessageUpdate(data.message, data.kind);
            if (data.type === "reaction" && onReactionChange) onReactionChange(data);
            if (data.type === "read_receipt" && onConversationChange) onConversationChange();
            if (data.type === "conversation" && onConversationChange) onConversationChange();
            if (data.type === "group_change" && onGroupChange) onGroupChange();
            if (data.type === "typing" && onTyping) onTyping(data);
          };
          bc.addEventListener("message", handler);
          listeners.push(() => bc && bc.removeEventListener("message", handler));
        }

        const storageHandler = (ev) => {
          if (ev.key === LS_DEMO_DB_KEY && onConversationChange) {
            onConversationChange();
          }
          if (ev.key === "whatschat_typing_v1" && ev.newValue && onTyping) {
            try {
              onTyping(JSON.parse(ev.newValue));
            } catch (_) {
              // ignore malformed typing payloads
            }
          }
        };
        window.addEventListener("storage", storageHandler);

        return () => {
          listeners.forEach((fn) => fn());
          listeners = [];
          if (bc) {
            bc.close();
            bc = null;
          }
          window.removeEventListener("storage", storageHandler);
        };
      }
    };
  }

  // =========================================================================
  // SUPABASE BACKEND (Real Auth + Postgres + RLS + OTP + Realtime)
  // =========================================================================
  function createSupabaseBackend(url, anonKey) {
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error(
        "Supabase JS SDK failed to load. Check your internet connection or use Local Demo Mode."
      );
    }

    const client = window.supabase.createClient(url, anonKey);
    let currentUser = null;
    let currentProfile = null;
    let channel = null;
    const capabilities = {
      groups: false,
      messageActions: false,
      reactions: false,
      storage: false
    };
    let storageBucket = STORAGE_BUCKET;
    let legacyStorage = false;

    async function probeTable(table, column) {
      try {
        const { error } = await client.from(table).select(column).limit(1);
        return !error;
      } catch (_) {
        return false;
      }
    }

    async function detectCapabilities() {
      capabilities.groups = await probeTable("groups", "id");
      capabilities.messageActions = await probeTable("messages", "reply_to_id");
      capabilities.reactions = await probeTable("message_reactions", "id");
      try {
        const { error } = await client.storage.getBucket(STORAGE_BUCKET);
        capabilities.storage = !error;
        if (!error) {
          storageBucket = STORAGE_BUCKET;
          legacyStorage = false;
        }
      } catch (_) {
        capabilities.storage = false;
      }
      if (!capabilities.storage) {
        // The original project already ships a private voice-notes bucket whose
        // policy is keyed by conversation id. Reuse it until the feature
        // migration creates the dedicated chat-media bucket.
        try {
          const { error } = await client.storage.getBucket("voice-notes");
          if (!error) {
            capabilities.storage = true;
            storageBucket = "voice-notes";
            legacyStorage = true;
          }
        } catch (_) {
          capabilities.storage = false;
        }
      }
      return capabilities;
    }

    function directColumns() {
      return (
        "id, conversation_id, sender_id, body, read_at, created_at" +
        (capabilities.messageActions ? ", reply_to_id, edited_at, deleted_at" : "")
      );
    }

    function groupColumns() {
      return (
        "id, group_id, sender_id, body, created_at" +
        (capabilities.messageActions ? ", reply_to_id, edited_at, deleted_at" : "")
      );
    }

    function extractMediaRef(body) {
      const text = String(body || "");
      if (!text.startsWith(MEDIA_PREFIX)) return null;
      try {
        const media = JSON.parse(text.slice(MEDIA_PREFIX.length));
        if (media && typeof media === "object" && media.path && !media.data) return media;
      } catch (_) {
        return null;
      }
      return null;
    }

    async function resolveMedia(messages) {
      if (!capabilities.storage || !Array.isArray(messages) || messages.length === 0) {
        return messages;
      }
      const entries = [];
      messages.forEach((m) => {
        const media = extractMediaRef(m && m.body);
        if (media) entries.push({ message: m, media });
      });
      if (entries.length === 0) return messages;

      const paths = Array.from(new Set(entries.map((entry) => entry.media.path)));
      const { data, error } = await client.storage
        .from(storageBucket)
        .createSignedUrls(paths, 60 * 60 * 24 * 7);
      if (error || !data) return messages;

      const urlMap = new Map(
        data.filter((item) => item && item.signedUrl).map((item) => [item.path, item.signedUrl])
      );
      entries.forEach(({ message, media }) => {
        const signed = urlMap.get(media.path);
        if (signed) {
          message.body = MEDIA_PREFIX + JSON.stringify({ ...media, data: signed });
        }
      });
      return messages;
    }

    function summarizeReactions(rows, field, userId) {
      const map = new Map();
      (rows || []).forEach((row) => {
        if (row[field] === undefined || row[field] === null) return;
        if (!map.has(row[field])) map.set(row[field], []);
        const list = map.get(row[field]);
        let item = list.find((r) => r.emoji === row.emoji);
        if (!item) {
          item = { emoji: row.emoji, count: 0, userIds: [], mine: false };
          list.push(item);
        }
        item.count += 1;
        item.userIds.push(row.user_id);
        if (row.user_id === userId) item.mine = true;
      });
      return map;
    }

    async function fetchReactions(field, ids) {
      if (!capabilities.reactions || !ids.length) return [];
      const { data, error } = await client
        .from("message_reactions")
        .select("id, message_id, group_message_id, user_id, emoji")
        .in(field, ids);
      if (error) return [];
      return data || [];
    }

    function attachReactions(messages, rows, field, userId) {
      const map = summarizeReactions(rows, field, userId);
      messages.forEach((m) => {
        m.reactions = map.get(m.id) || [];
      });
      return messages;
    }

    async function fetchOwnProfile(userId) {
      const { data, error } = await client
        .from("profiles")
        .select("id, username, full_name, about, avatar_color, last_seen")
        .eq("id", userId)
        .single();
      if (error) throw error;
      return data;
    }

    async function resolveEmail(identifier) {
      const clean = String(identifier || "").trim().toLowerCase();
      if (!clean) throw new Error("Please enter your username or email.");
      if (isValidEmail(clean)) return clean;

      const { data, error } = await client.rpc("resolve_login_email", {
        p_identifier: clean
      });
      if (error) throw new Error("Could not look up username: " + error.message);
      if (!data) throw new Error("No account found with that username.");
      return data;
    }

    function authRedirectUrl() {
      if (typeof window === "undefined" || !window.location) return undefined;
      return window.location.origin + window.location.pathname;
    }

    return {
      mode: "supabase",
      capabilities,

      async init() {
        const { data, error } = await client.auth.getSession();
        if (error) throw error;
        if (!data.session || !data.session.user) return null;
        currentUser = data.session.user;
        const profile = await fetchOwnProfile(currentUser.id);
        currentProfile = profile;
        await client
          .from("profiles")
          .update({ last_seen: new Date().toISOString() })
          .eq("id", currentUser.id);
        await detectCapabilities();
        return { user: currentUser, profile };
      },

      async touchPresence() {
        if (!currentUser) return;
        try {
          await client
            .from("profiles")
            .update({ last_seen: new Date().toISOString() })
            .eq("id", currentUser.id);
        } catch (_) {
          // Presence updates are best-effort and must never block chat.
        }
      },

      async signUp({ fullName, username, email, password, avatarColor }) {
        const uname = cleanUsername(username);
        const cleanEmail = String(email || "").trim().toLowerCase();
        const cleanName = String(fullName || "").trim();

        if (!cleanName) throw new Error("Please enter your full name.");
        if (!isValidUsername(uname)) {
          throw new Error("Username must be 3–24 characters (lowercase letters, numbers, underscores).");
        }
        if (!isValidEmail(cleanEmail)) throw new Error("Please enter a valid email address.");
        if (!password || password.length < 6) {
          throw new Error("Password must be at least 6 characters.");
        }

        const { data: available, error: availErr } = await client.rpc("is_username_available", {
          p_username: uname
        });
        if (availErr) throw availErr;
        if (!available) throw new Error("That username is already taken. Try another one.");

        const color = avatarColor || AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
        const { data, error } = await client.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            emailRedirectTo: authRedirectUrl(),
            data: {
              full_name: cleanName,
              username: uname,
              avatar_color: color
            }
          }
        });
        if (error) throw error;

        // With email confirmation enabled, Supabase returns a sanitized user
        // with an empty identities array when the email is already registered.
        if (
          data &&
          data.user &&
          Array.isArray(data.user.identities) &&
          data.user.identities.length === 0
        ) {
          throw new Error(
            "An account with that email already exists. Sign in or use “Forgot password?”."
          );
        }

        if (data.session && data.user) {
          currentUser = data.user;
          const profile = await fetchOwnProfile(currentUser.id);
          currentProfile = profile;
          await detectCapabilities();
          return {
            needsOtp: false,
            user: currentUser,
            profile
          };
        }

        return {
          needsConfirmation: true,
          email: cleanEmail,
          user: data.user || null
        };
      },

      async signInWithPassword({ identifier, password }) {
        const email = await resolveEmail(identifier);
        const { data, error } = await client.auth.signInWithPassword({
          email,
          password
        });
        if (error) throw error;
        currentUser = data.user;
        const profile = await fetchOwnProfile(currentUser.id);
        currentProfile = profile;
        await client
          .from("profiles")
          .update({ last_seen: new Date().toISOString() })
          .eq("id", currentUser.id);
        await detectCapabilities();
        return {
          needsOtp: false,
          user: currentUser,
          profile
        };
      },

      async requestPasswordReset({ email }) {
        const cleanEmail = String(email || "").trim().toLowerCase();
        if (!isValidEmail(cleanEmail)) throw new Error("Please enter a valid email address.");
        const { error } = await client.auth.resetPasswordForEmail(cleanEmail, {
          redirectTo: authRedirectUrl()
        });
        if (error) throw error;
        return { email: cleanEmail };
      },

      async resendConfirmation({ email }) {
        const cleanEmail = String(email || "").trim().toLowerCase();
        if (!isValidEmail(cleanEmail)) throw new Error("Please enter a valid email address.");
        const { error } = await client.auth.resend({
          type: "signup",
          email: cleanEmail,
          options: { emailRedirectTo: authRedirectUrl() }
        });
        if (error) throw error;
        return { email: cleanEmail };
      },

      onAuthStateChange(callback) {
        const { data } = client.auth.onAuthStateChange((event, session) => {
          if (typeof callback === "function") {
            try {
              callback(event, session);
            } catch (_) {
              // Listener errors must not break auth.
            }
          }
        });
        return () => {
          try {
            if (data && data.subscription) data.subscription.unsubscribe();
          } catch (_) {
            // ignore
          }
        };
      },

      async requestOtp({ identifier }) {
        const email = await resolveEmail(identifier);
        const { error } = await client.auth.signInWithOtp({
          email,
          options: { shouldCreateUser: false }
        });
        if (error) throw error;
        return { email, otpType: "email", demoOtp: null };
      },

      async verifyOtp({ email, token, otpType }) {
        const cleanEmail = String(email || "").trim().toLowerCase();
        const type = otpType === "signup" ? "signup" : "email";
        const { data, error } = await client.auth.verifyOtp({
          email: cleanEmail,
          token: String(token || "").trim(),
          type
        });
        if (error) throw error;
        currentUser = data.user;
        const profile = await fetchOwnProfile(currentUser.id);
        currentProfile = profile;
        await detectCapabilities();
        return { user: currentUser, profile };
      },

      async resendOtp({ email, otpType }) {
        const cleanEmail = String(email || "").trim().toLowerCase();
        if (otpType === "signup") {
          const { error } = await client.auth.resend({
            type: "signup",
            email: cleanEmail
          });
          if (error) throw error;
        } else {
          const { error } = await client.auth.signInWithOtp({
            email: cleanEmail,
            options: { shouldCreateUser: false }
          });
          if (error) throw error;
        }
        return { demoOtp: null };
      },

      async signOut() {
        await client.auth.signOut();
        currentUser = null;
        currentProfile = null;
      },

      async updateProfile({ fullName, username, about, avatarColor }) {
        if (!currentUser) throw new Error("Not signed in.");
        const uname = cleanUsername(username);
        const cleanName = String(fullName || "").trim();
        if (!cleanName) throw new Error("Display name cannot be empty.");
        if (!isValidUsername(uname)) {
          throw new Error("Username must be 3–24 characters (lowercase letters, numbers, underscores).");
        }

        const updates = {
          full_name: cleanName,
          username: uname,
          about: String(about || "").trim() || "Hey there! I am using KODE Chat.",
          updated_at: new Date().toISOString()
        };
        if (avatarColor) updates.avatar_color = avatarColor;

        const { data, error } = await client
          .from("profiles")
          .update(updates)
          .eq("id", currentUser.id)
          .select("id, username, full_name, about, avatar_color, last_seen")
          .single();

        if (error) {
          if (error.code === "23505") throw new Error("That username is already taken.");
          throw error;
        }
        currentProfile = data;
        return data;
      },

      async updatePassword({ newPassword }) {
        if (!newPassword || newPassword.length < 6) {
          throw new Error("New password must be at least 6 characters.");
        }
        const { error } = await client.auth.updateUser({ password: newPassword });
        if (error) throw error;
      },

      async searchUsersByUsername(query) {
        if (!currentUser) return [];
        const q = cleanUsername(query);
        if (!q) return [];
        const { data, error } = await client
          .from("profiles")
          .select("id, username, full_name, about, avatar_color, last_seen")
          .neq("id", currentUser.id)
          .or(`username.ilike.%${q}%,full_name.ilike.%${q}%`)
          .limit(15);
        if (error) throw error;
        return data || [];
      },

      async listContacts() {
        if (!currentUser) return [];
        const { data, error } = await client
          .from("profiles")
          .select("id, username, full_name, about, avatar_color, last_seen")
          .neq("id", currentUser.id)
          .order("full_name", { ascending: true })
          .limit(100);
        if (error) throw error;
        return data || [];
      },

      async startChatByUsername(username) {
        if (!currentUser) throw new Error("Not signed in.");
        const uname = cleanUsername(username);
        if (!uname) throw new Error("Enter a username to add.");

        const { data: target, error: findErr } = await client
          .from("profiles")
          .select("id, username")
          .eq("username", uname)
          .maybeSingle();

        if (findErr) throw findErr;
        if (!target) throw new Error(`No user found with username @${uname}.`);
        if (target.id === currentUser.id) throw new Error("You cannot start a chat with yourself.");

        const { data: convId, error: convErr } = await client.rpc(
          "get_or_create_conversation",
          { p_other_user_id: target.id }
        );
        if (convErr) throw convErr;
        return convId;
      },

      async listConversations() {
        if (!currentUser) return [];
        const { data: convs, error: convErr } = await client
          .from("conversations")
          .select("id, user1_id, user2_id, updated_at")
          .or(`user1_id.eq.${currentUser.id},user2_id.eq.${currentUser.id}`)
          .order("updated_at", { ascending: false });

        if (convErr) throw convErr;
        if (!convs || convs.length === 0) return [];

        const otherIds = convs.map((c) =>
          c.user1_id === currentUser.id ? c.user2_id : c.user1_id
        );
        const convIds = convs.map((c) => c.id);

        const [{ data: profiles, error: profErr }, { data: recentMsgs, error: msgErr }] =
          await Promise.all([
            client
              .from("profiles")
              .select("id, username, full_name, about, avatar_color, last_seen")
              .in("id", otherIds),
            client
              .from("messages")
              .select(directColumns())
              .in("conversation_id", convIds)
              .order("created_at", { ascending: false })
              .limit(200)
          ]);

        if (profErr) throw profErr;
        if (msgErr) throw msgErr;

        const messages = recentMsgs || [];
        const reactionRows = await fetchReactions(
          "message_id",
          messages.map((m) => m.id)
        );
        attachReactions(messages, reactionRows, "message_id", currentUser.id);
        await resolveMedia(messages);

        const profileMap = new Map((profiles || []).map((p) => [p.id, p]));
        const lastMsgMap = new Map();
        const unreadMap = new Map();

        for (const m of messages) {
          if (!lastMsgMap.has(m.conversation_id)) {
            lastMsgMap.set(m.conversation_id, m);
          }
          if (m.sender_id !== currentUser.id && !m.read_at && !m.deleted_at) {
            unreadMap.set(m.conversation_id, (unreadMap.get(m.conversation_id) || 0) + 1);
          }
        }

        return convs
          .map((c) => {
            const otherId = c.user1_id === currentUser.id ? c.user2_id : c.user1_id;
            return {
              id: c.id,
              kind: "direct",
              otherUser: profileMap.get(otherId) || null,
              lastMessage: lastMsgMap.get(c.id) || null,
              unreadCount: unreadMap.get(c.id) || 0,
              updated_at: c.updated_at
            };
          })
          .filter((c) => Boolean(c.otherUser));
      },

      async listMessages(conversationId) {
        const { data, error } = await client
          .from("messages")
          .select(directColumns())
          .eq("conversation_id", conversationId)
          .order("created_at", { ascending: true });
        if (error) throw error;

        const messages = data || [];
        const reactionRows = await fetchReactions(
          "message_id",
          messages.map((m) => m.id)
        );
        attachReactions(messages, reactionRows, "message_id", currentUser ? currentUser.id : null);
        await resolveMedia(messages);
        await this.markConversationRead(conversationId);
        return messages;
      },

      async markConversationRead(conversationId) {
        if (!currentUser) return;
        await client
          .from("messages")
          .update({ read_at: new Date().toISOString() })
          .eq("conversation_id", conversationId)
          .neq("sender_id", currentUser.id)
          .is("read_at", null);
      },

      async sendMessage(conversationId, body, options = {}) {
        if (!currentUser) throw new Error("Not signed in.");
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");

        const insert = {
          conversation_id: conversationId,
          sender_id: currentUser.id,
          body: cleanBody
        };
        if (capabilities.messageActions && options.replyToId) {
          insert.reply_to_id = options.replyToId;
        }

        const { data, error } = await client
          .from("messages")
          .insert(insert)
          .select(directColumns())
          .single();

        if (error) throw error;
        const message = data;
        message.reactions = [];
        await resolveMedia([message]);
        return message;
      },

      async editMessage(messageId, body, kind = "direct") {
        if (!capabilities.messageActions) {
          throw new Error("Message editing needs the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        if (!currentUser) throw new Error("Not signed in.");
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");

        const isGroup = kind === "group";
        const table = isGroup ? "group_messages" : "messages";
        const { data, error } = await client
          .from(table)
          .update({ body: cleanBody, edited_at: new Date().toISOString() })
          .eq("id", messageId)
          .eq("sender_id", currentUser.id)
          .select(isGroup ? groupColumns() : directColumns())
          .single();
        if (error) throw error;
        data.reactions = [];
        if (isGroup) {
          data.sender_name = currentProfile ? currentProfile.full_name : "You";
          data.sender_username = currentProfile ? currentProfile.username : "";
          data.sender_color = currentProfile ? currentProfile.avatar_color : "#00B879";
        }
        return data;
      },

      async deleteMessage(messageId, kind = "direct") {
        if (!capabilities.messageActions) {
          throw new Error("Message deletion needs the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        if (!currentUser) throw new Error("Not signed in.");
        const isGroup = kind === "group";
        const table = isGroup ? "group_messages" : "messages";
        const { data, error } = await client
          .from(table)
          .update({ deleted_at: new Date().toISOString(), edited_at: null })
          .eq("id", messageId)
          .eq("sender_id", currentUser.id)
          .select(isGroup ? groupColumns() : directColumns())
          .single();
        if (error) throw error;
        data.reactions = [];
        if (isGroup) {
          data.sender_name = currentProfile ? currentProfile.full_name : "You";
          data.sender_username = currentProfile ? currentProfile.username : "";
          data.sender_color = currentProfile ? currentProfile.avatar_color : "#00B879";
        }
        return data;
      },

      async toggleReaction({ messageId, groupMessageId, emoji }) {
        if (!capabilities.reactions) {
          throw new Error("Reactions need the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        if (!currentUser) throw new Error("Not signed in.");
        const cleanEmoji = String(emoji || "").trim();
        if (!cleanEmoji) throw new Error("Choose a reaction.");
        const field = groupMessageId ? "group_message_id" : "message_id";
        const targetId = groupMessageId || messageId;
        if (!targetId) throw new Error("Message not found.");

        const { data: existing, error: findErr } = await client
          .from("message_reactions")
          .select("id")
          .eq("user_id", currentUser.id)
          .eq(field, targetId)
          .eq("emoji", cleanEmoji)
          .maybeSingle();
        if (findErr) throw findErr;

        if (existing) {
          const { error } = await client
            .from("message_reactions")
            .delete()
            .eq("id", existing.id);
          if (error) throw error;
        } else {
          const { error } = await client.from("message_reactions").insert({
            message_id: groupMessageId ? null : targetId,
            group_message_id: groupMessageId || null,
            user_id: currentUser.id,
            emoji: cleanEmoji
          });
          if (error) throw error;
        }

        const rows = await fetchReactions(field, [targetId]);
        const map = summarizeReactions(rows, field, currentUser.id);
        return map.get(targetId) || [];
      },

      async createGroup(name, memberIds = []) {
        if (!capabilities.groups) {
          throw new Error("Group messaging needs the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        if (!currentUser) throw new Error("Not signed in.");
        const cleanName = String(name || "").trim();
        if (!cleanName) throw new Error("Please enter a group name.");
        if (cleanName.length > 60) throw new Error("Group name must be 60 characters or fewer.");
        const ids = Array.from(new Set((memberIds || []).filter((id) => id && id !== currentUser.id)));
        const { data, error } = await client.rpc("create_group", {
          p_name: cleanName,
          p_member_ids: ids
        });
        if (error) throw error;
        return data;
      },

      async listGroups() {
        if (!capabilities.groups || !currentUser) return [];
        const { data: memberships, error: memErr } = await client
          .from("group_members")
          .select("group_id, role, last_read_at")
          .eq("user_id", currentUser.id);
        if (memErr) throw memErr;
        if (!memberships || memberships.length === 0) return [];

        const groupIds = memberships.map((m) => m.group_id);
        const [{ data: groups, error: grpErr }, { data: allMembers, error: allErr }] =
          await Promise.all([
            client.from("groups").select("id, name, avatar_color, created_by, created_at, updated_at").in("id", groupIds),
            client.from("group_members").select("group_id, user_id, role, last_read_at").in("group_id", groupIds)
          ]);
        if (grpErr) throw grpErr;
        if (allErr) throw allErr;

        const memberIds = Array.from(new Set((allMembers || []).map((m) => m.user_id)));
        const [{ data: profiles }, { data: recentMsgs, error: msgErr }] = await Promise.all([
          client
            .from("profiles")
            .select("id, username, full_name, about, avatar_color, last_seen")
            .in("id", memberIds),
          client
            .from("group_messages")
            .select(groupColumns())
            .in("group_id", groupIds)
            .order("created_at", { ascending: false })
            .limit(300)
        ]);
        if (msgErr) throw msgErr;

        const profileMap = new Map((profiles || []).map((p) => [p.id, p]));
        const membershipMap = new Map(memberships.map((m) => [m.group_id, m]));
        const groupMap = new Map((groups || []).map((g) => [g.id, g]));
        const membersByGroup = new Map();
        (allMembers || []).forEach((m) => {
          if (!membersByGroup.has(m.group_id)) membersByGroup.set(m.group_id, []);
          membersByGroup.get(m.group_id).push(m);
        });

        const lastMsgMap = new Map();
        const unreadMap = new Map();
        (recentMsgs || []).forEach((m) => {
          if (!lastMsgMap.has(m.group_id)) lastMsgMap.set(m.group_id, m);
          const membership = membershipMap.get(m.group_id);
          const lastRead = membership ? new Date(membership.last_read_at || 0).getTime() : 0;
          if (
            m.sender_id !== currentUser.id &&
            !m.deleted_at &&
            new Date(m.created_at).getTime() > lastRead
          ) {
            unreadMap.set(m.group_id, (unreadMap.get(m.group_id) || 0) + 1);
          }
        });

        return groupIds
          .map((groupId) => {
            const group = groupMap.get(groupId);
            if (!group) return null;
            const membership = membershipMap.get(groupId);
            const members = membersByGroup.get(groupId) || [];
            const lastRaw = lastMsgMap.get(groupId) || null;
            const lastSender = lastRaw ? profileMap.get(lastRaw.sender_id) : null;
            const lastMessage = lastRaw
              ? { ...lastRaw, sender_name: lastSender ? lastSender.full_name : "Member" }
              : null;
            return {
              id: group.id,
              kind: "group",
              name: group.name,
              avatar_color: group.avatar_color,
              created_by: group.created_by,
              created_at: group.created_at,
              updated_at: group.updated_at,
              memberCount: members.length,
              members: members
                .map((m) => profileMap.get(m.user_id))
                .filter(Boolean),
              role: membership ? membership.role : "member",
              lastMessage,
              unreadCount: unreadMap.get(groupId) || 0
            };
          })
          .filter(Boolean)
          .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
      },

      async listGroupMessages(groupId) {
        if (!capabilities.groups || !currentUser) return [];
        const { data, error } = await client
          .from("group_messages")
          .select(groupColumns())
          .eq("group_id", groupId)
          .order("created_at", { ascending: true });
        if (error) throw error;

        const messages = data || [];
        const reactionRows = await fetchReactions(
          "group_message_id",
          messages.map((m) => m.id)
        );
        attachReactions(messages, reactionRows, "group_message_id", currentUser.id);
        await resolveMedia(messages);

        const [{ data: members }, { data: profiles }] = await Promise.all([
          client.from("group_members").select("user_id, last_read_at").eq("group_id", groupId),
          client
            .from("profiles")
            .select("id, username, full_name, avatar_color, last_seen")
            .in("id", Array.from(new Set(messages.map((m) => m.sender_id))))
        ]);
        const profileMap = new Map((profiles || []).map((p) => [p.id, p]));
        const memberRows = members || [];
        messages.forEach((m) => {
          const sender = profileMap.get(m.sender_id);
          m.sender_name = sender ? sender.full_name : "Member";
          m.sender_username = sender ? sender.username : "";
          m.sender_color = sender ? sender.avatar_color : "#00B879";
          m.read_count = memberRows.filter(
            (member) =>
              member.user_id !== m.sender_id &&
              new Date(member.last_read_at || 0).getTime() >= new Date(m.created_at).getTime()
          ).length;
          m.read_total = Math.max(0, memberRows.length - 1);
        });

        await this.markGroupRead(groupId);
        return messages;
      },

      async markGroupRead(groupId) {
        if (!capabilities.groups || !currentUser) return;
        await client
          .from("group_members")
          .update({ last_read_at: new Date().toISOString() })
          .eq("group_id", groupId)
          .eq("user_id", currentUser.id);
      },

      async sendGroupMessage(groupId, body, options = {}) {
        if (!capabilities.groups) {
          throw new Error("Group messaging needs the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        if (!currentUser) throw new Error("Not signed in.");
        const cleanBody = String(body || "").trim();
        if (!cleanBody) throw new Error("Message cannot be empty.");

        const insert = {
          group_id: groupId,
          sender_id: currentUser.id,
          body: cleanBody
        };
        if (capabilities.messageActions && options.replyToId) {
          insert.reply_to_id = options.replyToId;
        }

        const { data, error } = await client
          .from("group_messages")
          .insert(insert)
          .select(groupColumns())
          .single();
        if (error) throw error;

        data.sender_name = currentProfile ? currentProfile.full_name : "You";
        data.sender_username = currentProfile ? currentProfile.username : "";
        data.sender_color = currentProfile ? currentProfile.avatar_color : "#00B879";
        data.reactions = [];
        data.read_count = 0;
        data.read_total = 0;
        await resolveMedia([data]);
        return data;
      },

      async leaveGroup(groupId) {
        if (!capabilities.groups) {
          throw new Error("Group messaging needs the KODE Chat database update. Run supabase_features_migration.sql.");
        }
        const { error } = await client.rpc("leave_group", { p_group_id: groupId });
        if (error) throw error;
      },

      async uploadMedia(ref, att) {
        if (!capabilities.storage) return att;
        if (!currentUser) throw new Error("Not signed in.");
        if (!ref || !ref.id) throw new Error("Open a chat before attaching a file.");
        if (!att || !att.data) return att;

        const match = /^data:([^;]+);base64,(.*)$/.exec(att.data);
        if (!match) return att;
        const mime = match[1] || att.mime || "application/octet-stream";
        const binary = atob(match[2]);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const blob = new Blob([bytes], { type: mime });

        const folder = ref.kind === "group" ? "group" : "conv";
        const safeName = String(att.name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80);
        const path = legacyStorage
          ? `${ref.id}/${genId()}-${safeName}`
          : `${folder}/${ref.id}/${genId()}-${safeName}`;
        const { error } = await client.storage.from(storageBucket).upload(path, blob, {
          contentType: mime,
          upsert: false
        });
        if (error) throw new Error("Media upload failed: " + error.message);

        return {
          kind: att.kind,
          name: att.name,
          mime,
          size: att.size,
          duration: att.duration,
          path,
          data: null
        };
      },

      async resolveMedia(messages) {
        return resolveMedia(messages);
      },

      async resolveMediaMessage(message) {
        if (!message) return message;
        await resolveMedia([message]);
        return message;
      },

      async setTyping(conversationId, isTyping, kind = "direct") {
        if (!currentUser || !conversationId || !channel) return;
        try {
          await channel.send({
            type: "broadcast",
            event: "typing",
            payload: {
              conversationId,
              kind,
              userId: currentUser.id,
              name: currentProfile ? currentProfile.full_name : "Someone",
              isTyping: Boolean(isTyping),
              at: Date.now()
            }
          });
        } catch (_) {
          // Typing is best-effort; ignore transient realtime failures.
        }
      },

      subscribeRealtime({
        onMessageInsert,
        onMessageUpdate,
        onConversationChange,
        onTyping,
        onGroupChange,
        onReactionChange,
        onGroupMessageInsert
      }) {
        if (channel) {
          client.removeChannel(channel);
          channel = null;
        }

        let next = client
          .channel("whatschat_realtime")
          .on(
            "postgres_changes",
            { event: "INSERT", schema: "public", table: "messages" },
            (payload) => {
              const msg = payload.new;
              if (!msg) return;
              resolveMedia([msg]).then(() => {
                if (onMessageInsert) onMessageInsert(msg);
              });
            }
          )
          .on(
            "postgres_changes",
            { event: "UPDATE", schema: "public", table: "messages" },
            (payload) => {
              const msg = payload.new;
              if (!msg) return;
              resolveMedia([msg]).then(() => {
                if (onMessageUpdate) onMessageUpdate(msg, "direct");
              });
            }
          )
          .on(
            "postgres_changes",
            { event: "*", schema: "public", table: "conversations" },
            () => {
              if (onConversationChange) onConversationChange();
            }
          );

        if (capabilities.groups) {
          next = next
            .on(
              "postgres_changes",
              { event: "INSERT", schema: "public", table: "group_messages" },
              (payload) => {
                const msg = payload.new;
                if (!msg) return;
                resolveMedia([msg]).then(() => {
                  if (onGroupMessageInsert) onGroupMessageInsert(msg);
                });
              }
            )
            .on(
              "postgres_changes",
              { event: "UPDATE", schema: "public", table: "group_messages" },
              (payload) => {
                const msg = payload.new;
                if (!msg) return;
                resolveMedia([msg]).then(() => {
                  if (onMessageUpdate) onMessageUpdate(msg, "group");
                });
              }
            )
            .on(
              "postgres_changes",
              { event: "*", schema: "public", table: "groups" },
              () => {
                if (onGroupChange) onGroupChange();
              }
            )
            .on(
              "postgres_changes",
              { event: "*", schema: "public", table: "group_members" },
              () => {
                if (onGroupChange) onGroupChange();
              }
            );
        }

        if (capabilities.reactions) {
          next = next.on(
            "postgres_changes",
            { event: "*", schema: "public", table: "message_reactions" },
            (payload) => {
              if (onReactionChange) onReactionChange(payload);
            }
          );
        }

        channel = next
          .on(
            "broadcast",
            { event: "typing" },
            (payload) => {
              if (onTyping && payload && payload.payload) onTyping(payload.payload);
            }
          )
          .subscribe();

        return () => {
          if (channel) {
            client.removeChannel(channel);
            channel = null;
          }
        };
      }
    };
  }

  function createActiveBackend() {
    const cfg = getStoredConfig();
    if (cfg.url && cfg.anonKey) {
      return createSupabaseBackend(cfg.url, cfg.anonKey);
    }
    return createDemoBackend();
  }

  window.WhatsChatAPI = {
    AVATAR_COLORS,
    cleanUsername,
    isValidUsername,
    isValidEmail,
    getStoredConfig,
    saveStoredConfig,
    createActiveBackend
  };
})();
