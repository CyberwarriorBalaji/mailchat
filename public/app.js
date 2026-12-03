// ============================================================================
// CLOAKBOX (MAILCHAT) — VERCEL REST POLLING FRONTEND (public/app.js)
// ============================================================================

// Unregister any legacy service workers that might cache old versions
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(regs => {
    for (const reg of regs) reg.unregister();
  });
}

let token = localStorage.getItem('mailchat_token');
let currentUser = JSON.parse(localStorage.getItem('mailchat_user') || 'null');

let activeRoomId = null;
let activeContact = null;
let allUsersCache = [];
let myRoomsCache = [];
let storiesCache = [];
let currentViewingStory = null;

let selectedGroupMembers = [];
let selectedStoryViewers = [];
let taggedUser = null;

let pollTimer = null;
let presenceTimer = null;
let lastMessageHash = '';
let deferredInstallPrompt = null;

// Voice recording state
let mediaRecorder = null;
let audioChunks = [];
let voiceInterval = null;
let voiceSeconds = 0;

// --- PWA INSTALL PROMPT ---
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
    document.getElementById('install-guide-modal').classList.remove('hidden');
  }
}

function closeInstallGuideModal() {
  document.getElementById('install-guide-modal').classList.add('hidden');
}

// --- AUTHENTICATION TABS & HANDLERS ---
function setAuthMsg(msg, isError = false) {
  const el = document.getElementById('auth-msg');
  if (!el) return;
  el.textContent = msg;
  el.style.color = isError ? '#dc2626' : '#008069';
}

function switchAuthTab(tab) {
  setAuthMsg('');
  ['login-form', 'register-form', 'forgot-form', 'reset-form'].forEach(id => {
    document.getElementById(id).classList.add('hidden');
  });
  ['tab-login', 'tab-register', 'tab-forgot'].forEach(id => {
    document.getElementById(id).classList.remove('active');
  });

  if (tab === 'login') {
    document.getElementById('login-form').classList.remove('hidden');
    document.getElementById('tab-login').classList.add('active');
  } else if (tab === 'register') {
    document.getElementById('register-form').classList.remove('hidden');
    document.getElementById('tab-register').classList.add('active');
  } else if (tab === 'forgot') {
    document.getElementById('forgot-form').classList.remove('hidden');
    document.getElementById('tab-forgot').classList.add('active');
  }
}

async function handleLogin(e) {
  e.preventDefault();
  setAuthMsg('Logging in...');
  try {
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok) return setAuthMsg(data.error || 'Login failed.', true);
    saveSession(data.token, data.user);
  } catch (err) {
    setAuthMsg('Network error connecting to server.', true);
  }
}

async function handleRegister(e) {
  e.preventDefault();
  setAuthMsg('Creating account...');
  try {
    const name = document.getElementById('reg-name').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const password = document.getElementById('reg-password').value;

    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, username: name, email, password })
    });
    const data = await res.json();
    if (!res.ok) return setAuthMsg(data.error || 'Registration failed.', true);
    saveSession(data.token, data.user);
  } catch (err) {
    setAuthMsg('Network error connecting to server.', true);
  }
}

async function handleForgotPassword(e) {
  e.preventDefault();
  setAuthMsg('Sending reset code...');
  try {
    const email = document.getElementById('forgot-email').value.trim();
    const res = await fetch('/api/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    const data = await res.json();
    if (!res.ok) return setAuthMsg(data.error || 'Failed to send reset code.', true);

    document.getElementById('forgot-form').classList.add('hidden');
    document.getElementById('reset-form').classList.remove('hidden');
    setAuthMsg(data.message || 'Reset code sent! Check your Inbox and Spam/Junk folder.');
  } catch (err) {
    setAuthMsg('Network error sending OTP.', true);
  }
}

async function handleResetPassword(e) {
  e.preventDefault();
  setAuthMsg('Updating password...');
  try {
    const email = document.getElementById('forgot-email').value.trim();
    const code = document.getElementById('reset-code').value.trim();
    const newPassword = document.getElementById('reset-new-password').value;

    const res = await fetch('/api/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code, newPassword })
    });
    const data = await res.json();
    if (!res.ok) return setAuthMsg(data.error || 'Failed to reset password.', true);

    switchAuthTab('login');
    setAuthMsg(data.message || 'Password updated! Please log in.');
  } catch (err) {
    setAuthMsg('Network error resetting password.', true);
  }
}

