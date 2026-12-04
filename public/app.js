// ============================================================
// CloakBox (MailChat) Complete Frontend (public/app.js)
// Safe JSON.parse + 401-Only Logout + Socket/REST Hybrid Messaging
// Mobile Full-Screen Navigation + Instant Room Open + Non-Destructive Poll
// ============================================================

// --- 1. SAFE LOCALSTORAGE JSON PARSER ---
function safeParseJSON(raw, fallback = null) {
  if (!raw || raw === 'undefined' || raw === 'null') return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.warn('Cleared corrupted JSON from storage:', err);
    return fallback;
  }
}

function getStoredItem(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = safeParseJSON(raw, fallback);
    if (raw && parsed === fallback) {
      localStorage.removeItem(key);
    }
    return parsed;
  } catch (_) {
    return fallback;
  }
}

function setStoredItem(key, value) {
  try {
    if (value === undefined || value === null) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  } catch (err) {
    console.error('Storage write failed:', err);
  }
}

function clearAuthStorage() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  localStorage.removeItem('mailchat_token');
  localStorage.removeItem('mailchat_user');
}

// --- 2. GLOBAL STATE ---
let authToken = localStorage.getItem('token') || localStorage.getItem('mailchat_token') || null;
if (authToken === 'undefined' || authToken === 'null') {
  authToken = null;
  clearAuthStorage();
}

let currentUser = getStoredItem('user') || getStoredItem('mailchat_user') || null;
let socket = null;
let activeRoom = null;
let onlineUserIds = new Set();
let allUsersCache = [];
let roomsCache = [];
let storiesCache = [];
let currentViewedStory = null;
let selectedGroupMembers = new Map();
let selectedStoryUsers = new Map();
let activeTaggedUser = null;
let pendingResetEmail = '';
let pendingAvatarUrl = null;
let pollInterval = null;
let typingTimeout = null;
let deferredInstallPrompt = null;

// Voice recording state
let mediaRecorder = null;
let audioChunks = [];
let voiceTimerInterval = null;
let voiceSeconds = 0;

// --- 3. SAFE API FETCH HELPER ---
async function apiFetch(endpoint, options = {}) {
  const headers = { ...(options.headers || {}) };

  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  const response = await fetch(endpoint, {
    ...options,
    headers
  });

  const text = await response.text();
  const data = safeParseJSON(text, { error: text || `HTTP ${response.status}` });

  // ONLY log out on 401 (expired/invalid token), NEVER on 403 permission checks
  if (response.status === 401) {
    if (!['/api/login', '/api/register', '/api/forgot-password', '/api/reset-password'].includes(endpoint)) {
      logout();
    }
  }

  if (!response.ok) {
    throw new Error(data?.error || `Request failed (${response.status})`);
  }

  return data;
}

// --- 4. INITIALIZATION & PWA INSTALL ---
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

function triggerAppInstall() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    deferredInstallPrompt.userChoice.finally(() => {
      deferredInstallPrompt = null;
    });
  } else {
    document.getElementById('install-guide-modal')?.classList.remove('hidden');
  }
}

function closeInstallGuideModal() {
  document.getElementById('install-guide-modal')?.classList.add('hidden');
}

document.addEventListener('DOMContentLoaded', async () => {
  if (window.innerWidth <= 768) {
    document.getElementById('right-presence-panel')?.classList.add('hidden');
  }

  await loadAppSettings();

  if (authToken && currentUser && currentUser.id) {
    enterChatApp();
    await bootstrapDashboard();
  } else {
    clearAuthStorage();
    showAuthView();
  }
});

async function loadAppSettings() {
  try {
    const settings = await apiFetch('/api/settings');
    applyTheme(settings);
  } catch (err) {
    console.warn('Using default theme settings:', err.message);
  }
}

function applyTheme(settings) {
  if (!settings) return;
  const root = document.documentElement;
  if (settings.primary_color) {
    root.style.setProperty('--primary', settings.primary_color);
    root.style.setProperty('--primary-color', settings.primary_color);
  }
  if (settings.bg_color) {
    root.style.setProperty('--chat-bg', settings.bg_color);
    root.style.setProperty('--bg-color', settings.bg_color);
  }
  if (settings.sidebar_color) {
    root.style.setProperty('--sidebar-bg', settings.sidebar_color);
    root.style.setProperty('--sidebar-color', settings.sidebar_color);
  }
  if (settings.app_name) {
    const authTitle = document.getElementById('auth-app-title');
    if (authTitle) authTitle.textContent = settings.app_name;
    document.title = `${settings.app_name} — Private Messaging`;
  }
  const storiesSec = document.getElementById('stories-section');
  if (storiesSec && settings.stories_enabled !== undefined) {
    storiesSec.classList.toggle('hidden', !Boolean(settings.stories_enabled));
  }
}

// --- 5. AUTHENTICATION TABS & HANDLERS ---
function setAuthStatus(msg, isError = true) {
  const el = document.getElementById('auth-msg');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? '#d93025' : '#008069';
}

function switchAuthTab(tab) {
  setAuthStatus('');
  ['login', 'register', 'forgot'].forEach((t) => {
    document.getElementById(`tab-${t}`)?.classList.toggle('active', t === tab);
  });

  document.getElementById('login-form')?.classList.toggle('hidden', tab !== 'login');
  document.getElementById('register-form')?.classList.toggle('hidden', tab !== 'register');
  document.getElementById('forgot-form')?.classList.toggle('hidden', tab !== 'forgot');
  document.getElementById('reset-form')?.classList.add('hidden');
}

async function handleLogin(event) {
  if (event) event.preventDefault();
  setAuthStatus('');

  const email = document.getElementById('login-email')?.value.trim();
  const password = document.getElementById('login-password')?.value;

  if (!email || !password) {
    setAuthStatus('Please enter your Email ID and password.', true);
    return;
  }

  try {
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    });

    if (!data || !data.token || !data.user) {
      throw new Error('Invalid response from server.');
    }

    authToken = data.token;
    currentUser = data.user;
    setStoredItem('token', data.token);
    setStoredItem('user', data.user);

    enterChatApp();
    await bootstrapDashboard();
  } catch (err) {
    console.error('Login error:', err);
    setAuthStatus(err.message || 'Network error connecting to server.', true);
  }
}

