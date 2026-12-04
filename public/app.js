// ============================================================
// CloakBox (MailChat) Frontend Application (public/app.js)
// Safe JSON.parse + REST API + Vercel-Compatible Socket.IO
// ============================================================

// --- 1. SAFE LOCALSTORAGE JSON PARSER (Prevents "undefined" is not valid JSON) ---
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
  } catch (err) {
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

// --- 2. GLOBAL APPLICATION STATE ---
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
let pollInterval = null;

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

  if (response.status === 401 || response.status === 403) {
    if (endpoint !== '/api/login' && endpoint !== '/api/register') {
      logoutUser();
    }
  }

  if (!response.ok) {
    throw new Error(data?.error || `Request failed (${response.status})`);
  }

  return data;
}

// --- 4. INITIALIZATION ---
document.addEventListener('DOMContentLoaded', async () => {
  await loadAppSettings();

  if (authToken && currentUser && currentUser.id) {
    showMainApp();
    await bootstrapDashboard();
  } else {
    clearAuthStorage();
    showAuthScreen();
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
  if (settings.primary_color) root.style.setProperty('--primary-color', settings.primary_color);
  if (settings.bg_color) root.style.setProperty('--bg-color', settings.bg_color);
  if (settings.sidebar_color) root.style.setProperty('--sidebar-color', settings.sidebar_color);
}

// --- 5. AUTHENTICATION (LOGIN, REGISTER, FORGOT PASSWORD) ---
function showAuthMessage(msg, isError = true) {
  const box =
    document.getElementById('auth-error') ||
    document.getElementById('authError') ||
    document.getElementById('error-msg');
  if (box) {
    box.textContent = msg;
    box.style.color = isError ? '#d93025' : '#008069';
    box.style.display = msg ? 'block' : 'none';
  } else if (msg) {
    alert(msg);
  }
}

async function loginUser(email, password) {
  showAuthMessage('');
  try {
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    });

    if (!data || !data.token || !data.user) {
      throw new Error('Invalid server response during login.');
    }

    authToken = data.token;
    currentUser = data.user;
    setStoredItem('token', data.token);
    setStoredItem('user', data.user);

    showMainApp();
    await bootstrapDashboard();
  } catch (err) {
    console.error('Login failed:', err);
    showAuthMessage(err.message || 'Network error connecting to server.', true);
  }
}

async function registerUser(name, email, password) {
  showAuthMessage('');
  try {
    const data = await apiFetch('/api/register', {
      method: 'POST',
      body: JSON.stringify({ name, email, password })
    });
    showAuthMessage(data.message || 'Registered successfully! Please log in.', false);
    return true;
  } catch (err) {
    console.error('Register failed:', err);
    showAuthMessage(err.message || 'Registration failed.', true);
    return false;
  }
}

async function requestPasswordReset(email) {
  showAuthMessage('');
  try {
    const data = await apiFetch('/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email })
    });
    showAuthMessage(data.message || 'Reset code sent!', false);
    return true;
  } catch (err) {
    showAuthMessage(err.message || 'Failed to send reset code.', true);
    return false;
  }
}

async function confirmPasswordReset(email, code, newPassword) {
  showAuthMessage('');
  try {
    const data = await apiFetch('/api/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email, code, newPassword })
    });
    showAuthMessage(data.message || 'Password updated! You can now log in.', false);
    return true;
  } catch (err) {
    showAuthMessage(err.message || 'Failed to reset password.', true);
    return false;
  }
}

function logoutUser() {
  authToken = null;
  currentUser = null;
  activeRoom = null;
  clearAuthStorage();
  if (pollInterval) clearInterval(pollInterval);
  if (socket) {
    try {
      socket.disconnect();
    } catch (_) {}
    socket = null;
  }
  showAuthScreen();
}

// --- 6. VIEW SWITCHING ---
function showAuthScreen() {
  const authEl = document.getElementById('auth-screen') || document.getElementById('authContainer');
  const appEl = document.getElementById('app-screen') || document.getElementById('chatContainer');
  if (authEl) authEl.style.display = 'flex';
  if (appEl) appEl.style.display = 'none';
}

function showMainApp() {
  const authEl = document.getElementById('auth-screen') || document.getElementById('authContainer');
  const appEl = document.getElementById('app-screen') || document.getElementById('chatContainer');
  if (authEl) authEl.style.display = 'none';
  if (appEl) appEl.style.display = 'flex';
}

// --- 7. DASHBOARD & REAL-TIME / FALLBACK SYNC ---
async function bootstrapDashboard() {
  initSocketSafe();
  await Promise.all([loadRooms(), loadUsers(), loadStories()]);

  // Polling fallback for Vercel serverless (where persistent WebSockets are unavailable)
  if (pollInterval) clearInterval(pollInterval);
  pollInterval = setInterval(async () => {
    if (!authToken) return;
    await loadRooms();
    if (activeRoom && activeRoom.id) {
      await loadMessages(activeRoom.id);
    }
  }, 4000);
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
      renderUsersList();
      renderRoomsList();
    });

    socket.on('user_presence_changed', ({ onlineUserIds: ids }) => {
      if (Array.isArray(ids)) onlineUserIds = new Set(ids);
      renderUsersList();
      renderRoomsList();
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
    console.warn('Socket.io unavailable; using REST polling fallback:', err.message);
  }
}

