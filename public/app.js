let token = localStorage.getItem('mailchat_token');
let currentUser = JSON.parse(localStorage.getItem('mailchat_user') || 'null');
let activeRoomId = null;
let activeContactProfile = null;
let selectedGroupMembers = new Map();
let storyAllowedUsers = new Map();
let activeTagUser = null;
let currentTheme = {};
let activeStories = [];
let viewingStoryId = null;
let socket = null;
let pendingAvatarUrl = null;
let activeSidebarTab = 'chats';
let allRegisteredUsers = [];
let onlineUserIdsSet = new Set();
let typingTimeout = null;

// PWA App Installation Prompt State
let deferredInstallPrompt = null;

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  const authBtn = document.getElementById('auth-install-btn');
  const sideBtn = document.getElementById('sidebar-install-btn');
  if (authBtn) authBtn.textContent = '✅ Installed';
  if (sideBtn) sideBtn.textContent = '✅';
});

async function triggerAppInstall() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choiceResult = await deferredInstallPrompt.userChoice;
    if (choiceResult.outcome === 'accepted') {
      deferredInstallPrompt = null;
    }
  } else {
    document.getElementById('install-guide-modal').classList.remove('hidden');
  }
}

function closeInstallGuideModal() {
  document.getElementById('install-guide-modal').classList.add('hidden');
}

// Voice Recording State
let mediaRecorder = null;
let audioChunks = [];
let voiceTimerInterval = null;
let voiceSeconds = 0;