async function handleRegister(event) {
  if (event) event.preventDefault();
  setAuthStatus('');

  const name = document.getElementById('reg-name')?.value.trim();
  const email = document.getElementById('reg-email')?.value.trim();
  const password = document.getElementById('reg-password')?.value;

  try {
    const data = await apiFetch('/api/register', {
      method: 'POST',
      body: JSON.stringify({ name, email, password })
    });

    switchAuthTab('login');
    const loginEmailInput = document.getElementById('login-email');
    if (loginEmailInput && email) loginEmailInput.value = email;
    setAuthStatus(data.message || 'Account created! Please log in.', false);
  } catch (err) {
    console.error('Register error:', err);
    setAuthStatus(err.message || 'Registration failed.', true);
  }
}

async function handleForgotPassword(event) {
  if (event) event.preventDefault();
  setAuthStatus('');

  const email = document.getElementById('forgot-email')?.value.trim();
  if (!email) return;

  try {
    const data = await apiFetch('/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email })
    });

    pendingResetEmail = email;
    document.getElementById('forgot-form')?.classList.add('hidden');
    document.getElementById('reset-form')?.classList.remove('hidden');
    setAuthStatus(data.message || 'Reset code sent! Enter the 6-digit code below.', false);
  } catch (err) {
    setAuthStatus(err.message || 'Failed to send reset code.', true);
  }
}

async function handleResetPassword(event) {
  if (event) event.preventDefault();
  setAuthStatus('');

  const code = document.getElementById('reset-code')?.value.trim();
  const newPassword = document.getElementById('reset-new-password')?.value;
  const email = pendingResetEmail || document.getElementById('forgot-email')?.value.trim();

  try {
    const data = await apiFetch('/api/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email, code, newPassword })
    });

    switchAuthTab('login');
    const loginEmailInput = document.getElementById('login-email');
    if (loginEmailInput && email) loginEmailInput.value = email;
    setAuthStatus(data.message || 'Password updated! You can now log in.', false);
  } catch (err) {
    setAuthStatus(err.message || 'Failed to update password.', true);
  }
}

function logout() {
  authToken = null;
  currentUser = null;
  activeRoom = null;
  clearAuthStorage();
  document.getElementById('chat-screen')?.classList.remove('mobile-chat-open');

  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  if (socket) {
    try {
      socket.disconnect();
    } catch (_) {}
    socket = null;
  }
  showAuthView();
}

// --- 6. VIEW & SIDEBAR NAVIGATION (INCLUDING MOBILE BACK) ---
function showAuthView() {
  document.getElementById('auth-screen')?.classList.remove('hidden');
  document.getElementById('chat-screen')?.classList.add('hidden');
}

function enterChatApp() {
  document.getElementById('auth-screen')?.classList.add('hidden');
  document.getElementById('chat-screen')?.classList.remove('hidden');
  if (window.innerWidth <= 768) {
    document.getElementById('right-presence-panel')?.classList.add('hidden');
  }
  renderMyHeaderProfile();
}

function closeMobileChat() {
  document.getElementById('chat-screen')?.classList.remove('mobile-chat-open');
  activeRoom = null;
}