function saveSession(newToken, user) {
  token = newToken;
  currentUser = user;
  localStorage.setItem('mailchat_token', token);
  localStorage.setItem('mailchat_user', JSON.stringify(user));
  initApp();
}

function logout() {
  if (pollTimer) clearInterval(pollTimer);
  if (presenceTimer) clearInterval(presenceTimer);
  localStorage.removeItem('mailchat_token');
  localStorage.removeItem('mailchat_user');
  location.reload();
}

// --- INITIALIZE WORKSPACE ---
async function initApp() {
  if (!token || !currentUser) return;

  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('chat-screen').classList.remove('hidden');

  const displayName = currentUser.username || currentUser.name || 'User';
  document.getElementById('current-user-name').textContent = displayName;
  renderAvatar(document.getElementById('my-avatar-circle'), displayName, currentUser.avatar_url);

  if (currentUser.role === 'admin') {
    document.getElementById('btn-admin').classList.remove('hidden');
  }

  await Promise.all([loadRooms(), loadPeopleDirectory(), loadStories()]);

  // Poll presence & rooms every 8 seconds on Vercel
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(() => {
    loadRooms();
    loadPeopleDirectory();
  }, 8000);
}

function authHeaders(json = true) {
  const h = { Authorization: 'Bearer ' + token };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

function renderAvatar(el, name, avatarUrl) {
  if (!el) return;
  if (avatarUrl) {
    el.style.backgroundImage = `url('${avatarUrl}')`;
    el.style.backgroundSize = 'cover';
    el.style.backgroundPosition = 'center';
    el.textContent = '';
  } else {
    el.style.backgroundImage = 'none';
    el.textContent = (name || 'U').charAt(0).toUpperCase();
  }
}

// --- SIDEBAR TABS, ROOMS & PEOPLE ---
function switchSidebarTab(tab) {
  document.getElementById('subtab-chats').classList.toggle('active', tab === 'chats');
  document.getElementById('subtab-users').classList.toggle('active', tab === 'users');
  document.getElementById('room-list').classList.toggle('hidden', tab !== 'chats');
  document.getElementById('all-users-list').classList.toggle('hidden', tab !== 'users');
}

async function loadRooms() {
  try {
    const res = await fetch('/api/rooms', { headers: authHeaders(false) });
    if (res.status === 401 || res.status === 403) return logout();
    if (!res.ok) return;
    myRoomsCache = await res.json();

    const list = document.getElementById('room-list');
    list.innerHTML = '';
    if (myRoomsCache.length === 0) {
      list.innerHTML = '<div style="padding:18px;color:#667781;font-size:13px;text-align:center;">No chats yet. Click <strong>People</strong> or search a name above to start chatting!</div>';
      return;
    }

    myRoomsCache.forEach(room => {
      const title = room.display_name || room.name || 'Chat';
      const item = document.createElement('div');
      item.className = 'room-item' + (room.id === activeRoomId ? ' active' : '');
      item.innerHTML = `
        <div class="avatar-circle">${escapeHtml(title.charAt(0).toUpperCase())}</div>
        <div class="room-info">
          <strong>${room.is_group ? '👥 ' : ''}${escapeHtml(title)}</strong>
          <small>${room.is_group ? 'Group Chat' : '🔒 Private Chat'}</small>
        </div>
      `;
      item.onclick = () => openRoom(room);
      list.appendChild(item);
    });
  } catch (err) {
    console.error('loadRooms error:', err);
  }
}

async function loadPeopleDirectory() {
  try {
    const res = await fetch('/api/users/search?q=_', { headers: authHeaders(false) });
    if (!res.ok) return;
    allUsersCache = await res.json();

    document.getElementById('users-count-badge').textContent = allUsersCache.length;
    document.getElementById('header-online-count').textContent = allUsersCache.length;
    document.getElementById('online-panel-count').textContent = allUsersCache.length;
    document.getElementById('offline-panel-count').textContent = 0;

    // Render People Tab
    const peopleList = document.getElementById('all-users-list');
    peopleList.innerHTML = '';
    allUsersCache.forEach(u => {
      const uname = u.username || u.name || 'User';
      const row = document.createElement('div');
      row.className = 'room-item';
      row.innerHTML = `
        <div class="avatar-circle">${escapeHtml(uname.charAt(0).toUpperCase())}</div>
        <div class="room-info">
          <strong>${escapeHtml(uname)}</strong>
          <small>${escapeHtml(u.bio || 'Hey there! I am using CloakBox.')}</small>
        </div>
      `;
      row.onclick = () => startDirectChat(u);
      peopleList.appendChild(row);
    });

    // Render Right Presence Panel
    const onlineList = document.getElementById('online-now-list');
    onlineList.innerHTML = '';
    allUsersCache.forEach(u => {
      const uname = u.username || u.name || 'User';
      const div = document.createElement('div');
      div.className = 'presence-item';
      div.innerHTML = `
        <div class="avatar-wrap">
          <div class="avatar-circle" style="width:34px;height:34px;font-size:13px;">${escapeHtml(uname.charAt(0).toUpperCase())}</div>
          <span class="status-dot online"></span>
        </div>
        <div>
          <strong style="font-size:13px;">${escapeHtml(uname)}</strong>
          <div style="font-size:11px;color:#008069;">Tap to chat</div>
        </div>
      `;
      div.onclick = () => startDirectChat(u);
      onlineList.appendChild(div);
    });
  } catch (err) {
    console.error('loadPeopleDirectory error:', err);
  }
}

async function handleSidebarSearch() {
  const q = document.getElementById('user-search-input').value.trim();
  const dropdown = document.getElementById('search-results');
  if (!q) {
    dropdown.classList.add('hidden');
    return;
  }

  const res = await fetch('/api/users/search?q=' + encodeURIComponent(q), {
    headers: authHeaders(false)
  });
  if (!res.ok) return;
  const users = await res.json();

  dropdown.innerHTML = '';
  if (users.length === 0) {
    dropdown.innerHTML = '<div style="padding:10px;font-size:12px;color:#667781;">No matching user found</div>';
  } else {
    users.forEach(u => {
      const uname = u.username || u.name || 'User';
      const item = document.createElement('div');
      item.className = 'search-item';
      item.style.padding = '10px 12px';
      item.style.cursor = 'pointer';
      item.innerHTML = `<strong>${escapeHtml(uname)}</strong> <span style="font-size:11px;color:#008069;">• Chat</span>`;
      item.onclick = () => {
        dropdown.classList.add('hidden');
        document.getElementById('user-search-input').value = '';
        startDirectChat(u);
      };
      dropdown.appendChild(item);
    });
  }
  dropdown.classList.remove('hidden');
}

async function startDirectChat(targetUser) {
  const res = await fetch('/api/rooms/direct', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({ targetUserId: targetUser.id })
  });
  const data = await res.json();
  if (data.roomId) {
    activeContact = targetUser;
    await loadRooms();
    const roomObj = myRoomsCache.find(r => r.id === data.roomId) || {
      id: data.roomId,
      display_name: targetUser.username || targetUser.name,
      is_group: false
    };
    openRoom(roomObj);
  }
}

