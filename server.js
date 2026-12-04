require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');

// Use pure-JS bcryptjs (prevents Node 26 native binary crash on Vercel)
let bcrypt;
try {
  bcrypt = require('bcryptjs');
} catch (_) {
  bcrypt = require('bcrypt');
}

const app = express();
const server = http.createServer(app);

// Trust Vercel / reverse proxy headers
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'cloakbox_default_secret_change_in_prod';
const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'cloakbox-media';

// --- SAFE SUPABASE INITIALIZATION (Never crashes at module load) ---
let supabaseClient = null;
function getSupabase() {
  if (supabaseClient) return supabaseClient;
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) {
    throw new Error('Server configuration error: Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Vercel Environment Variables.');
  }
  supabaseClient = createClient(url, key, {
    auth: { persistSession: false }
  });
  return supabaseClient;
}

// --- SAFE SMTP / GMAIL MAILER (Supports both SMTP_* and GMAIL_* env vars) ---
function getMailer() {
  const smtpUser = (process.env.SMTP_USER || process.env.GMAIL_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const smtpHost = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const smtpPort = Number(process.env.SMTP_PORT) || 587;
  const smtpFrom = (process.env.SMTP_FROM || smtpUser).trim();

  if (!smtpUser || !smtpPass) return null;

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    requireTLS: smtpPort !== 465,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
      user: smtpUser,
      pass: smtpPass
    }
  });

  return { transporter, smtpFrom };
}

// --- MIDDLEWARE ---
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: 'Too many requests. Please try again in 15 minutes.' }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

// --- AUTH MIDDLEWARE ---
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token || token === 'undefined' || token === 'null') {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
}

function adminMiddleware(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

// --- PRESENCE & SAFE SOCKET.IO STUB FOR VERCEL SERVERLESS ---
const onlineSockets = new Map();

function getOnlineUserIds() {
  return Array.from(onlineSockets.keys());
}

function isUserOnline(userId, lastSeen) {
  const set = onlineSockets.get(String(userId));
  if (set && set.size > 0) return true;
  if (lastSeen && Date.now() - Number(lastSeen) < 60 * 1000) return true;
  return false;
}

let io = {
  emit: () => {},
  to: () => ({ emit: () => {} })
};

if (require.main === module) {
  const { Server } = require('socket.io');
  io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Unauthorized'));
    try {
      socket.user = jwt.verify(token, JWT_SECRET);
      next();
    } catch (err) {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', async (socket) => {
    const userId = String(socket.user.id);
    const userName = socket.user.name;

    if (!onlineSockets.has(userId)) {
      onlineSockets.set(userId, new Set());
    }
    onlineSockets.get(userId).add(socket.id);

    try {
      await getSupabase().from('users').update({ last_seen: Date.now() }).eq('id', userId);
    } catch (_) {}

    socket.emit('online_users_sync', getOnlineUserIds());
    io.emit('user_presence_changed', {
      userId: socket.user.id,
      userName,
      isOnline: true,
      onlineUserIds: getOnlineUserIds()
    });

    socket.on('join_room', (roomId) => {
      if (roomId) socket.join(String(roomId));
    });

    socket.on('typing_status', ({ roomId, isTyping }) => {
      if (!roomId) return;
      socket.to(String(roomId)).emit('user_typing', {
        roomId: String(roomId),
        userId: socket.user.id,
        userName,
        isTyping: Boolean(isTyping)
      });
    });

    socket.on('send_message', async (payload) => {
      try {
        const supabase = getSupabase();
        const {
          roomId,
          content = '',
          msgType = 'text',
          mediaUrl = null,
          giftData = null,
          taggedUserId = null,
          taggedUserName = null
        } = payload || {};

        if (!roomId) return;

        const insertRow = {
          room_id: String(roomId),
          sender_id: socket.user.id,
          sender_name: userName,
          content,
          msg_type: msgType
        };
        if (mediaUrl) insertRow.media_url = mediaUrl;
        if (giftData) insertRow.gift_data = giftData;
        if (taggedUserId) insertRow.tagged_user_id = taggedUserId;
        if (taggedUserName) insertRow.tagged_user_name = taggedUserName;

        const { data: msg, error } = await supabase
          .from('messages')
          .insert([insertRow])
          .select()
          .single();

        if (!error && msg) {
          io.to(String(roomId)).emit('receive_message', msg);
          io.emit('refresh_rooms');
        }
      } catch (err) {
        console.error('Socket send_message error:', err.message);
      }
    });

    socket.on('disconnect', async () => {
      const set = onlineSockets.get(userId);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) {
          onlineSockets.delete(userId);
          try {
            await getSupabase().from('users').update({ last_seen: Date.now() }).eq('id', userId);
          } catch (_) {}
          io.emit('user_presence_changed', {
            userId: socket.user.id,
            userName,
            isOnline: false,
            onlineUserIds: getOnlineUserIds()
          });
        }
      }
    });
  });
}