// --- 8. USERS, ROOMS, MESSAGES & MEDIA ---
async function loadUsers(searchQuery = '') {
  try {
    const query = searchQuery ? `?q=${encodeURIComponent(searchQuery)}` : '';
    allUsersCache = await apiFetch(`/api/users${query}`);
    renderUsersList();
  } catch (err) {
    console.error('Load users error:', err.message);
  }
}

async function loadRooms() {
  try {
    roomsCache = await apiFetch('/api/rooms');
    renderRoomsList();
  } catch (err) {
    console.error('Load rooms error:', err.message);
  }
}

async function openPrivateChat(targetUserId) {
  const room = await apiFetch('/api/rooms/private', {
    method: 'POST',
    body: JSON.stringify({ targetUserId })
  });
  activeRoom = room;
  if (socket && socket.connected) socket.emit('join_room', room.id);
  await loadRooms();
  await loadMessages(room.id);
  return room;
}

async function createGroupChat(groupName, memberIds) {
  const room = await apiFetch('/api/rooms/group', {
    method: 'POST',
    body: JSON.stringify({ groupName, memberIds })
  });
  activeRoom = room;
  if (socket && socket.connected) socket.emit('join_room', room.id);
  await loadRooms();
  await loadMessages(room.id);
  return room;
}

async function loadMessages(roomId) {
  try {
    const messages = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`);
    renderMessagesList(messages);
  } catch (err) {
    console.error('Load messages error:', err.message);
  }
}

function sendMessage(content, msgType = 'text', mediaUrl = null, giftData = null) {
  if (!activeRoom || !activeRoom.id) return;
  if (socket && socket.connected) {
    socket.emit('send_message', {
      roomId: activeRoom.id,
      content,
      msgType,
      mediaUrl,
      giftData
    });
  } else {
    alert('Real-time socket is disconnected on serverless hosting. Deploy backend on Render/Railway for instant WebSocket delivery.');
  }
}

async function uploadMediaFile(file, isVoice = false) {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('isVoice', String(isVoice));
  return apiFetch('/api/upload', {
    method: 'POST',
    body: formData
  });
}

// --- 9. STORIES & PROFILE ---
async function loadStories() {
  try {
    storiesCache = await apiFetch('/api/stories');
    renderStoriesList();
  } catch (err) {
    console.error('Load stories error:', err.message);
  }
}

async function postStory(payload) {
  const res = await apiFetch('/api/stories', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  await loadStories();
  return res;
}

async function updateProfile(name, about, avatar_url) {
  const updated = await apiFetch('/api/profile', {
    method: 'PUT',
    body: JSON.stringify({ name, about, avatar_url })
  });
  currentUser = { ...currentUser, ...updated };
  setStoredItem('user', currentUser);
  return currentUser;
}

// --- 10. UI RENDER HOOKS (Connect to your HTML containers) ---
function renderUsersList() {
  const container = document.getElementById('users-list');
  if (!container) return;
  container.innerHTML = allUsersCache
    .map(
      (u) => `
      <div class="user-item" onclick="openPrivateChat(${u.id})">
        <strong>${escapeHtml(u.name)}</strong>
        <span>${u.isOnline || onlineUserIds.has(u.id) ? '🟢 Online' : 'Offline'}</span>
      </div>`
    )
    .join('');
}

function renderRoomsList() {
  const container = document.getElementById('rooms-list');
  if (!container) return;
  container.innerHTML = roomsCache
    .map(
      (r) => `
      <div class="room-item" onclick="selectRoom('${escapeHtml(r.id)}')">
        <strong>${escapeHtml(r.displayName)}</strong>
        <small>${escapeHtml(r.lastMsg || 'No messages yet')}</small>
      </div>`
    )
    .join('');
}

function selectRoom(roomId) {
  const found = roomsCache.find((r) => r.id === roomId);
  if (!found) return;
  activeRoom = found;
  if (socket && socket.connected) socket.emit('join_room', roomId);
  loadMessages(roomId);
}

function renderMessagesList(messages) {
  const container = document.getElementById('messages-list');
  if (!container) return;
  container.innerHTML = '';
  messages.forEach(appendMessageToUI);
  container.scrollTop = container.scrollHeight;
}

function appendMessageToUI(msg) {
  const container = document.getElementById('messages-list');
  if (!container) return;
  const isMine = currentUser && Number(msg.sender_id) === Number(currentUser.id);
  const div = document.createElement('div');
  div.className = isMine ? 'message mine' : 'message theirs';
  div.innerHTML = `
    <div class="sender">${escapeHtml(msg.sender_name || '')}</div>
    <div class="body">${escapeHtml(msg.content || '')}</div>
  `;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function renderStoriesList() {
  const container = document.getElementById('stories-list');
  if (!container) return;
  container.innerHTML = storiesCache
    .map(
      (s) => `
      <div class="story-item">
        <strong>${escapeHtml(s.user_name)}</strong>: ${escapeHtml(s.caption || s.media_type)}
      </div>`
    )
    .join('');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