// --- OPEN ROOM & POLL MESSAGES ---
async function openRoom(room) {
  activeRoomId = room.id;
  lastMessageHash = '';
  const title = room.display_name || room.name || 'Chat';

  document.getElementById('active-room-title').textContent = title;
  document.getElementById('active-room-subtitle').textContent = room.is_group
    ? 'Group Conversation • Emails Hidden'
    : '● Online • Email ID 100% Hidden';
  renderAvatar(document.getElementById('active-room-avatar'), title, room.avatar_url);
  document.getElementById('active-room-dot').classList.toggle('hidden', Boolean(room.is_group));
  document.getElementById('btn-view-profile').classList.toggle('hidden', Boolean(room.is_group));
  document.getElementById('message-form').classList.remove('hidden');

  if (!room.is_group) {
    activeContact = allUsersCache.find(u => (u.username || u.name) === title) || {
      username: title,
      bio: 'Hey there! I am using CloakBox.'
    };
  } else {
    activeContact = null;
  }

  await fetchRoomMessages(room.id, true);

  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (activeRoomId === room.id) fetchRoomMessages(room.id, false);
  }, 2500);
}

async function fetchRoomMessages(roomId, forceRender = false) {
  try {
    const res = await fetch(`/api/rooms/${roomId}/messages`, {
      headers: authHeaders(false)
    });
    if (!res.ok) return;
    const messages = await res.json();

    const hash = messages.length + ':' + (messages.length ? messages[messages.length - 1].id : '');
    if (!forceRender && hash === lastMessageHash) return;
    lastMessageHash = hash;

    const container = document.getElementById('messages-container');
    container.innerHTML = '';

    if (messages.length === 0) {
      container.innerHTML = '<div class="empty-state">🔒 Say hello! Your email address is completely hidden.</div>';
      return;
    }

    messages.forEach(msg => {
      const isMine = msg.sender_id === currentUser.id;
      const senderName = msg.users ? (msg.users.username || msg.users.name) : 'User';
      const bubble = document.createElement('div');
      bubble.className = 'message-bubble ' + (isMine ? 'sent' : 'received');

      let mediaHtml = '';
      if (msg.media_url) {
        const mtype = msg.media_type || '';
        if (mtype.startsWith('image/')) {
          mediaHtml = `<img src="${msg.media_url}" style="max-width:240px;border-radius:8px;margin-top:6px;display:block;" />`;
        } else if (mtype.startsWith('video/')) {
          mediaHtml = `<video src="${msg.media_url}" controls style="max-width:240px;border-radius:8px;margin-top:6px;display:block;"></video>`;
        } else if (mtype.startsWith('audio/')) {
          mediaHtml = `<audio src="${msg.media_url}" controls style="margin-top:6px;max-width:240px;"></audio>`;
        } else {
          mediaHtml = `<div style="margin-top:6px;"><a href="${msg.media_url}" target="_blank">📎 Download Attachment</a></div>`;
        }
      }

      const timeStr = msg.created_at
        ? new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';

      bubble.innerHTML = `
        <div class="msg-meta" style="font-size:11px;font-weight:700;opacity:0.75;margin-bottom:2px;">${escapeHtml(senderName)}</div>
        <div>${escapeHtml(msg.content || '')}</div>
        ${mediaHtml}
        <div style="font-size:10px;opacity:0.65;text-align:right;margin-top:4px;">${timeStr}</div>
      `;
      container.appendChild(bubble);
    });

    container.scrollTop = container.scrollHeight;
  } catch (err) {
    console.error('fetchRoomMessages error:', err);
  }
}