function formatLastSeen(ts) {
  if (!ts) return 'Offline';
  const d = new Date(ts);
  return `Last seen ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function showPresenceToast(text) {
  const toast = document.getElementById('presence-toast');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.remove('hidden');
  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => {
    toast.classList.add('hidden');
  }, 3500);
}

function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });

  socket.on('online_users_sync', (ids) => {
    onlineUserIdsSet = new Set(ids);
    refreshAllPresenceUI();
  });

  socket.on('user_presence_changed', ({ userId, userName, isOnline, lastSeen, onlineUserIds }) => {
    onlineUserIdsSet = new Set(onlineUserIds);

    const userObj = allRegisteredUsers.find((u) => u.id === userId);
    if (userObj) {
      userObj.isOnline = isOnline;
      if (lastSeen) userObj.last_seen = lastSeen;
    }

    if (userId !== currentUser.id) {
      showPresenceToast(isOnline ? `🟢 ${userName} just logged in` : `⚪ ${userName} went offline`);
    }

    refreshAllPresenceUI();
  });

  socket.on('user_typing', ({ roomId, userId, userName, isTyping }) => {
    if (roomId !== activeRoomId || userId === currentUser.id) return;
    const bar = document.getElementById('typing-indicator');
    if (isTyping) {
      bar.textContent = `${userName} is typing...`;
      bar.classList.remove('hidden');
    } else {
      bar.classList.add('hidden');
    }
  });

  socket.on('theme_updated', (newSettings) => {
    applyTheme(newSettings);
  });

  socket.on('refresh_rooms', () => {
    if (token) loadRooms();
  });

  socket.on('refresh_users', () => {
    if (token) loadAllPeople();
  });

  socket.on('refresh_stories', () => {
    if (token) loadStories();
  });

  socket.on('receive_message', (msg) => {
    if (msg.room_id === activeRoomId) {
      document.getElementById('typing-indicator').classList.add('hidden');
      renderMessage(msg);
    }
  });
}

function refreshAllPresenceUI() {
  renderRightPresenceSidePanel();
  renderAllUsersList(allRegisteredUsers);
  loadRooms();

  if (activeContactProfile) {
    const isOnline = onlineUserIdsSet.has(activeContactProfile.id);
    activeContactProfile.isOnline = isOnline;
    const dot = document.getElementById('active-room-dot');
    dot.classList.remove('hidden', 'online', 'offline');
    dot.classList.add(isOnline ? 'online' : 'offline');

    const sub = document.getElementById('active-room-subtitle');
    sub.textContent = isOnline
      ? '● Online now'
      : formatLastSeen(activeContactProfile.last_seen);
    sub.style.color = isOnline ? '#00a884' : '#667781';

    const drawerBadge = document.getElementById('drawer-status-badge');
    if (drawerBadge) {
      drawerBadge.textContent = isOnline ? '● Online' : `○ ${formatLastSeen(activeContactProfile.last_seen)}`;
      drawerBadge.style.background = isOnline ? '#e7fce3' : '#f0f2f5';
      drawerBadge.style.color = isOnline ? '#008069' : '#667781';
    }
  }
}

function toggleRightPresencePanel() {
  const panel = document.getElementById('right-presence-panel');
  panel.classList.toggle('hidden');
}

function renderRightPresenceSidePanel() {
  const onlineListEl = document.getElementById('online-now-list');
  const offlineListEl = document.getElementById('offline-now-list');

  const onlineUsers = allRegisteredUsers.filter((u) => onlineUserIdsSet.has(u.id));
  const offlineUsers = allRegisteredUsers.filter((u) => !onlineUserIdsSet.has(u.id));

  document.getElementById('online-panel-count').textContent = onlineUsers.length;
  document.getElementById('header-online-count').textContent = onlineUsers.length;
  document.getElementById('offline-panel-count').textContent = offlineUsers.length;

  onlineListEl.innerHTML = '';
  if (onlineUsers.length === 0) {
    onlineListEl.innerHTML = '<div class="presence-empty">No other users logged in right now.</div>';
  } else {
    onlineUsers.forEach((u) => {
      const card = document.createElement('div');
      card.className = 'presence-user-card';
      card.innerHTML = `
        <div class="avatar-wrap">
          <div class="avatar-circle sm">${renderAvatarHtml(u.name, u.avatar_url)}</div>
          <span class="status-dot online"></span>
        </div>
        <div class="presence-info">
          <div class="presence-name">${escapeHtml(u.name)}</div>
          <div class="presence-email">${escapeHtml(u.about || 'Available')}</div>
        </div>
        <span class="presence-badge-live">ONLINE</span>
      `;
      card.onclick = () => startPrivateChat(u.id);
      onlineListEl.appendChild(card);
    });
  }

  offlineListEl.innerHTML = '';
  if (offlineUsers.length === 0) {
    offlineListEl.innerHTML = '<div class="presence-empty">Everyone is online!</div>';
  } else {
    offlineUsers.forEach((u) => {
      const card = document.createElement('div');
      card.className = 'presence-user-card';
      card.innerHTML = `
        <div class="avatar-wrap">
          <div class="avatar-circle sm">${renderAvatarHtml(u.name, u.avatar_url)}</div>
          <span class="status-dot offline"></span>
        </div>
        <div class="presence-info">
          <div class="presence-name">${escapeHtml(u.name)}</div>
          <div class="presence-email">${formatLastSeen(u.last_seen)}</div>
        </div>
      `;
      card.onclick = () => startPrivateChat(u.id);
      offlineListEl.appendChild(card);
    });
  }
}

// --- THEME ---
async function loadTheme() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  applyTheme(settings);
}

function applyTheme(settings) {
  currentTheme = settings;
  document.documentElement.style.setProperty('--primary-color', settings.primary_color);
  document.documentElement.style.setProperty('--bg-color', settings.bg_color);
  document.documentElement.style.setProperty('--sidebar-color', settings.sidebar_color);
  document.title = settings.app_name;
  document.getElementById('auth-app-title').textContent = settings.app_name;

  const storiesSec = document.getElementById('stories-section');
  if (storiesSec) {
    if (settings.stories_enabled === 0) storiesSec.classList.add('hidden');
    else storiesSec.classList.remove('hidden');
  }
}

function renderAvatarHtml(name, avatarUrl) {
  if (avatarUrl) {
    return `<img src="${avatarUrl}" alt="${escapeHtml(name)}" />`;
  }
  return escapeHtml((name || '?')[0].toUpperCase());
}

// --- AUTH (EMAIL ID USED FOR LOGIN ONLY) ---
function switchAuthTab(tab) {
  ['login', 'register', 'forgot', 'reset'].forEach((id) => {
    document.getElementById(`${id}-form`).classList.add('hidden');
  });
  ['login', 'register', 'forgot'].forEach((id) => {
    document.getElementById(`tab-${id}`).classList.remove('active');
  });

  document.getElementById(`${tab}-form`).classList.remove('hidden');
  if (document.getElementById(`tab-${tab}`)) {
    document.getElementById(`tab-${tab}`).classList.add('active');
  }
  document.getElementById('auth-msg').textContent = '';
}

async function handleRegister(e) {
  e.preventDefault();
  const name = document.getElementById('reg-name').value;
  const email = document.getElementById('reg-email').value;
  const password = document.getElementById('reg-password').value;

  const res = await fetch('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password })
  });
  const data = await res.json();
  const msgEl = document.getElementById('auth-msg');
  if (!res.ok) {
    msgEl.style.color = '#d93025';
    msgEl.textContent = data.error;
  } else {
    msgEl.style.color = '#008069';
    msgEl.textContent = data.message;
    switchAuthTab('login');
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;

  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json();
  if (!res.ok) {
    document.getElementById('auth-msg').style.color = '#d93025';
    document.getElementById('auth-msg').textContent = data.error;
    return;
  }

  token = data.token;
  currentUser = data.user;
  localStorage.setItem('mailchat_token', token);
  localStorage.setItem('mailchat_user', JSON.stringify(currentUser));
  enterApp();
}

async function handleForgotPassword(e) {
  e.preventDefault();
  const email = document.getElementById('forgot-email').value;
  const msgEl = document.getElementById('auth-msg');
  msgEl.style.color = '#54656f';
  msgEl.textContent = 'Sending reset code...';

  const res = await fetch('/api/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email })
  });
  const data = await res.json();
  if (!res.ok) {
    msgEl.style.color = '#d93025';
    msgEl.textContent = data.error;
  } else {
    msgEl.style.color = '#008069';
    msgEl.textContent = data.message;
    document.getElementById('forgot-form').classList.add('hidden');
    document.getElementById('reset-form').classList.remove('hidden');
  }
}

async function handleResetPassword(e) {
  e.preventDefault();
  const email = document.getElementById('forgot-email').value;
  const code = document.getElementById('reset-code').value;
  const newPassword = document.getElementById('reset-new-password').value;

  const res = await fetch('/api/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code, newPassword })
  });
  const data = await res.json();
  const msgEl = document.getElementById('auth-msg');
  if (!res.ok) {
    msgEl.style.color = '#d93025';
    msgEl.textContent = data.error;
  } else {
    switchAuthTab('login');
    msgEl.style.color = '#008069';
    msgEl.textContent = data.message;
  }
}

function logout() {
  localStorage.removeItem('mailchat_token');
  localStorage.removeItem('mailchat_user');
  location.reload();
}

function updateMyHeaderUI() {
  document.getElementById('current-user-name').textContent = currentUser.name;
  document.getElementById('my-avatar-circle').innerHTML = renderAvatarHtml(currentUser.name, currentUser.avatar_url);
}

async function enterApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('chat-screen').classList.remove('hidden');
  updateMyHeaderUI();

  if (currentUser.role === 'admin') {
    document.getElementById('btn-admin').classList.remove('hidden');
  }
  await loadAllPeople();
  connectSocket();
  loadRooms();
  loadStories();
}

// --- SIDEBAR TABS: CHATS vs PEOPLE (NAMES ONLY) ---
function switchSidebarTab(tab) {
  activeSidebarTab = tab;
  document.getElementById('subtab-chats').classList.toggle('active', tab === 'chats');
  document.getElementById('subtab-users').classList.toggle('active', tab === 'users');
  document.getElementById('search-results').classList.add('hidden');

  if (tab === 'chats') {
    document.getElementById('room-list').classList.remove('hidden');
    document.getElementById('all-users-list').classList.add('hidden');
    loadRooms();
  } else {
    document.getElementById('room-list').classList.add('hidden');
    document.getElementById('all-users-list').classList.remove('hidden');
    loadAllPeople();
  }
}

async function loadAllPeople() {
  const res = await fetch('/api/users', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) return;
  allRegisteredUsers = await res.json();
  allRegisteredUsers.forEach((u) => {
    if (u.isOnline) onlineUserIdsSet.add(u.id);
  });
  document.getElementById('users-count-badge').textContent = allRegisteredUsers.length;
  renderAllUsersList(allRegisteredUsers);
  renderRightPresenceSidePanel();
}

function renderAllUsersList(users) {
  const container = document.getElementById('all-users-list');
  if (!container) return;
  container.innerHTML = '';

  if (users.length === 0) {
    container.innerHTML = `<div style="padding:20px;text-align:center;color:#667781;font-size:13px;">No other users found.</div>`;
    return;
  }

  users.forEach((u) => {
    const isOnline = onlineUserIdsSet.has(u.id);
    const div = document.createElement('div');
    div.className = 'room-item';
    div.innerHTML = `
      <div class="avatar-wrap">
        <div class="avatar-circle">${renderAvatarHtml(u.name, u.avatar_url)}</div>
        <span class="status-dot ${isOnline ? 'online' : 'offline'}"></span>
      </div>
      <div class="room-meta">
        <div class="room-top-row">
          <strong>${escapeHtml(u.name)}</strong>
          <span class="tag">${isOnline ? '🟢 Online' : 'Offline'}</span>
        </div>
        <div class="room-sub-row">${escapeHtml(u.about || 'Hey there! I am using MailChat.')}</div>
      </div>
    `;
    div.onclick = () => {
      switchSidebarTab('chats');
      startPrivateChat(u.id);
    };
    container.appendChild(div);
  });
}

// --- MY PROFILE MODAL (ONLY YOU SEE YOUR OWN EMAIL) ---
function openMyProfileModal() {
  pendingAvatarUrl = currentUser.avatar_url || null;
  document.getElementById('edit-profile-name').value = currentUser.name || '';
  document.getElementById('edit-profile-email').value = currentUser.email || '';
  document.getElementById('edit-profile-about').value = currentUser.about || 'Hey there! I am using MailChat.';
  document.getElementById('edit-avatar-preview').innerHTML = renderAvatarHtml(currentUser.name, pendingAvatarUrl);
  document.getElementById('my-profile-modal').classList.remove('hidden');
}

function closeMyProfileModal() {
  document.getElementById('my-profile-modal').classList.add('hidden');
}

async function uploadMyAvatar(e) {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd
  });
  const data = await res.json();
  if (res.ok) {
    pendingAvatarUrl = data.url;
    document.getElementById('edit-avatar-preview').innerHTML = renderAvatarHtml(currentUser.name, pendingAvatarUrl);
  }
}

async function saveMyProfile() {
  const name = document.getElementById('edit-profile-name').value.trim();
  const about = document.getElementById('edit-profile-about').value.trim();

  const res = await fetch('/api/profile', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ name, about, avatar_url: pendingAvatarUrl })
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'Failed to update profile');
    return;
  }
  currentUser = { ...currentUser, ...data };
  localStorage.setItem('mailchat_user', JSON.stringify(currentUser));
  updateMyHeaderUI();
  closeMyProfileModal();
}

// --- CONTACT PROFILE DRAWER (NO OTHER USER EMAIL SHOWN) ---
function openContactProfileDrawer() {
  if (!activeContactProfile) return;
  const isOnline = onlineUserIdsSet.has(activeContactProfile.id);

  document.getElementById('drawer-avatar').innerHTML = renderAvatarHtml(
    activeContactProfile.name,
    activeContactProfile.avatar_url
  );
  document.getElementById('drawer-name').textContent = activeContactProfile.name;

  const badge = document.getElementById('drawer-status-badge');
  badge.textContent = isOnline ? '● Online Now' : `○ ${formatLastSeen(activeContactProfile.last_seen)}`;
  badge.style.background = isOnline ? '#e7fce3' : '#f0f2f5';
  badge.style.color = isOnline ? '#008069' : '#667781';

  document.getElementById('drawer-about').textContent =
    activeContactProfile.about || 'Hey there! I am using MailChat.';
  document.getElementById('contact-profile-drawer').classList.remove('hidden');
}

function closeContactProfileDrawer() {
  document.getElementById('contact-profile-drawer').classList.add('hidden');
}

// --- SEARCH STRICTLY BY NAME ONLY ---
async function handleSidebarSearch() {
  const q = document.getElementById('user-search-input').value.trim();

  if (activeSidebarTab === 'users') {
    const filtered = allRegisteredUsers.filter((u) =>
      u.name.toLowerCase().includes(q.toLowerCase())
    );
    renderAllUsersList(filtered);
    return;
  }

  const dropdown = document.getElementById('search-results');
  if (!q) {
    dropdown.classList.add('hidden');
    return;
  }

  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const users = await res.json();
  dropdown.innerHTML = '';

  if (users.length === 0) {
    dropdown.innerHTML = '<div class="search-item">No person found with that name</div>';
  } else {
    users.forEach((u) => {
      const isOnline = onlineUserIdsSet.has(u.id);
      const div = document.createElement('div');
      div.className = 'search-item';
      div.innerHTML = `
        <div>
          <strong>${escapeHtml(u.name)}</strong> ${isOnline ? '🟢' : ''}
          <div style="font-size:11px;color:#667781;">${escapeHtml(u.about || 'Available')}</div>
        </div>
        <span class="tag">${isOnline ? 'Online' : 'Chat'}</span>
      `;
      div.onclick = () => startPrivateChat(u.id);
      dropdown.appendChild(div);
    });
  }
  dropdown.classList.remove('hidden');
}

async function startPrivateChat(targetUserId) {
  document.getElementById('search-results').classList.add('hidden');
  document.getElementById('user-search-input').value = '';

  const res = await fetch('/api/rooms/private', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ targetUserId })
  });
  const room = await res.json();
  await loadRooms();
  openRoom(room);
}

// --- ROOMS & MESSAGES ---
async function loadRooms() {
  const res = await fetch('/api/rooms', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 401 || res.status === 403) return logout();

  const rooms = await res.json();
  const list = document.getElementById('room-list');
  if (!list) return;
  list.innerHTML = '';

  rooms.forEach((r) => {
    const div = document.createElement('div');
    div.className = `room-item ${r.id === activeRoomId ? 'active' : ''}`;
    const isOnline = !r.is_group && r.otherUserId && onlineUserIdsSet.has(r.otherUserId);

    let preview = r.otherAbout || '';
    if (r.lastMsgType === 'voice') preview = '🎤 Voice message';
    else if (r.lastMsgType === 'photo') preview = '📷 Photo';
    else if (r.lastMsgType === 'video') preview = '🎥 Video';
    else if (r.lastMsgType === 'gift') preview = '🎁 Gift';
    else if (r.lastMsg) preview = r.lastMsg;

    div.innerHTML = `
      <div class="avatar-wrap">
        <div class="avatar-circle">${renderAvatarHtml(r.displayName, r.otherAvatar)}</div>
        ${!r.is_group ? `<span class="status-dot ${isOnline ? 'online' : 'offline'}"></span>` : ''}
      </div>
      <div class="room-meta">
        <div class="room-top-row">
          <strong>${escapeHtml(r.displayName)}</strong>
          <span class="tag">${r.is_group ? 'Group' : isOnline ? 'Online' : 'Private'}</span>
        </div>
        <div class="room-sub-row">${escapeHtml(preview)}</div>
      </div>
    `;
    div.onclick = () => openRoom(r);
    list.appendChild(div);
  });
}

async function openRoom(room) {
  activeRoomId = room.id;
  if (socket) socket.emit('join_room', room.id);
  document.getElementById('typing-indicator').classList.add('hidden');

  document.getElementById('active-room-title').textContent = room.displayName;
  document.getElementById('active-room-avatar').innerHTML = renderAvatarHtml(room.displayName, room.otherAvatar);

  const dot = document.getElementById('active-room-dot');
  const sub = document.getElementById('active-room-subtitle');

  if (room.is_group) {
    activeContactProfile = null;
    dot.classList.add('hidden');
    sub.textContent = 'Group Conversation';
    sub.style.color = '#667781';
    document.getElementById('btn-view-profile').classList.add('hidden');
    closeContactProfileDrawer();
  } else {
    const isOnline = onlineUserIdsSet.has(room.otherUserId);
    activeContactProfile = {
      id: room.otherUserId,
      name: room.displayName,
      about: room.otherAbout,
      avatar_url: room.otherAvatar,
      last_seen: room.otherLastSeen,
      isOnline
    };
    dot.classList.remove('hidden', 'online', 'offline');
    dot.classList.add(isOnline ? 'online' : 'offline');

    sub.textContent = isOnline
      ? '● Online now'
      : formatLastSeen(room.otherLastSeen);
    sub.style.color = isOnline ? '#00a884' : '#667781';
    document.getElementById('btn-view-profile').classList.remove('hidden');
  }

  document.getElementById('message-form').classList.remove('hidden');
  loadRooms();

  const res = await fetch(`/api/rooms/${room.id}/messages`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const messages = await res.json();
  const container = document.getElementById('messages-container');
  container.innerHTML = '';
  messages.forEach(renderMessage);
}

function handleTypingInput() {
  if (!socket || !activeRoomId) return;
  socket.emit('typing_status', { roomId: activeRoomId, isTyping: true });
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    socket.emit('typing_status', { roomId: activeRoomId, isTyping: false });
  }, 2000);
}

function renderMessage(msg) {
  const container = document.getElementById('messages-container');
  const isMine = msg.sender_id === currentUser.id;
  const div = document.createElement('div');
  div.className = `msg-bubble ${isMine ? 'msg-mine' : 'msg-other'}`;

  const time = new Date(msg.timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit'
  });

  let tagHtml = '';
  if (msg.tagged_user_name) {
    tagHtml = `<div class="msg-tag-pill">@${escapeHtml(msg.tagged_user_name)}</div>`;
  }

  let bodyHtml = '';
  if (msg.msg_type === 'voice' && msg.media_url) {
    bodyHtml = `
      <div class="voice-note-box">
        <span>🎤</span>
        <audio src="${msg.media_url}" controls></audio>
      </div>
    `;
  } else if (msg.msg_type === 'photo' && msg.media_url) {
    bodyHtml = `<img src="${msg.media_url}" class="msg-media" alt="Photo" />`;
    if (msg.content) bodyHtml += `<div>${escapeHtml(msg.content)}</div>`;
  } else if (msg.msg_type === 'video' && msg.media_url) {
    bodyHtml = `<video src="${msg.media_url}" class="msg-media" controls></video>`;
    if (msg.content) bodyHtml += `<div>${escapeHtml(msg.content)}</div>`;
  } else if (msg.msg_type === 'file' && msg.media_url) {
    bodyHtml = `<a href="${msg.media_url}" target="_blank" download>📄 ${escapeHtml(msg.content || 'Download Media File')}</a>`;
  } else if (msg.msg_type === 'gift' && msg.gift_data) {
    const [emoji, label] = msg.gift_data.split('|');
    bodyHtml = `
      <div class="gift-card">
        <span class="gift-emoji">${emoji}</span>
        <span class="gift-label">${escapeHtml(label)}</span>
      </div>
      ${msg.content ? `<div>${escapeHtml(msg.content)}</div>` : ''}
    `;
  } else {
    bodyHtml = `<div>${escapeHtml(msg.content)}</div>`;
  }

  div.innerHTML = `
    ${!isMine ? `<div class="msg-sender">${escapeHtml(msg.sender_name)}</div>` : ''}
    ${tagHtml}
    ${bodyHtml}
    <div class="msg-time">${time}</div>
  `;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// --- VOICE MESSAGE RECORDING ---
async function startVoiceRecording() {
  if (!activeRoomId) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('Microphone recording is not supported in this browser.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    mediaRecorder = new MediaRecorder(stream);

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };

    mediaRecorder.start();
    voiceSeconds = 0;
    document.getElementById('voice-timer').textContent = 'Recording 00:00...';
    document.getElementById('message-form').classList.add('hidden');
    document.getElementById('voice-recording-bar').classList.remove('hidden');

    voiceTimerInterval = setInterval(() => {
      voiceSeconds++;
      const mins = String(Math.floor(voiceSeconds / 60)).padStart(2, '0');
      const secs = String(voiceSeconds % 60).padStart(2, '0');
      document.getElementById('voice-timer').textContent = `Recording ${mins}:${secs}...`;
    }, 1000);
  } catch (err) {
    alert('Microphone access denied. Please allow microphone permission in your browser.');
  }
}

function cancelVoiceRecording() {
  clearInterval(voiceTimerInterval);
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.onstop = null;
    mediaRecorder.stop();
    mediaRecorder.stream.getTracks().forEach((t) => t.stop());
  }
  document.getElementById('voice-recording-bar').classList.add('hidden');
  document.getElementById('message-form').classList.remove('hidden');
}

function stopAndSendVoice() {
  clearInterval(voiceTimerInterval);
  if (!mediaRecorder || mediaRecorder.state === 'inactive') return;

  mediaRecorder.onstop = async () => {
    mediaRecorder.stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(audioChunks, { type: 'audio/webm' });
    const fd = new FormData();
    fd.append('file', blob, `voice_${Date.now()}.webm`);
    fd.append('isVoice', 'true');

    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: fd
    });
    const data = await res.json();
    if (res.ok && socket && activeRoomId) {
      socket.emit('send_message', {
        roomId: activeRoomId,
        content: '🎤 Voice message',
        msgType: 'voice',
        mediaUrl: data.url,
        taggedUserId: activeTagUser ? activeTagUser.id : null,
        taggedUserName: activeTagUser ? activeTagUser.name : null
      });
      clearTag();
    }
  };

  mediaRecorder.stop();
  document.getElementById('voice-recording-bar').classList.add('hidden');
  document.getElementById('message-form').classList.remove('hidden');
}

// --- SEND TEXT, PHOTOS, VIDEOS, GIFTS & TAGGED PERSON ---
function sendMessage(e) {
  e.preventDefault();
  const input = document.getElementById('message-input');
  if (!input.value.trim() || !activeRoomId || !socket) return;

  clearTimeout(typingTimeout);
  socket.emit('typing_status', { roomId: activeRoomId, isTyping: false });

  socket.emit('send_message', {
    roomId: activeRoomId,
    content: input.value,
    msgType: 'text',
    taggedUserId: activeTagUser ? activeTagUser.id : null,
    taggedUserName: activeTagUser ? activeTagUser.name : null
  });
  input.value = '';
  clearTag();
}

async function handleMediaUpload(e) {
  const file = e.target.files[0];
  if (!file || !activeRoomId) return;

  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: formData
  });
  const data = await res.json();
  e.target.value = '';

  if (!res.ok) {
    alert(data.error || 'Upload failed.');
    return;
  }

  const caption = document.getElementById('message-input').value.trim();
  socket.emit('send_message', {
    roomId: activeRoomId,
    content: caption || (data.mediaType === 'file' ? data.originalName : ''),
    msgType: data.mediaType,
    mediaUrl: data.url,
    taggedUserId: activeTagUser ? activeTagUser.id : null,
    taggedUserName: activeTagUser ? activeTagUser.name : null
  });
  document.getElementById('message-input').value = '';
  clearTag();
}

function toggleGiftPicker() {
  document.getElementById('tag-picker-popup').classList.add('hidden');
  document.getElementById('gift-picker-popup').classList.toggle('hidden');
}

function sendGift(emoji, label) {
  if (!activeRoomId || !socket) return;
  const note = document.getElementById('message-input').value.trim();

  socket.emit('send_message', {
    roomId: activeRoomId,
    content: note,
    msgType: 'gift',
    giftData: `${emoji}|${label}`,
    taggedUserId: activeTagUser ? activeTagUser.id : null,
    taggedUserName: activeTagUser ? activeTagUser.name : null
  });

  document.getElementById('gift-picker-popup').classList.add('hidden');
  document.getElementById('message-input').value = '';
  clearTag();
}

function toggleTagPicker() {
  document.getElementById('gift-picker-popup').classList.add('hidden');
  const popup = document.getElementById('tag-picker-popup');
  popup.classList.toggle('hidden');
  if (!popup.classList.contains('hidden')) {
    document.getElementById('tag-search-input').value = '';
    searchUsersToTag();
    document.getElementById('tag-search-input').focus();
  }
}

async function searchUsersToTag() {
  const q = document.getElementById('tag-search-input').value.trim();
  const box = document.getElementById('tag-search-results');

  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const users = await res.json();
  box.innerHTML = '';

  users.forEach((u) => {
    const div = document.createElement('div');
    div.className = 'search-item';
    div.innerHTML = `<span>@${escapeHtml(u.name)}</span><span class="tag">Tag</span>`;
    div.onclick = () => {
      activeTagUser = { id: u.id, name: u.name };
      document.getElementById('tagged-person-label').textContent = `@${u.name}`;
      document.getElementById('active-tag-banner').classList.remove('hidden');
      document.getElementById('tag-picker-popup').classList.add('hidden');
    };
    box.appendChild(div);
  });
}

function clearTag() {
  activeTagUser = null;
  document.getElementById('active-tag-banner').classList.add('hidden');
}

// --- 24-HOUR STORIES ---
async function loadStories() {
  const res = await fetch('/api/stories', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) return;
  activeStories = await res.json();

  const list = document.getElementById('stories-list');
  list.innerHTML = '';

  activeStories.forEach((s) => {
    const div = document.createElement('div');
    div.className = 'story-circle';
    const initial = (s.user_name || '?')[0].toUpperCase();
    div.innerHTML = `
      <div class="ring">${escapeHtml(initial)}</div>
      <span>${escapeHtml(s.user_name)}</span>
    `;
    div.onclick = () => openViewStoryModal(s);
    list.appendChild(div);
  });
}

function openCreateStoryModal() {
  storyAllowedUsers.clear();
  document.getElementById('story-file-input').value = '';
  document.getElementById('story-caption-input').value = '';
  document.getElementById('story-privacy-select').value = 'all';
  document.getElementById('story-selected-users-box').classList.add('hidden');
  document.getElementById('story-allowed-display').textContent = 'None';
  document.getElementById('create-story-modal').classList.remove('hidden');
}

function closeCreateStoryModal() {
  document.getElementById('create-story-modal').classList.add('hidden');
}

function toggleCustomStoryPermissions() {
  const val = document.getElementById('story-privacy-select').value;
  const box = document.getElementById('story-selected-users-box');
  if (val === 'selected') {
    box.classList.remove('hidden');
    searchStoryPermissionUsers();
  } else {
    box.classList.add('hidden');
  }
}

async function searchStoryPermissionUsers() {
  const q = document.getElementById('story-perm-search').value.trim();
  const box = document.getElementById('story-perm-results');

  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const users = await res.json();
  box.innerHTML = '';
  users.forEach((u) => {
    const div = document.createElement('div');
    div.className = 'search-item';
    div.textContent = `+ Allow ${u.name}`;
    div.onclick = () => {
      storyAllowedUsers.set(u.id, u.name);
      document.getElementById('story-allowed-display').textContent =
        Array.from(storyAllowedUsers.values()).join(', ');
    };
    box.appendChild(div);
  });
}

async function publishStory() {
  const fileInput = document.getElementById('story-file-input');
  const caption = document.getElementById('story-caption-input').value.trim();
  const bgColor = document.getElementById('story-bg-color').value;
  const privacy = document.getElementById('story-privacy-select').value;
  const allowedUserIds = Array.from(storyAllowedUsers.keys());

  let mediaUrl = null;
  let mediaType = 'text';

  if (fileInput.files.length > 0) {
    const fd = new FormData();
    fd.append('file', fileInput.files[0]);
    const upRes = await fetch('/api/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: fd
    });
    const upData = await upRes.json();
    if (!upRes.ok) {
      alert(upData.error || 'Story upload failed.');
      return;
    }
    mediaUrl = upData.url;
    mediaType = upData.mediaType;
  }

  const res = await fetch('/api/stories', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ mediaType, mediaUrl, caption, bgColor, privacy, allowedUserIds })
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error);
    return;
  }
  closeCreateStoryModal();
  loadStories();
}

function openViewStoryModal(story) {
  viewingStoryId = story.id;
  const card = document.getElementById('story-viewer-card');
  card.style.background = story.bg_color || '#008069';

  document.getElementById('story-viewer-author').textContent = story.user_name;
  const timeStr = new Date(story.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  document.getElementById('story-viewer-meta').textContent = `${timeStr} • Privacy: ${story.privacy.toUpperCase()}`;

  const body = document.getElementById('story-viewer-body');
  if (story.media_type === 'photo' && story.media_url) {
    body.innerHTML = `<img src="${story.media_url}" alt="Story" />`;
  } else if (story.media_type === 'video' && story.media_url) {
    body.innerHTML = `<video src="${story.media_url}" controls autoplay></video>`;
  } else {
    body.innerHTML = '';
  }

  document.getElementById('story-viewer-caption').textContent = story.caption || '';

  const delBtn = document.getElementById('btn-delete-story');
  if (story.user_id === currentUser.id) delBtn.classList.remove('hidden');
  else delBtn.classList.add('hidden');

  document.getElementById('view-story-modal').classList.remove('hidden');
}

function closeViewStoryModal(e) {
  if (e.target.id === 'view-story-modal') forceCloseStoryModal();
}

function forceCloseStoryModal() {
  viewingStoryId = null;
  document.getElementById('story-viewer-body').innerHTML = '';
  document.getElementById('view-story-modal').classList.add('hidden');
}

async function deleteCurrentStory() {
  if (!viewingStoryId) return;
  await fetch(`/api/stories/${viewingStoryId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` }
  });
  forceCloseStoryModal();
  loadStories();
}

// --- GROUP MODAL (SEARCH BY NAME ONLY) ---
function openGroupModal() {
  selectedGroupMembers.clear();
  document.getElementById('group-name-input').value = '';
  document.getElementById('group-user-search').value = '';
  document.getElementById('selected-members-display').textContent = 'None';
  document.getElementById('group-modal').classList.remove('hidden');
  searchGroupUsers();
}

function closeGroupModal() {
  document.getElementById('group-modal').classList.add('hidden');
}

async function searchGroupUsers() {
  const q = document.getElementById('group-user-search').value.trim();
  const box = document.getElementById('group-search-results');

  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const users = await res.json();
  box.innerHTML = '';
  users.forEach((u) => {
    const div = document.createElement('div');
    div.className = 'search-item';
    div.textContent = `+ Add ${u.name}`;
    div.onclick = () => {
      selectedGroupMembers.set(u.id, u.name);
      document.getElementById('selected-members-display').textContent =
        Array.from(selectedGroupMembers.values()).join(', ');
    };
    box.appendChild(div);
  });
}

async function createGroup() {
  const groupName = document.getElementById('group-name-input').value.trim();
  const memberIds = Array.from(selectedGroupMembers.keys());
  if (!groupName || memberIds.length === 0) {
    alert('Enter a group name and select at least one member.');
    return;
  }

  const res = await fetch('/api/rooms/group', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ groupName, memberIds })
  });
  const room = await res.json();
  closeGroupModal();
  await loadRooms();
  openRoom(room);
}

// --- ADMIN PANEL (NAMES ONLY) ---
async function openAdminModal() {
  document.getElementById('admin-app-name').value = currentTheme.app_name || 'MailChat';
  document.getElementById('admin-primary-color').value = currentTheme.primary_color || '#008069';
  document.getElementById('admin-bg-color').value = currentTheme.bg_color || '#efeae2';
  document.getElementById('admin-sidebar-color').value = currentTheme.sidebar_color || '#ffffff';
  document.getElementById('admin-stories-enabled').checked = currentTheme.stories_enabled !== 0;

  const res = await fetch('/api/admin/users', {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  const users = data.users || [];
  const list = document.getElementById('admin-users-list');
  list.innerHTML = users
    .map(
      (u) => `
      <div class="search-item">
        <span>${u.isOnline ? '🟢' : '⚪'} ${escapeHtml(u.name)}</span>
        <label style="display:flex;align-items:center;gap:4px;margin:0;">
          <input type="checkbox" ${u.can_post_story ? 'checked' : ''} onchange="toggleUserStoryPerm(${u.id}, this.checked)" />
          Story
        </label>
      </div>`
    )
    .join('');

  document.getElementById('admin-modal').classList.remove('hidden');
}

async function toggleUserStoryPerm(userId, allowed) {
  await fetch(`/api/admin/users/${userId}/story-permission`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ can_post_story: allowed })
  });
}

function closeAdminModal() {
  document.getElementById('admin-modal').classList.add('hidden');
}

async function saveAdminSettings() {
  const payload = {
    app_name: document.getElementById('admin-app-name').value,
    primary_color: document.getElementById('admin-primary-color').value,
    bg_color: document.getElementById('admin-bg-color').value,
    sidebar_color: document.getElementById('admin-sidebar-color').value,
    stories_enabled: document.getElementById('admin-stories-enabled').checked
  };

  await fetch('/api/admin/settings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(payload)
  });
  closeAdminModal();
}

// Initialize
loadTheme();
if (token && currentUser) {
  enterApp();
}