// ============================================================
// REST API ROUTES
// ============================================================

// --- HEALTH CHECK ---
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    supabaseConfigured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
    smtpConfigured: Boolean(getMailer())
  });
});

// --- APP SETTINGS ---
app.get('/api/settings', async (req, res) => {
  const defaults = {
    app_name: 'CloakBox',
    primary_color: '#008069',
    bg_color: '#efeae2',
    sidebar_color: '#ffffff',
    stories_enabled: true
  };
  try {
    const supabase = getSupabase();
    const { data } = await supabase.from('app_settings').select('*').eq('id', 1).maybeSingle();
    res.json(data || defaults);
  } catch (err) {
    res.json(defaults);
  }
});

// --- REGISTER ---
app.post('/api/register', authLimiter, async (req, res) => {
  try {
    const supabase = getSupabase();
    const name = (req.body.name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (!name || !email || password.length < 6) {
      return res.status(400).json({ error: 'Name, valid Email ID, and password (min 6 chars) are required.' });
    }

    const { data: existing, error: lookupErr } = await supabase
      .from('users')
      .select('id')
      .eq('email', email)
      .maybeSingle();

    if (lookupErr) {
      return res.status(400).json({ error: `Database error: ${lookupErr.message}` });
    }
    if (existing) {
      return res.status(400).json({ error: 'An account with this Email ID already exists.' });
    }

    const { count } = await supabase.from('users').select('*', { count: 'exact', head: true });
    const role = count === 0 ? 'admin' : 'user';
    const password_hash = await bcrypt.hash(password, 10);

    const { error } = await supabase.from('users').insert([
      {
        name,
        email,
        password_hash,
        role,
        about: 'Hey there! I am using CloakBox.',
        can_post_story: true,
        last_seen: Date.now()
      }
    ]);

    if (error) return res.status(400).json({ error: error.message });

    io.emit('refresh_users');
    res.json({ message: 'Account created successfully! Please log in.' });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- LOGIN ---
app.post('/api/login', authLimiter, async (req, res) => {
  try {
    const supabase = getSupabase();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (!email || !password) {
      return res.status(400).json({ error: 'Email ID and password are required.' });
    }

    const { data: user, error } = await supabase.from('users').select('*').eq('email', email).maybeSingle();
    if (error) {
      return res.status(400).json({ error: `Database error: ${error.message}` });
    }
    if (!user) {
      return res.status(401).json({ error: 'Invalid Email ID or Password.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid Email ID or Password.' });
    }

    await supabase.from('users').update({ last_seen: Date.now() }).eq('id', user.id);

    const payload = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role || 'user',
      about: user.about || 'Hey there! I am using CloakBox.',
      avatar_url: user.avatar_url || null,
      can_post_story: user.can_post_story !== false
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: payload });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- FORGOT PASSWORD (SEND 6-DIGIT OTP) ---
app.post('/api/forgot-password', authLimiter, async (req, res) => {
  try {
    const supabase = getSupabase();
    const email = (req.body.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Please enter your registered Email ID.' });
    }

    const { data: user, error: lookupErr } = await supabase
      .from('users')
      .select('id, name, email')
      .eq('email', email)
      .maybeSingle();

    if (lookupErr) {
      return res.status(400).json({ error: `Database error: ${lookupErr.message}` });
    }
    if (!user) {
      return res.status(404).json({ error: 'No account found with that Email ID.' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expires = Date.now() + 15 * 60 * 1000;

    const { error: updateErr } = await supabase
      .from('users')
      .update({ reset_token: code, reset_expires: expires })
      .eq('id', user.id);

    if (updateErr) {
      return res.status(500).json({ error: `Failed to save reset code: ${updateErr.message}` });
    }

    console.log(`[PASSWORD RESET] Email: ${email} | Reset Code: ${code}`);

    const mailerConfig = getMailer();
    if (mailerConfig) {
      try {
        await mailerConfig.transporter.sendMail({
          from: `"CloakBox Security" <${mailerConfig.smtpFrom}>`,
          to: email,
          subject: 'Your CloakBox Password Reset Code',
          text: `Hello ${user.name},\n\nYour 6-digit password reset code is: ${code}\n\nThis code expires in 15 minutes.`,
          html: `
            <div style="font-family:sans-serif;max-width:460px;margin:auto;padding:20px;border:1px solid #e0e0e0;border-radius:10px;">
              <h2 style="color:#008069;margin-top:0;">CloakBox Password Reset</h2>
              <p>Hello <strong>${user.name}</strong>,</p>
              <p>Use the 6-digit verification code below to reset your password:</p>
              <div style="font-size:28px;font-weight:bold;letter-spacing:6px;background:#f0f2f5;padding:14px;text-align:center;border-radius:8px;color:#111b21;">
                ${code}
              </div>
              <p style="font-size:12px;color:#667781;margin-top:16px;">This code is valid for 15 minutes. If you did not request a reset, ignore this email.</p>
            </div>
          `
        });
        return res.json({ message: 'Reset code sent! Check your email inbox (and Spam folder).' });
      } catch (mailErr) {
        console.error('SMTP Email Error:', mailErr);
        return res.status(500).json({
          error: `Email delivery failed (${mailErr.code || mailErr.message}). Check Gmail App Password in Vercel.`
        });
      }
    }

    res.json({
      message: 'SMTP not configured — check your server logs for the 6-digit reset code.'
    });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- RESET PASSWORD (VERIFY OTP & UPDATE) ---
app.post('/api/reset-password', authLimiter, async (req, res) => {
  try {
    const supabase = getSupabase();
    const email = (req.body.email || '').trim().toLowerCase();
    const code = (req.body.code || '').trim();
    const newPassword = req.body.newPassword || '';

    if (!email || !code || newPassword.length < 6) {
      return res.status(400).json({ error: 'Email, 6-digit code, and new password (min 6 chars) are required.' });
    }

    const { data: user } = await supabase.from('users').select('*').eq('email', email).maybeSingle();
    if (!user || !user.reset_token || String(user.reset_token) !== code) {
      return res.status(400).json({ error: 'Invalid reset code.' });
    }

    if (user.reset_expires && Date.now() > Number(user.reset_expires)) {
      return res.status(400).json({ error: 'Reset code has expired. Please request a new one.' });
    }

    const password_hash = await bcrypt.hash(newPassword, 10);
    await supabase
      .from('users')
      .update({ password_hash, reset_token: null, reset_expires: null })
      .eq('id', user.id);

    res.json({ message: 'Password updated successfully! You can now log in.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- USERS DIRECTORY & SEARCH (STRICTLY NO EMAIL EXPOSED) ---
app.get('/api/users', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    await supabase.from('users').update({ last_seen: Date.now() }).eq('id', req.user.id);

    const q = (req.query.q || '').trim();
    let query = supabase
      .from('users')
      .select('id, name, about, avatar_url, last_seen, role')
      .neq('id', req.user.id)
      .order('name', { ascending: true });

    if (q) {
      query = query.ilike('name', `%${q}%`);
    }

    const { data, error } = await query;
    if (error) return res.status(400).json({ error: error.message });

    const enriched = (data || []).map((u) => ({
      ...u,
      isOnline: isUserOnline(u.id, u.last_seen)
    }));

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/search', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const q = (req.query.q || '').trim();
    if (!q) return res.json([]);

    const { data, error } = await supabase
      .from('users')
      .select('id, name, about, avatar_url, last_seen')
      .neq('id', req.user.id)
      .ilike('name', `%${q}%`)
      .limit(20);

    if (error) return res.status(400).json({ error: error.message });

    res.json(
      (data || []).map((u) => ({
        ...u,
        isOnline: isUserOnline(u.id, u.last_seen)
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- PROFILE UPDATE ---
app.put('/api/profile', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const name = (req.body.name || '').trim();
    const about = (req.body.about || '').trim();
    const avatar_url = req.body.avatar_url || null;

    if (!name) return res.status(400).json({ error: 'Display Name is required.' });

    const { data, error } = await supabase
      .from('users')
      .update({ name, about, avatar_url })
      .eq('id', req.user.id)
      .select('id, name, email, role, about, avatar_url, can_post_story')
      .single();

    if (error) return res.status(400).json({ error: error.message });

    io.emit('refresh_users');
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ROOMS & MESSAGING (Optimized Parallel Queries + Schema-Safe) ---
app.get('/api/rooms', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const myId = req.user.id;
    const { data: memberships, error } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('user_id', myId);

    if (error) return res.status(400).json({ error: error.message });
    const roomIds = (memberships || []).map((m) => m.room_id);
    if (roomIds.length === 0) return res.json([]);

    const [{ data: rooms }, { data: allMembers }, { data: recentMsgs }] = await Promise.all([
      supabase.from('rooms').select('*').in('id', roomIds),
      supabase.from('room_members').select('room_id, user_id').in('room_id', roomIds),
      supabase
        .from('messages')
        .select('id, room_id, content, msg_type, created_at')
        .in('room_id', roomIds)
        .order('id', { ascending: false })
        .limit(100)
    ]);

    const lastMsgByRoom = new Map();
    for (const m of recentMsgs || []) {
      if (!lastMsgByRoom.has(m.room_id)) {
        lastMsgByRoom.set(m.room_id, m);
      }
    }

    const otherUserIds = [
      ...new Set((allMembers || []).filter((m) => String(m.user_id) !== String(myId)).map((m) => m.user_id))
    ];

    const { data: otherUsers } =
      otherUserIds.length > 0
        ? await supabase
            .from('users')
            .select('id, name, about, avatar_url, last_seen')
            .in('id', otherUserIds)
        : { data: [] };

    const userMap = new Map((otherUsers || []).map((u) => [String(u.id), u]));

    const result = (rooms || []).map((r) => {
      const last = lastMsgByRoom.get(r.id) || null;
      const lastTs = last?.created_at ? new Date(last.created_at).getTime() : last?.id || 0;

      if (r.is_group) {
        return {
          ...r,
          displayName: r.name || 'Group Chat',
          lastMsg: last?.content || '',
          lastMsgType: last?.msg_type || 'text',
          lastTimestamp: lastTs
        };
      }

      const otherMember = (allMembers || []).find(
        (m) => m.room_id === r.id && String(m.user_id) !== String(myId)
      );
      const other = otherMember ? userMap.get(String(otherMember.user_id)) : null;

      return {
        ...r,
        displayName: other?.name || 'Private Chat',
        otherUserId: other?.id || null,
        otherAvatar: other?.avatar_url || null,
        otherAbout: other?.about || '',
        otherLastSeen: other?.last_seen || null,
        isOnline: other ? isUserOnline(other.id, other.last_seen) : false,
        lastMsg: last?.content || '',
        lastMsgType: last?.msg_type || 'text',
        lastTimestamp: lastTs
      };
    });

    result.sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rooms/private', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const myId = req.user.id;
    const targetUserId = req.body.targetUserId;
    if (!targetUserId) return res.status(400).json({ error: 'Target user is required.' });

    const { data: targetUser } = await supabase
      .from('users')
      .select('id, name, about, avatar_url, last_seen')
      .eq('id', targetUserId)
      .maybeSingle();

    if (!targetUser) return res.status(404).json({ error: 'User not found.' });

    const sorted = [String(myId), String(targetUserId)].sort();
    const roomId = `dm_${sorted[0]}_${sorted[1]}`;

    const { data: existingRoom } = await supabase.from('rooms').select('*').eq('id', roomId).maybeSingle();
    if (!existingRoom) {
      await supabase.from('rooms').insert([{ id: roomId, is_group: false, name: null }]);
    }

    await supabase.from('room_members').upsert(
      [
        { room_id: roomId, user_id: myId },
        { room_id: roomId, user_id: targetUser.id }
      ],
      { onConflict: 'room_id,user_id', ignoreDuplicates: true }
    );

    res.json({
      id: roomId,
      is_group: false,
      displayName: targetUser.name,
      otherUserId: targetUser.id,
      otherAvatar: targetUser.avatar_url || null,
      otherAbout: targetUser.about || '',
      otherLastSeen: targetUser.last_seen || null,
      isOnline: isUserOnline(targetUser.id, targetUser.last_seen)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rooms/group', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const groupName = (req.body.groupName || '').trim();
    const memberIds = Array.isArray(req.body.memberIds) ? req.body.memberIds : [];

    if (!groupName || memberIds.length === 0) {
      return res.status(400).json({ error: 'Group name and at least one member are required.' });
    }

    const roomId = `grp_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const { error: roomErr } = await supabase
      .from('rooms')
      .insert([{ id: roomId, is_group: true, name: groupName }]);

    if (roomErr) return res.status(400).json({ error: roomErr.message });

    const uniqueMembers = [...new Set([req.user.id, ...memberIds])];
    await supabase
      .from('room_members')
      .insert(uniqueMembers.map((uid) => ({ room_id: roomId, user_id: uid })));

    io.emit('refresh_rooms');
    res.json({ id: roomId, is_group: true, displayName: groupName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/rooms/:roomId/messages', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { roomId } = req.params;
    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .eq('room_id', roomId)
      .order('id', { ascending: true })
      .limit(200);

    if (error) return res.status(400).json({ error: error.message });
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rooms/:roomId/messages', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { roomId } = req.params;
    const {
      content = '',
      msgType = 'text',
      mediaUrl = null,
      giftData = null,
      taggedUserId = null,
      taggedUserName = null
    } = req.body || {};

    const insertRow = {
      room_id: String(roomId),
      sender_id: req.user.id,
      sender_name: req.user.name,
      content,
      msg_type: msgType
    };
    if (mediaUrl) insertRow.media_url = mediaUrl;
    if (giftData) insertRow.gift_data = giftData;
    if (taggedUserId) insertRow.tagged_user_id = taggedUserId;
    if (taggedUserName) insertRow.tagged_user_name = taggedUserName;

    const { data: msg, error } = await supabase
      .from('messages')
      .insert([insertRow])
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });

    io.to(String(roomId)).emit('receive_message', msg);
    io.emit('refresh_rooms');
    res.json(msg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- MEDIA UPLOAD TO SUPABASE STORAGE ---
app.post('/api/upload', authMiddleware, upload.single('file'), async (req, res) => {
  try {
    const supabase = getSupabase();
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const isVoice = req.body.isVoice === 'true';
    const mime = req.file.mimetype || 'application/octet-stream';
    let mediaType = 'file';
    if (isVoice || mime.startsWith('audio/')) mediaType = 'voice';
    else if (mime.startsWith('image/')) mediaType = 'photo';
    else if (mime.startsWith('video/')) mediaType = 'video';

    const safeExt = path.extname(req.file.originalname || '') || '';
    const filePath = `${req.user.id}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}${safeExt}`;

    const { error: uploadErr } = await supabase.storage
      .from(STORAGE_BUCKET)
      .upload(filePath, req.file.buffer, { contentType: mime, upsert: false });

    if (uploadErr) {
      return res.status(400).json({ error: `Storage upload error: ${uploadErr.message}` });
    }

    const { data: publicData } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(filePath);
    res.json({
      url: publicData.publicUrl,
      mediaType,
      originalName: req.file.originalname
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- 24-HOUR STORIES ---
app.get('/api/stories', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const { data, error } = await supabase
      .from('stories')
      .select('*')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false });

    if (error) return res.status(400).json({ error: error.message });

    const visible = (data || []).filter((s) => {
      if (String(s.user_id) === String(req.user.id)) return true;
      if (s.privacy === 'selected') {
        const allowed = Array.isArray(s.allowed_user_ids) ? s.allowed_user_ids.map(String) : [];
        return allowed.includes(String(req.user.id));
      }
      return true;
    });

    res.json(visible);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stories', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { mediaType = 'text', mediaUrl = null, caption = '', bgColor = '#008069', privacy = 'all', allowedUserIds = [] } =
      req.body || {};

    if (!mediaUrl && !caption) {
      return res.status(400).json({ error: 'Story caption or media is required.' });
    }

    const { data, error } = await supabase
      .from('stories')
      .insert([
        {
          user_id: req.user.id,
          user_name: req.user.name,
          media_type: mediaType,
          media_url: mediaUrl,
          caption,
          bg_color: bgColor,
          privacy,
          allowed_user_ids: allowedUserIds,
          created_at: Date.now()
        }
      ])
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });

    io.emit('refresh_stories');
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/stories/:storyId', authMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { storyId } = req.params;
    await supabase.from('stories').delete().eq('id', storyId).eq('user_id', req.user.id);
    io.emit('refresh_stories');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ADMIN ENDPOINTS ---
app.get('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('users')
      .select('id, name, role, can_post_story, last_seen')
      .order('name', { ascending: true });

    if (error) return res.status(400).json({ error: error.message });
    res.json({ users: data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:userId/story-permission', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { userId } = req.params;
    const can_post_story = Boolean(req.body.can_post_story);
    await supabase.from('users').update({ can_post_story }).eq('id', userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const supabase = getSupabase();
    const payload = {
      id: 1,
      app_name: (req.body.app_name || 'CloakBox').trim(),
      primary_color: req.body.primary_color || '#008069',
      bg_color: req.body.bg_color || '#efeae2',
      sidebar_color: req.body.sidebar_color || '#ffffff',
      stories_enabled: Boolean(req.body.stories_enabled)
    };

    const { data, error } = await supabase.from('app_settings').upsert([payload]).select().single();
    if (error) return res.status(400).json({ error: error.message });

    io.emit('theme_updated', data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SPA FALLBACK ---
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global Express error handler (guarantees JSON instead of HTML crash pages)
app.use((err, req, res, next) => {
  console.error('Unhandled Express Error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`CloakBox server running on port ${PORT} (SMTP configured: ${Boolean(getMailer())})`);
  });
}

module.exports = app;