// --- SEND TEXT, MEDIA, GIFTS & VOICE ---
async function sendMessage(e) {
  e.preventDefault();
  const input = document.getElementById('message-input');
  let content = input.value.trim();
  if (!content || !activeRoomId) return;

  if (taggedUser) {
    content = `@${taggedUser.username || taggedUser.name} ${content}`;
    clearTag();
  }

  input.value = '';
  await postMessageToRoom({ content });
}

async function postMessageToRoom(payload) {
  if (!activeRoomId) return;
  const res = await fetch(`/api/rooms/${activeRoomId}/messages`, {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    await fetchRoomMessages(activeRoomId, true);
  }
}

async function handleMediaUpload(e) {
  const file = e.target.files[0];
  if (!file || !activeRoomId) return;

  const fd = new FormData();
  fd.append('file', file);

  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: fd
  });
  const data = await res.json();
  if (data.url) {
    await postMessageToRoom({
      content: '',
      media_url: data.url,
      media_type: data.mimetype
    });
  }
  e.target.value = '';
}

function handleTypingInput() {
  // Placeholder for local input feedback
}

// --- VIRTUAL GIFTS & TAGGING ---
function toggleGiftPicker() {
  document.getElementById('gift-picker-popup').classList.toggle('hidden');
  document.getElementById('tag-picker-popup').classList.add('hidden');
}