function renderMyHeaderProfile() {
  if (!currentUser) return;
  const nameEl = document.getElementById('current-user-name');
  if (nameEl) nameEl.textContent = currentUser.name || 'User';

  const avatarEl = document.getElementById('my-avatar-circle');
  if (avatarEl) {
    if (currentUser.avatar_url) {
      avatarEl.innerHTML = `<img src="${escapeHtml(currentUser.avatar_url)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    } else {
      avatarEl.textContent = getInitials(currentUser.name);
    }
  }

  const adminBtn = document.getElementById('btn-admin');
  if (adminBtn) {
    adminBtn.classList.toggle('hidden', currentUser.role !== 'admin');
  }
}

function switchSidebarTab(tab) {
  document.getElementById('subtab-chats')?.classList.toggle('active', tab === 'chats');
  document.getElementById('subtab-users')?.classList.toggle('active', tab === 'users');

  document.getElementById('room-list')?.classList.toggle('hidden', tab !== 'chats');
  document.getElementById('all-users-list')?.classList.toggle('hidden', tab !== 'users');
}

function toggleRightPresencePanel() {
  document.getElementById('right-presence-panel')?.classList.toggle('hidden');
}

// --- 7. DASHBOARD BOOTSTRAP & REAL-TIME / FALLBACK SYNC ---
async function bootstrapDashboard() {
  if (currentUser && currentUser.id) {
    onlineUserIds.add(currentUser.id);
  }
  initSocketSafe();
  await Promise.all([loadRooms(), loadUsers(), loadStories()]);

  if (pollInterval) clearInterval(pollInterval);
  pollInterval = setInterval(async () => {
    if (!authToken) return;
    await loadRooms();
    await loadUsers();
    if (activeRoom && activeRoom.id) {
      await loadMessages(activeRoom.id, true);
    }
  }, 3000);
}

function initSocketSafe() {
  if (typeof io !== 'function' || !authToken) return;
  try {
    socket = io({
      auth: { token: authToken },
      transports: ['polling', 'websocket'],
      reconnectionAttempts: 3
    });

    socket.on('online_users_sync', (ids) => {
      onlineUserIds = new Set(ids || []);
      if (currentUser?.id) onlineUserIds.add(currentUser.id);
      renderUsersAndPresence();
      renderRoomsList();
    });

    socket.on('user_presence_changed', ({ userId, userName, isOnline, onlineUserIds: ids }) => {
      if (Array.isArray(ids)) {
        onlineUserIds = new Set(ids);
      } else if (userId) {
        if (isOnline) onlineUserIds.add(userId);
        else onlineUserIds.delete(userId);
      }
      if (currentUser?.id) onlineUserIds.add(currentUser.id);

      if (isOnline && userId !== currentUser?.id && userName) {
        showPresenceToast(`🟢 ${userName} is now online`);
      }

      renderUsersAndPresence();
      renderRoomsList();
      updateActiveRoomHeaderPresence();
    });

    socket.on('user_typing', ({ roomId, userId, userName, isTyping }) => {
      if (!activeRoom || roomId !== activeRoom.id || userId === currentUser?.id) return;
      const typingEl = document.getElementById('typing-indicator');
      if (!typingEl) return;
      if (isTyping) {
        typingEl.textContent = `${userName || 'Someone'} is typing...`;
        typingEl.classList.remove('hidden');
      } else {
        typingEl.classList.add('hidden');
      }
    });

    socket.on('receive_message', (msg) => {
      if (activeRoom && msg.room_id === activeRoom.id) {
        appendMessageToUI(msg);
      }
      loadRooms();
    });

    socket.on('refresh_rooms', () => loadRooms());
    socket.on('refresh_users', () => loadUsers());
    socket.on('refresh_stories', () => loadStories());
    socket.on('theme_updated', (settings) => applyTheme(settings));
  } catch (err) {
    console.warn('Socket.io unavailable on serverless host; using HTTP polling fallback:', err.message);
  }
}

function showPresenceToast(message) {
  const toast = document.getElementById('presence-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3200);
}

// --- 8. USERS, PRESENCE & SEARCH (NAME ONLY) ---
async function loadUsers(searchQuery = '') {
  try {
    const query = searchQuery ? `?q=${encodeURIComponent(searchQuery)}` : '';
    const users = await apiFetch(`/api/users${query}`);
    allUsersCache = Array.isArray(users) ? users : [];
    allUsersCache.forEach((u) => {
      if (u.isOnline) onlineUserIds.add(u.id);
      else onlineUserIds.delete(u.id);
    });
    renderUsersAndPresence();
  } catch (err) {
    console.error('Failed to load users:', err.message);
  }
}

function renderUsersAndPresence() {
  const badge = document.getElementById('users-count-badge');
  if (badge) badge.textContent = String(allUsersCache.length);

  const directoryEl = document.getElementById('all-users-list');
  if (directoryEl) {
    if (allUsersCache.length === 0) {
      directoryEl.innerHTML = `<div class="empty-state" style="padding:16px;">No other registered users yet.</div>`;
    } else {
      directoryEl.innerHTML = allUsersCache
        .map((u) => {
          const isOnline = onlineUserIds.has(u.id) || u.isOnline;
          return `
            <div class="room-item" onclick="startPrivateChat('${escapeHtml(String(u.id))}')">
              <div class="avatar-wrap">
                ${renderAvatarHtml(u.avatar_url, u.name)}
                <span class="status-dot ${isOnline ? 'online' : 'offline'}"></span>
              </div>
              <div class="room-info">
                <div class="room-top">
                  <strong>${escapeHtml(u.name)}</strong>
                  <span style="font-size:11px;color:${isOnline ? '#00a884' : '#8696a0'};">
                    ${isOnline ? '● Online' : formatLastSeen(u.last_seen)}
                  </span>
                </div>
                <div class="room-preview">${escapeHtml(u.about || 'Hey there! I am using CloakBox.')}</div>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  const onlineUsers = allUsersCache.filter((u) => onlineUserIds.has(u.id) || u.isOnline);
  const offlineUsers = allUsersCache.filter((u) => !onlineUserIds.has(u.id) && !u.isOnline);

  const totalOnlineCount = onlineUsers.length + (currentUser ? 1 : 0);
  const headerOnlineEl = document.getElementById('header-online-count');
  const panelOnlineEl = document.getElementById('online-panel-count');
  const panelOfflineEl = document.getElementById('offline-panel-count');

  if (headerOnlineEl) headerOnlineEl.textContent = String(totalOnlineCount);
  if (panelOnlineEl) panelOnlineEl.textContent = String(onlineUsers.length);
  if (panelOfflineEl) panelOfflineEl.textContent = String(offlineUsers.length);

  const onlineListEl = document.getElementById('online-now-list');
  if (onlineListEl) {
    onlineListEl.innerHTML =
      onlineUsers.length === 0
        ? `<div style="padding:10px;font-size:12px;color:#8696a0;">No other users online right now.</div>`
        : onlineUsers
            .map(
              (u) => `
              <div class="presence-item" onclick="startPrivateChatFromPanel('${escapeHtml(String(u.id))}')">
                <div class="avatar-wrap">
                  ${renderAvatarHtml(u.avatar_url, u.name)}
                  <span class="status-dot online"></span>
                </div>
                <div class="presence-meta">
                  <strong>${escapeHtml(u.name)}</strong>
                  <small style="color:#00a884;">● Online now</small>
                </div>
              </div>
            `
            )
            .join('');
  }

  const offlineListEl = document.getElementById('offline-now-list');
  if (offlineListEl) {
    offlineListEl.innerHTML = offlineUsers
      .map(
        (u) => `
        <div class="presence-item" onclick="startPrivateChatFromPanel('${escapeHtml(String(u.id))}')">
          <div class="avatar-wrap">
            ${renderAvatarHtml(u.avatar_url, u.name)}
            <span class="status-dot offline"></span>
          </div>
          <div class="presence-meta">
            <strong>${escapeHtml(u.name)}</strong>
            <small>${formatLastSeen(u.last_seen)}</small>
          </div>
        </div>
      `
      )
      .join('');
  }
}

function startPrivateChatFromPanel(userId) {
  if (window.innerWidth <= 768) {
    document.getElementById('right-presence-panel')?.classList.add('hidden');
  }
  startPrivateChat(userId);
}

async function handleSidebarSearch() {
  const input = document.getElementById('user-search-input');
  const dropdown = document.getElementById('search-results');
  const q = (input?.value || '').trim();

  if (!q) {
    dropdown?.classList.add('hidden');
    return;
  }

  try {
    const matches = await apiFetch(`/api/users/search?q=${encodeURIComponent(q)}`);
    if (!dropdown) return;

    if (!matches || matches.length === 0) {
      dropdown.innerHTML = `<div style="padding:10px;font-size:13px;color:#667781;">No user found with that name.</div>`;
    } else {
      dropdown.innerHTML = matches
        .map(
          (u) => `
          <div class="mini-item" onclick="selectSearchedUser('${escapeHtml(String(u.id))}')">
            <strong>${escapeHtml(u.name)}</strong>
            <span style="font-size:11px;color:${onlineUserIds.has(u.id) || u.isOnline ? '#00a884' : '#8696a0'};">
              ${onlineUserIds.has(u.id) || u.isOnline ? '● Online' : 'Offline'}
            </span>
          </div>
        `
        )
        .join('');
    }
    dropdown.classList.remove('hidden');
  } catch (err) {
    console.error('Search error:', err.message);
  }
}

function selectSearchedUser(userId) {
  const input = document.getElementById('user-search-input');
  const dropdown = document.getElementById('search-results');
  if (input) input.value = '';
  dropdown?.classList.add('hidden');
  startPrivateChat(userId);
}

// --- 9. ROOMS & CHAT MESSAGING (INSTANT OPEN + NON-DESTRUCTIVE POLLING) ---
async function loadRooms() {
  try {
    const rooms = await apiFetch('/api/rooms');
    roomsCache = Array.isArray(rooms) ? rooms : [];
    renderRoomsList();
  } catch (err) {
    console.error('Load rooms error:', err.message);
  }
}

function renderRoomsList() {
  const listEl = document.getElementById('room-list');
  if (!listEl) return;

  if (roomsCache.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:18px;font-size:13px;">No conversations yet. Switch to <strong>👥 People</strong> or search by Name above to start chatting!</div>`;
    return;
  }

  listEl.innerHTML = roomsCache
    .map((r) => {
      const isOnline = !r.is_group && r.otherUserId && (onlineUserIds.has(r.otherUserId) || r.isOnline);
      const isActive = activeRoom && activeRoom.id === r.id;
      const preview =
        r.lastMsgType === 'photo'
          ? '📷 Photo'
          : r.lastMsgType === 'video'
          ? '🎥 Video'
          : r.lastMsgType === 'voice'
          ? '🎤 Voice message'
          : r.lastMsgType === 'gift'
          ? '🎁 Virtual Gift'
          : r.lastMsg || 'Tap to start messaging';

      return `
        <div class="room-item ${isActive ? 'active' : ''}" onclick="openRoomById('${escapeHtml(r.id)}')">
          <div class="avatar-wrap">
            ${renderAvatarHtml(r.otherAvatar, r.displayName)}
            ${!r.is_group ? `<span class="status-dot ${isOnline ? 'online' : 'offline'}"></span>` : ''}
          </div>
          <div class="room-info">
            <div class="room-top">
              <strong>${escapeHtml(r.displayName)}</strong>
              ${r.is_group ? '<span class="group-badge">Group</span>' : ''}
            </div>
            <div class="room-preview">${escapeHtml(preview)}</div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function startPrivateChat(targetUserId) {
  try {
    // Open immediately from cache if room already exists (eliminates 2s delay)
    const existing = roomsCache.find(
      (r) => !r.is_group && String(r.otherUserId) === String(targetUserId)
    );
    if (existing) {
      switchSidebarTab('chats');
      activateRoom(existing);
      return;
    }

    const room = await apiFetch('/api/rooms/private', {
      method: 'POST',
      body: JSON.stringify({ targetUserId })
    });
    switchSidebarTab('chats');
    activateRoom(room);
    loadRooms();
  } catch (err) {
    alert(err.message || 'Could not open chat.');
  }
}

function openRoomById(roomId) {
  const found = roomsCache.find((r) => r.id === roomId);
  if (found) activateRoom(found);
}

async function activateRoom(room) {
  activeRoom = room;
  document.getElementById('chat-screen')?.classList.add('mobile-chat-open');

  clearTag();
  document.getElementById('typing-indicator')?.classList.add('hidden');
  document.getElementById('message-form')?.classList.remove('hidden');

  const titleEl = document.getElementById('active-room-title');
  if (titleEl) titleEl.textContent = room.displayName || 'Chat';

  const avatarEl = document.getElementById('active-room-avatar');
  if (avatarEl) {
    if (room.otherAvatar) {
      avatarEl.innerHTML = `<img src="${escapeHtml(room.otherAvatar)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    } else {
      avatarEl.textContent = getInitials(room.displayName);
    }
  }

  const profileBtn = document.getElementById('btn-view-profile');
  if (profileBtn) {
    profileBtn.classList.toggle('hidden', Boolean(room.is_group));
  }

  updateActiveRoomHeaderPresence();
  renderRoomsList();

  const container = document.getElementById('messages-container');
  if (container) {
    container.innerHTML = `<div class="empty-state">Loading messages...</div>`;
  }

  if (socket && socket.connected) {
    socket.emit('join_room', room.id);
  }

  await loadMessages(room.id, false);
}

function updateActiveRoomHeaderPresence() {
  if (!activeRoom) return;
  const subEl = document.getElementById('active-room-subtitle');
  const dotEl = document.getElementById('active-room-dot');

  if (activeRoom.is_group) {
    if (subEl) subEl.textContent = 'Group Conversation • Email IDs Hidden';
    dotEl?.classList.add('hidden');
    return;
  }

  const isOnline =
    activeRoom.otherUserId && (onlineUserIds.has(activeRoom.otherUserId) || activeRoom.isOnline);
  if (subEl) {
    subEl.textContent = isOnline
      ? '● Online • Email ID Hidden'
      : `${formatLastSeen(activeRoom.otherLastSeen)} • Email ID Hidden`;
  }
  if (dotEl) {
    dotEl.classList.remove('hidden');
    dotEl.classList.toggle('online', Boolean(isOnline));
    dotEl.classList.toggle('offline', !Boolean(isOnline));
  }
}

async function loadMessages(roomId, silent = false) {
  try {
    const messages = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`);
    if (activeRoom && activeRoom.id === roomId) {
      renderMessagesContainer(Array.isArray(messages) ? messages : [], silent);
    }
  } catch (err) {
    if (!silent) console.error('Load messages error:', err.message);
  }
}

function renderMessagesContainer(messages, isPolling = false) {
  const container = document.getElementById('messages-container');
  if (!container) return;

  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 60;

  if (!isPolling) {
    container.innerHTML = '';
    if (messages.length === 0) {
      container.innerHTML = `<div class="empty-state">🔒 End-to-end private chat. Say hello!</div>`;
      return;
    }
    messages.forEach((m) => appendMessageToUI(m, false));
    container.scrollTop = container.scrollHeight;
    return;
  }

  // During 3-second polling: NEVER clear container.innerHTML so active <video>/<audio> players never close or reset
  if (messages.length === 0) return;
  let addedAny = false;
  messages.forEach((m) => {
    if (m.id && !container.querySelector(`[data-msg-id="${m.id}"]`)) {
      appendMessageToUI(m, false);
      addedAny = true;
    }
  });

  if (addedAny && wasAtBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

function appendMessageToUI(msg, autoScroll = true) {
  const container = document.getElementById('messages-container');
  if (!container) return;

  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  if (msg.id && container.querySelector(`[data-msg-id="${msg.id}"]`)) return;

  const isMine = currentUser && String(msg.sender_id) === String(currentUser.id);
  const bubble = document.createElement('div');
  bubble.className = `message ${isMine ? 'sent' : 'received'}`;
  if (msg.id) bubble.setAttribute('data-msg-id', String(msg.id));

  let mediaHtml = '';
  if (msg.msg_type === 'photo' && msg.media_url) {
    mediaHtml = `<img src="${escapeHtml(msg.media_url)}" alt="Photo" style="max-width:240px;border-radius:8px;display:block;margin-bottom:4px;" />`;
  } else if (msg.msg_type === 'video' && msg.media_url) {
    mediaHtml = `<video src="${escapeHtml(msg.media_url)}" controls preload="metadata" playsinline style="max-width:250px;border-radius:8px;display:block;margin-bottom:4px;"></video>`;
  } else if (msg.msg_type === 'voice' && msg.media_url) {
    mediaHtml = `<audio src="${escapeHtml(msg.media_url)}" controls preload="metadata" style="max-width:230px;display:block;margin-bottom:4px;"></audio>`;
  } else if (msg.msg_type === 'file' && msg.media_url) {
    mediaHtml = `<a href="${escapeHtml(msg.media_url)}" target="_blank" rel="noopener" style="color:#008069;font-weight:600;">📎 ${escapeHtml(msg.content || 'Download File')}</a>`;
  } else if (msg.msg_type === 'gift') {
    mediaHtml = `<div style="font-size:38px;text-align:center;padding:4px 0;">${escapeHtml(msg.gift_data || '🎁')}</div>`;
  }

  const tagHtml = msg.tagged_user_name
    ? `<span style="background:rgba(0,128,105,0.12);color:#008069;padding:1px 6px;border-radius:4px;font-size:11px;margin-right:4px;">@${escapeHtml(msg.tagged_user_name)}</span>`
    : '';

  const senderHeader = !isMine
    ? `<div class="msg-sender" style="font-size:11px;font-weight:600;color:#008069;margin-bottom:2px;">${escapeHtml(msg.sender_name || '')}</div>`
    : '';

  const textHtml =
    msg.msg_type !== 'file' && msg.content
      ? `<div class="msg-text">${tagHtml}${escapeHtml(msg.content)}</div>`
      : '';

  const rawTime = msg.created_at || msg.timestamp;
  const timeStr = rawTime
    ? new Date(isNaN(Number(rawTime)) ? rawTime : Number(rawTime)).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
      })
    : '';

  bubble.innerHTML = `
    ${senderHeader}
    ${mediaHtml}
    ${textHtml}
    <div class="msg-time" style="font-size:10px;color:#667781;text-align:right;margin-top:2px;">${timeStr}</div>
  `;

  container.appendChild(bubble);
  if (autoScroll) container.scrollTop = container.scrollHeight;
}

function handleTypingInput() {
  if (!activeRoom || !socket || !socket.connected) return;
  socket.emit('typing_status', { roomId: activeRoom.id, isTyping: true });

  if (typingTimeout) clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    if (socket && socket.connected && activeRoom) {
      socket.emit('typing_status', { roomId: activeRoom.id, isTyping: false });
    }
  }, 1500);
}

async function sendMessage(event) {
  if (event) event.preventDefault();
  if (!activeRoom) return;

  const input = document.getElementById('message-input');
  const content = (input?.value || '').trim();
  if (!content) return;

  const payload = {
    roomId: activeRoom.id,
    content,
    msgType: 'text',
    taggedUserId: activeTaggedUser ? activeTaggedUser.id : null,
    taggedUserName: activeTaggedUser ? activeTaggedUser.name : null
  };

  if (input) input.value = '';
  clearTag();
  await emitSocketMessage(payload);
}

async function emitSocketMessage(payload) {
  if (socket && socket.connected) {
    socket.emit('send_message', payload);
    socket.emit('typing_status', { roomId: payload.roomId, isTyping: false });
    return;
  }

  // REST HTTP fallback so messaging works seamlessly on Vercel serverless
  try {
    const savedMsg = await apiFetch(`/api/rooms/${encodeURIComponent(payload.roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (savedMsg && savedMsg.id) {
      appendMessageToUI(savedMsg, true);
      loadRooms();
    }
  } catch (err) {
    alert(err.message || 'Failed to send message.');
  }
}

// --- 10. MEDIA UPLOAD, VOICE NOTES, GIFTS & TAGGING ---
async function handleMediaUpload(event) {
  const file = event.target?.files?.[0];
  if (!file || !activeRoom) return;

  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('isVoice', 'false');

    const uploaded = await apiFetch('/api/upload', {
      method: 'POST',
      body: formData
    });

    await emitSocketMessage({
      roomId: activeRoom.id,
      content: uploaded.originalName || file.name,
      msgType: uploaded.mediaType || 'file',
      mediaUrl: uploaded.url
    });
  } catch (err) {
    alert(err.message || 'Media upload failed.');
  } finally {
    event.target.value = '';
  }
}

async function startVoiceRecording() {
  if (!activeRoom) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('Voice recording is not supported in this browser.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream);
    audioChunks = [];
    voiceSeconds = 0;

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };

    mediaRecorder.start();
    document.getElementById('message-form')?.classList.add('hidden');
    document.getElementById('voice-recording-bar')?.classList.remove('hidden');

    const timerEl = document.getElementById('voice-timer');
    if (timerEl) timerEl.textContent = 'Recording 00:00...';

    voiceTimerInterval = setInterval(() => {
      voiceSeconds++;
      const mins = String(Math.floor(voiceSeconds / 60)).padStart(2, '0');
      const secs = String(voiceSeconds % 60).padStart(2, '0');
      if (timerEl) timerEl.textContent = `Recording ${mins}:${secs}...`;
    }, 1000);
  } catch (err) {
    alert('Microphone permission denied or unavailable.');
  }
}

function cancelVoiceRecording() {
  if (voiceTimerInterval) clearInterval(voiceTimerInterval);
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stream.getTracks().forEach((t) => t.stop());
    mediaRecorder.stop();
  }
  mediaRecorder = null;
  audioChunks = [];
  document.getElementById('voice-recording-bar')?.classList.add('hidden');
  if (activeRoom) document.getElementById('message-form')?.classList.remove('hidden');
}

function stopAndSendVoice() {
  if (!mediaRecorder || !activeRoom) return;
  if (voiceTimerInterval) clearInterval(voiceTimerInterval);

  const recorder = mediaRecorder;
  recorder.onstop = async () => {
    recorder.stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(audioChunks, { type: 'audio/webm' });
    const file = new File([blob], `voice_${Date.now()}.webm`, { type: 'audio/webm' });

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('isVoice', 'true');

      const uploaded = await apiFetch('/api/upload', {
        method: 'POST',
        body: formData
      });

      await emitSocketMessage({
        roomId: activeRoom.id,
        content: '🎤 Voice Message',
        msgType: 'voice',
        mediaUrl: uploaded.url
      });
    } catch (err) {
      alert(err.message || 'Failed to send voice note.');
    }
  };

  recorder.stop();
  mediaRecorder = null;
  document.getElementById('voice-recording-bar')?.classList.add('hidden');
  document.getElementById('message-form')?.classList.remove('hidden');
}