async function sendGift(emoji, label) {
  toggleGiftPicker();
  await postMessageToRoom({ content: `${emoji} Sent a ${label}!` });
}

function toggleTagPicker() {
  const popup = document.getElementById('tag-picker-popup');
  popup.classList.toggle('hidden');
  document.getElementById('gift-picker-popup').classList.add('hidden');
  if (!popup.classList.contains('hidden')) searchUsersToTag();
}

function searchUsersToTag() {
  const q = document.getElementById('tag-search-input').value.trim().toLowerCase();
  const list = document.getElementById('tag-search-results');
  list.innerHTML = '';

  allUsersCache
    .filter(u => (u.username || u.name || '').toLowerCase().includes(q))
    .forEach(u => {
      const uname = u.username || u.name;
      const div = document.createElement('div');
      div.style.padding = '8px';
      div.style.cursor = 'pointer';
      div.textContent = '@' + uname;
      div.onclick = () => {
        taggedUser = u;
        document.getElementById('tagged-person-label').textContent = '@' + uname;
        document.getElementById('active-tag-banner').classList.remove('hidden');
        document.getElementById('tag-picker-popup').classList.add('hidden');
      };
      list.appendChild(div);
    });
}

function clearTag() {
  taggedUser = null;
  document.getElementById('active-tag-banner').classList.add('hidden');
}

// --- VOICE RECORDING ---
async function startVoiceRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return alert('Microphone recording is not supported in this browser.');
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream);
    audioChunks = [];

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };

    mediaRecorder.start();
    voiceSeconds = 0;
    document.getElementById('voice-recording-bar').classList.remove('hidden');
    document.getElementById('message-form').classList.add('hidden');

    voiceInterval = setInterval(() => {
      voiceSeconds++;
      const mins = String(Math.floor(voiceSeconds / 60)).padStart(2, '0');
      const secs = String(voiceSeconds % 60).padStart(2, '0');
      document.getElementById('voice-timer').textContent = `Recording ${mins}:${secs}...`;
    }, 1000);
  } catch (err) {
    alert('Microphone permission denied.');
  }
}

function cancelVoiceRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    mediaRecorder.stream.getTracks().forEach(t => t.stop());
  }
  clearInterval(voiceInterval);
  document.getElementById('voice-recording-bar').classList.add('hidden');
  document.getElementById('message-form').classList.remove('hidden');
}

function stopAndSendVoice() {
  if (!mediaRecorder) return;
  clearInterval(voiceInterval);
  document.getElementById('voice-recording-bar').classList.add('hidden');
  document.getElementById('message-form').classList.remove('hidden');

  mediaRecorder.onstop = async () => {
    const blob = new Blob(audioChunks, { type: 'audio/webm' });
    const fd = new FormData();
    fd.append('file', blob, `voice-${Date.now()}.webm`);

    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: fd
    });
    const data = await res.json();
    if (data.url) {
      await postMessageToRoom({
        content: '🎤 Voice Message',
        media_url: data.url,
        media_type: 'audio/webm'
      });
    }
    mediaRecorder.stream.getTracks().forEach(t => t.stop());
  };

  mediaRecorder.stop();
}