function toggleGiftPicker() {
  document.getElementById('gift-picker-popup')?.classList.toggle('hidden');
  document.getElementById('tag-picker-popup')?.classList.add('hidden');
}

async function sendGift(emoji, label) {
  if (!activeRoom) return;
  document.getElementById('gift-picker-popup')?.classList.add('hidden');
  await emitSocketMessage({
    roomId: activeRoom.id,
    content: `Sent ${label}`,
    msgType: 'gift',
    giftData: emoji
  });
}

function toggleTagPicker() {
  const popup = document.getElementById('tag-picker-popup');
  if (!popup) return;
  popup.classList.toggle('hidden');
  document.getElementById('gift-picker-popup')?.classList.add('hidden');
  if (!popup.classList.contains('hidden')) {
    searchUsersToTag();
  }
}

function searchUsersToTag() {
  const q = (document.getElementById('tag-search-input')?.value || '').trim().toLowerCase();
  const resultsEl = document.getElementById('tag-search-results');
  if (!resultsEl) return;

  const filtered = allUsersCache.filter((u) => !q || u.name.toLowerCase().includes(q));
  resultsEl.innerHTML = filtered
    .map(
      (u) => `
      <div class="mini-item" onclick="selectTagUser('${escapeHtml(String(u.id))}', '${escapeHtml(u.name)}')">
        <strong>${escapeHtml(u.name)}</strong>
      </div>
    `
    )
    .join('');
}

function selectTagUser(id, name) {
  activeTaggedUser = { id, name };
  document.getElementById('tag-picker-popup')?.classList.add('hidden');
  const banner = document.getElementById('active-tag-banner');
  const label = document.getElementById('tagged-person-label');
  if (label) label.textContent = `@${name}`;
  banner?.classList.remove('hidden');
}

function clearTag() {
  activeTaggedUser = null;
  document.getElementById('active-tag-banner')?.classList.add('hidden');
}

// --- 11. CONTACT PROFILE DRAWER & MY PROFILE MODAL ---
function openContactProfileDrawer() {
  if (!activeRoom || activeRoom.is_group) return;
  const drawer = document.getElementById('contact-profile-drawer');
  if (!drawer) return;

  const isOnline =
    activeRoom.otherUserId && (onlineUserIds.has(activeRoom.otherUserId) || activeRoom.isOnline);

  const avatarEl = document.getElementById('drawer-avatar');
  if (avatarEl) {
    if (activeRoom.otherAvatar) {
      avatarEl.innerHTML = `<img src="${escapeHtml(activeRoom.otherAvatar)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    } else {
      avatarEl.textContent = getInitials(activeRoom.displayName);
    }
  }

  const nameEl = document.getElementById('drawer-name');
  if (nameEl) nameEl.textContent = activeRoom.displayName || 'Contact';

  const statusEl = document.getElementById('drawer-status-badge');
  if (statusEl) {
    statusEl.textContent = isOnline ? '● Online' : formatLastSeen(activeRoom.otherLastSeen);
  }

  const aboutEl = document.getElementById('drawer-about');
  if (aboutEl) {
    aboutEl.textContent = activeRoom.otherAbout || 'Hey there! I am using CloakBox.';
  }

  drawer.classList.remove('hidden');
}

function closeContactProfileDrawer() {
  document.getElementById('contact-profile-drawer')?.classList.add('hidden');
}

function openMyProfileModal() {
  if (!currentUser) return;
  pendingAvatarUrl = currentUser.avatar_url || null;

  const nameInput = document.getElementById('edit-profile-name');
  const emailInput = document.getElementById('edit-profile-email');
  const aboutInput = document.getElementById('edit-profile-about');
  const previewEl = document.getElementById('edit-avatar-preview');

  if (nameInput) nameInput.value = currentUser.name || '';
  if (emailInput) emailInput.value = currentUser.email || '';
  if (aboutInput) aboutInput.value = currentUser.about || 'Hey there! I am using CloakBox.';
  if (previewEl) {
    if (pendingAvatarUrl) {
      previewEl.innerHTML = `<img src="${escapeHtml(pendingAvatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    } else {
      previewEl.textContent = getInitials(currentUser.name);
    }
  }

  document.getElementById('my-profile-modal')?.classList.remove('hidden');
}