// --- 24-HOUR STORIES ---
async function loadStories() {
  try {
    const res = await fetch('/api/stories', { headers: authHeaders(false) });
    if (!res.ok) return;
    storiesCache = await res.json();

    const list = document.getElementById('stories-list');
    list.innerHTML = '';
    storiesCache.forEach(story => {
      const uname = story.users ? (story.users.username || story.users.name) : 'User';
      const el = document.createElement('div');
      el.className = 'story-circle';
      el.innerHTML = `
        <div class="ring">${escapeHtml(uname.charAt(0).toUpperCase())}</div>
        <span>${escapeHtml(uname)}</span>
      `;
      el.onclick = () => viewStory(story);
      list.appendChild(el);
    });
  } catch (err) {
    console.error('loadStories error:', err);
  }
}

function openCreateStoryModal() {
  document.getElementById('create-story-modal').classList.remove('hidden');
}

function closeCreateStoryModal() {
  document.getElementById('create-story-modal').classList.add('hidden');
}

function toggleCustomStoryPermissions() {
  const val = document.getElementById('story-privacy-select').value;
  document.getElementById('story-selected-users-box').classList.toggle('hidden', val !== 'selected');
}

function searchStoryPermissionUsers() {
  const q = document.getElementById('story-perm-search').value.trim().toLowerCase();
  const box = document.getElementById('story-perm-results');
  box.innerHTML = '';
  allUsersCache
    .filter(u => (u.username || u.name || '').toLowerCase().includes(q))
    .forEach(u => {
      const uname = u.username || u.name;
      const div = document.createElement('div');
      div.style.padding = '6px';
      div.style.cursor = 'pointer';
      div.textContent = '+ ' + uname;
      div.onclick = () => {
        if (!selectedStoryViewers.includes(uname)) selectedStoryViewers.push(uname);
        document.getElementById('story-allowed-display').textContent = selectedStoryViewers.join(', ');
      };
      box.appendChild(div);
    });
}

async function publishStory() {
  const fileInput = document.getElementById('story-file-input');
  const caption = document.getElementById('story-caption-input').value.trim();
  let mediaUrl = '';

  if (fileInput.files[0]) {
    const fd = new FormData();
    fd.append('file', fileInput.files[0]);
    const upRes = await fetch('/api/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: fd
    });
    const upData = await upRes.json();
    if (upData.url) mediaUrl = upData.url;
  }

  if (!mediaUrl && !caption) {
    return alert('Please choose an image/video or type a caption for your story.');
  }

  const res = await fetch('/api/stories', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({
      media_url: mediaUrl || 'text-story',
      caption
    })
  });

  if (res.ok) {
    closeCreateStoryModal();
    fileInput.value = '';
    document.getElementById('story-caption-input').value = '';
    loadStories();
  }
}

function viewStory(story) {
  currentViewingStory = story;
  const uname = story.users ? (story.users.username || story.users.name) : 'User';
  document.getElementById('story-viewer-author').textContent = uname;
  document.getElementById('story-viewer-meta').textContent = new Date(story.created_at).toLocaleString();
  document.getElementById('story-viewer-caption').textContent = story.caption || '';

  const body = document.getElementById('story-viewer-body');
  if (story.media_url && story.media_url !== 'text-story') {
    body.innerHTML = `<img src="${story.media_url}" style="max-width:100%;max-height:360px;border-radius:10px;" />`;
  } else {
    body.innerHTML = `<div style="padding:40px 20px;font-size:20px;font-weight:700;color:#fff;">${escapeHtml(story.caption || '')}</div>`;
  }

  document.getElementById('view-story-modal').classList.remove('hidden');
}

function closeViewStoryModal(e) {
  if (e.target.id === 'view-story-modal') forceCloseStoryModal();
}

function forceCloseStoryModal() {
  document.getElementById('view-story-modal').classList.add('hidden');
}

// --- GROUPS ---
function openGroupModal() {
  selectedGroupMembers = [];
  document.getElementById('selected-members-display').textContent = 'None';
  document.getElementById('group-modal').classList.remove('hidden');
  searchGroupUsers();
}

function closeGroupModal() {
  document.getElementById('group-modal').classList.add('hidden');
}

function searchGroupUsers() {
  const q = document.getElementById('group-user-search').value.trim().toLowerCase();
  const box = document.getElementById('group-search-results');
  box.innerHTML = '';

  allUsersCache
    .filter(u => (u.username || u.name || '').toLowerCase().includes(q))
    .forEach(u => {
      const uname = u.username || u.name;
      const div = document.createElement('div');
      div.style.padding = '8px';
      div.style.cursor = 'pointer';
      div.textContent = '+ ' + uname;
      div.onclick = () => {
        if (!selectedGroupMembers.find(m => m.id === u.id)) {
          selectedGroupMembers.push(u);
          document.getElementById('selected-members-display').textContent =
            selectedGroupMembers.map(m => m.username || m.name).join(', ');
        }
      };
      box.appendChild(div);
    });
}

async function createGroup() {
  const name = document.getElementById('group-name-input').value.trim();
  if (!name) return alert('Please enter a group name.');

  const res = await fetch('/api/rooms/group', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({
      name,
      memberIds: selectedGroupMembers.map(m => m.id)
    })
  });
  const data = await res.json();
  if (data.roomId) {
    closeGroupModal();
    await loadRooms();
    openRoom({ id: data.roomId, display_name: name, is_group: true });
  }
}

// --- PROFILE DRAWER, MY PROFILE & PANELS ---
function toggleRightPresencePanel() {
  document.getElementById('right-presence-panel').classList.toggle('hidden');
}

function openContactProfileDrawer() {
  if (!activeContact) return;
  const uname = activeContact.username || activeContact.name || 'Contact';
  document.getElementById('drawer-name').textContent = uname;
  document.getElementById('drawer-about').textContent = activeContact.bio || 'Hey there! I am using CloakBox.';
  renderAvatar(document.getElementById('drawer-avatar'), uname, activeContact.avatar_url);
  document.getElementById('contact-profile-drawer').classList.remove('hidden');
}

function closeContactProfileDrawer() {
  document.getElementById('contact-profile-drawer').classList.add('hidden');
}

function openMyProfileModal() {
  const uname = currentUser.username || currentUser.name || '';
  document.getElementById('edit-profile-name').value = uname;
  document.getElementById('edit-profile-email').value = currentUser.email || '(Hidden for Privacy)';
  document.getElementById('edit-profile-about').value = currentUser.bio || 'Hey there! I am using CloakBox.';
  renderAvatar(document.getElementById('edit-avatar-preview'), uname, currentUser.avatar_url);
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
    headers: { Authorization: 'Bearer ' + token },
    body: fd
  });
  const data = await res.json();
  if (data.url) {
    currentUser.avatar_url = data.url;
    renderAvatar(document.getElementById('edit-avatar-preview'), currentUser.username, data.url);
  }
}

function saveMyProfile() {
  const newName = document.getElementById('edit-profile-name').value.trim();
  const newBio = document.getElementById('edit-profile-about').value.trim();
  if (newName) currentUser.username = newName;
  currentUser.bio = newBio;
  localStorage.setItem('mailchat_user', JSON.stringify(currentUser));
  document.getElementById('current-user-name').textContent = currentUser.username;
  renderAvatar(document.getElementById('my-avatar-circle'), currentUser.username, currentUser.avatar_url);
  closeMyProfileModal();
}

function openAdminModal() {
  document.getElementById('admin-modal').classList.remove('hidden');
}

function closeAdminModal() {
  document.getElementById('admin-modal').classList.add('hidden');
}

function saveAdminSettings() {
  const newTitle = document.getElementById('admin-app-name').value.trim();
  if (newTitle) document.title = newTitle;
  closeAdminModal();
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

if (token && currentUser) {
  initApp();
}