function closeMyProfileModal() {
  document.getElementById('my-profile-modal')?.classList.add('hidden');
}

async function uploadMyAvatar(event) {
  const file = event.target?.files?.[0];
  if (!file) return;
  try {
    const formData = new FormData();
    formData.append('file', file);
    const uploaded = await apiFetch('/api/upload', {
      method: 'POST',
      body: formData
    });
    pendingAvatarUrl = uploaded.url;
    const previewEl = document.getElementById('edit-avatar-preview');
    if (previewEl) {
      previewEl.innerHTML = `<img src="${escapeHtml(pendingAvatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    }
  } catch (err) {
    alert(err.message || 'Avatar upload failed.');
  }
}

async function saveMyProfile() {
  const name = document.getElementById('edit-profile-name')?.value.trim();
  const about = document.getElementById('edit-profile-about')?.value.trim();
  if (!name) {
    alert('Display Name is required.');
    return;
  }

  try {
    const updated = await apiFetch('/api/profile', {
      method: 'PUT',
      body: JSON.stringify({ name, about, avatar_url: pendingAvatarUrl })
    });
    currentUser = { ...currentUser, ...updated };
    setStoredItem('user', currentUser);
    renderMyHeaderProfile();
    closeMyProfileModal();
  } catch (err) {
    alert(err.message || 'Failed to save profile.');
  }
}

// --- 12. 24-HOUR STORIES ---
async function loadStories() {
  try {
    const stories = await apiFetch('/api/stories');
    storiesCache = Array.isArray(stories) ? stories : [];
    renderStoriesBar();
  } catch (err) {
    console.error('Load stories error:', err.message);
  }
}

function renderStoriesBar() {
  const container = document.getElementById('stories-list');
  if (!container) return;

  container.innerHTML = storiesCache
    .map(
      (s) => `
      <div class="story-circle" onclick="viewStory('${escapeHtml(String(s.id))}')">
        <div class="ring" style="background:${escapeHtml(s.bg_color || '#008069')};color:#fff;">
          ${getInitials(s.user_name)}
        </div>
        <span>${escapeHtml(s.user_name)}</span>
      </div>
    `
    )
    .join('');
}

function openCreateStoryModal() {
  selectedStoryUsers.clear();
  updateSelectedStoryUsersDisplay();
  document.getElementById('story-caption-input').value = '';
  document.getElementById('story-file-input').value = '';
  document.getElementById('story-privacy-select').value = 'all';
  document.getElementById('story-selected-users-box')?.classList.add('hidden');
  document.getElementById('create-story-modal')?.classList.remove('hidden');
}

function closeCreateStoryModal() {
  document.getElementById('create-story-modal')?.classList.add('hidden');
}

function toggleCustomStoryPermissions() {
  const val = document.getElementById('story-privacy-select')?.value;
  const box = document.getElementById('story-selected-users-box');
  box?.classList.toggle('hidden', val !== 'selected');
  if (val === 'selected') searchStoryPermissionUsers();
}

function searchStoryPermissionUsers() {
  const q = (document.getElementById('story-perm-search')?.value || '').trim().toLowerCase();
  const resEl = document.getElementById('story-perm-results');
  if (!resEl) return;

  const filtered = allUsersCache.filter((u) => !q || u.name.toLowerCase().includes(q));
  resEl.innerHTML = filtered
    .map(
      (u) => `
      <div class="mini-item" onclick="toggleStoryAllowedUser('${escapeHtml(String(u.id))}', '${escapeHtml(u.name)}')">
        <span>${escapeHtml(u.name)}</span>
        <strong>${selectedStoryUsers.has(String(u.id)) ? '✓ Added' : '+ Add'}</strong>
      </div>
    `
    )
    .join('');
}

function toggleStoryAllowedUser(id, name) {
  if (selectedStoryUsers.has(id)) selectedStoryUsers.delete(id);
  else selectedStoryUsers.set(id, name);
  updateSelectedStoryUsersDisplay();
  searchStoryPermissionUsers();
}

function updateSelectedStoryUsersDisplay() {
  const el = document.getElementById('story-allowed-display');
  if (!el) return;
  const names = Array.from(selectedStoryUsers.values());
  el.textContent = names.length > 0 ? names.join(', ') : 'None';
}

async function publishStory() {
  const fileInput = document.getElementById('story-file-input');
  const caption = document.getElementById('story-caption-input')?.value.trim();
  const bgColor = document.getElementById('story-bg-color')?.value || '#008069';
  const privacy = document.getElementById('story-privacy-select')?.value || 'all';
  const file = fileInput?.files?.[0];

  try {
    let mediaType = 'text';
    let mediaUrl = null;

    if (file) {
      const formData = new FormData();
      formData.append('file', file);
      const uploaded = await apiFetch('/api/upload', {
        method: 'POST',
        body: formData
      });
      mediaType = uploaded.mediaType;
      mediaUrl = uploaded.url;
    }

    await apiFetch('/api/stories', {
      method: 'POST',
      body: JSON.stringify({
        mediaType,
        mediaUrl,
        caption,
        bgColor,
        privacy,
        allowedUserIds: Array.from(selectedStoryUsers.keys())
      })
    });

    closeCreateStoryModal();
    await loadStories();
  } catch (err) {
    alert(err.message || 'Failed to publish story.');
  }
}

function viewStory(storyId) {
  const story = storiesCache.find((s) => String(s.id) === String(storyId));
  if (!story) return;
  currentViewedStory = story;

  document.getElementById('story-viewer-author').textContent = story.user_name || 'User';
  const rawStoryTime = story.created_at || story.timestamp;
  document.getElementById('story-viewer-meta').textContent = rawStoryTime
    ? new Date(isNaN(Number(rawStoryTime)) ? rawStoryTime : Number(rawStoryTime)).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
      })
    : '';

  const delBtn = document.getElementById('btn-delete-story');
  if (delBtn) {
    delBtn.classList.toggle('hidden', String(story.user_id) !== String(currentUser?.id));
  }

  const card = document.getElementById('story-viewer-card');
  if (card) card.style.background = story.bg_color || '#008069';

  const bodyEl = document.getElementById('story-viewer-body');
  if (bodyEl) {
    if (story.media_type === 'photo' && story.media_url) {
      bodyEl.innerHTML = `<img src="${escapeHtml(story.media_url)}" alt="" style="max-width:100%;max-height:360px;border-radius:8px;" />`;
    } else if (story.media_type === 'video' && story.media_url) {
      bodyEl.innerHTML = `<video src="${escapeHtml(story.media_url)}" controls autoplay style="max-width:100%;max-height:360px;border-radius:8px;"></video>`;
    } else {
      bodyEl.innerHTML = `<div style="font-size:22px;color:#fff;padding:40px 20px;text-align:center;">${escapeHtml(story.caption || '')}</div>`;
    }
  }

  const capEl = document.getElementById('story-viewer-caption');
  if (capEl) capEl.textContent = story.media_url ? story.caption || '' : '';

  document.getElementById('view-story-modal')?.classList.remove('hidden');
}

function closeViewStoryModal(event) {
  if (event && event.target && event.target.id === 'view-story-modal') {
    forceCloseStoryModal();
  }
}

function forceCloseStoryModal() {
  currentViewedStory = null;
  document.getElementById('view-story-modal')?.classList.add('hidden');
}

async function deleteCurrentStory() {
  if (!currentViewedStory) return;
  try {
    await apiFetch(`/api/stories/${encodeURIComponent(currentViewedStory.id)}`, {
      method: 'DELETE'
    });
    forceCloseStoryModal();
    await loadStories();
  } catch (err) {
    alert(err.message || 'Could not delete story.');
  }
}

// --- 13. GROUP CREATION MODAL ---
function openGroupModal() {
  selectedGroupMembers.clear();
  updateSelectedGroupMembersDisplay();
  document.getElementById('group-name-input').value = '';
  document.getElementById('group-user-search').value = '';
  searchGroupUsers();
  document.getElementById('group-modal')?.classList.remove('hidden');
}

function closeGroupModal() {
  document.getElementById('group-modal')?.classList.add('hidden');
}

function searchGroupUsers() {
  const q = (document.getElementById('group-user-search')?.value || '').trim().toLowerCase();
  const resEl = document.getElementById('group-search-results');
  if (!resEl) return;

  const filtered = allUsersCache.filter((u) => !q || u.name.toLowerCase().includes(q));
  resEl.innerHTML = filtered
    .map(
      (u) => `
      <div class="mini-item" onclick="toggleGroupMember('${escapeHtml(String(u.id))}', '${escapeHtml(u.name)}')">
        <span>${escapeHtml(u.name)}</span>
        <strong>${selectedGroupMembers.has(String(u.id)) ? '✓ Selected' : '+ Add'}</strong>
      </div>
    `
    )
    .join('');
}

function toggleGroupMember(id, name) {
  if (selectedGroupMembers.has(id)) selectedGroupMembers.delete(id);
  else selectedGroupMembers.set(id, name);
  updateSelectedGroupMembersDisplay();
  searchGroupUsers();
}

function updateSelectedGroupMembersDisplay() {
  const el = document.getElementById('selected-members-display');
  if (!el) return;
  const names = Array.from(selectedGroupMembers.values());
  el.textContent = names.length > 0 ? names.join(', ') : 'None';
}

async function createGroup() {
  const groupName = document.getElementById('group-name-input')?.value.trim();
  const memberIds = Array.from(selectedGroupMembers.keys());

  if (!groupName || memberIds.length === 0) {
    alert('Enter a group name and select at least one member.');
    return;
  }

  try {
    const room = await apiFetch('/api/rooms/group', {
      method: 'POST',
      body: JSON.stringify({ groupName, memberIds })
    });
    closeGroupModal();
    await loadRooms();
    activateRoom(room);
  } catch (err) {
    alert(err.message || 'Could not create group.');
  }
}

// --- 14. ADMIN PANEL MODAL ---
async function openAdminModal() {
  if (currentUser?.role !== 'admin') return;
  try {
    const [settings, usersResp] = await Promise.all([
      apiFetch('/api/settings'),
      apiFetch('/api/admin/users')
    ]);

    document.getElementById('admin-app-name').value = settings.app_name || 'CloakBox';
    document.getElementById('admin-primary-color').value = settings.primary_color || '#008069';
    document.getElementById('admin-bg-color').value = settings.bg_color || '#efeae2';
    document.getElementById('admin-sidebar-color').value = settings.sidebar_color || '#ffffff';
    document.getElementById('admin-stories-enabled').checked = Boolean(settings.stories_enabled);

    const usersListEl = document.getElementById('admin-users-list');
    const adminUsers = usersResp.users || [];
    if (usersListEl) {
      usersListEl.innerHTML = adminUsers
        .map(
          (u) => `
          <div class="mini-item">
            <span>${escapeHtml(u.name)} (${escapeHtml(u.role)})</span>
            <label style="font-size:12px;display:flex;align-items:center;gap:4px;">
              <input type="checkbox" ${u.can_post_story ? 'checked' : ''} onchange="toggleUserStoryPerm('${escapeHtml(String(u.id))}', this.checked)" />
              Stories
            </label>
          </div>
        `
        )
        .join('');
    }

    document.getElementById('admin-modal')?.classList.remove('hidden');
  } catch (err) {
    alert(err.message || 'Failed to load admin controls.');
  }
}

function closeAdminModal() {
  document.getElementById('admin-modal')?.classList.add('hidden');
}

async function toggleUserStoryPerm(userId, canPostStory) {
  try {
    await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/story-permission`, {
      method: 'POST',
      body: JSON.stringify({ can_post_story: canPostStory })
    });
  } catch (err) {
    alert(err.message || 'Failed to update user permission.');
  }
}

async function saveAdminSettings() {
  const payload = {
    app_name: document.getElementById('admin-app-name')?.value.trim() || 'CloakBox',
    primary_color: document.getElementById('admin-primary-color')?.value || '#008069',
    bg_color: document.getElementById('admin-bg-color')?.value || '#efeae2',
    sidebar_color: document.getElementById('admin-sidebar-color')?.value || '#ffffff',
    stories_enabled: document.getElementById('admin-stories-enabled')?.checked
  };

  try {
    const updated = await apiFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    applyTheme(updated);
    closeAdminModal();
  } catch (err) {
    alert(err.message || 'Failed to save admin settings.');
  }
}

// --- 15. UTILITIES ---
function getInitials(name) {
  if (!name) return '?';
  return String(name).trim().charAt(0).toUpperCase();
}

function renderAvatarHtml(avatarUrl, name) {
  if (avatarUrl) {
    return `<div class="avatar-circle"><img src="${escapeHtml(avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" /></div>`;
  }
  return `<div class="avatar-circle">${escapeHtml(getInitials(name))}</div>`;
}

function formatLastSeen(ts) {
  if (!ts) return 'Offline';
  const date = new Date(isNaN(Number(ts)) ? ts : Number(ts));
  if (Number.isNaN(date.getTime())) return 'Offline';
  return `Last seen ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
