require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const cors = require('cors');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const multer = require('multer');

const app = express();
// Required for Vercel / reverse proxies so express-rate-limit reads X-Forwarded-For cleanly
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_key_change_me';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('\n[ERROR] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env / Environment Variables!\n');
}

const supabase = createClient(
  SUPABASE_URL || 'https://placeholder.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY || 'placeholder',
  {
    auth: { persistSession: false }
  }
);

const STORAGE_BUCKET = 'mailchat-media';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- REAL-TIME ONLINE PRESENCE TRACKER ---
const onlineUserSockets = new Map();

function addUserConnection(userId, socketId) {
  const sockets = onlineUserSockets.get(userId) || new Set();
  const wasOffline = sockets.size === 0;
  sockets.add(socketId);
  onlineUserSockets.set(userId, sockets);
  return wasOffline;
}

function removeUserConnection(userId, socketId) {
  const sockets = onlineUserSockets.get(userId);
  if (!sockets) return false;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    onlineUserSockets.delete(userId);
    return true;
  }
  return false;
}

function getOnlineUserIds() {
  return Array.from(onlineUserSockets.keys());
}

// --- MEMORY MULTER -> DIRECT SUPABASE CLOUD STORAGE UPLOAD ---
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|mp4|webm|mov|mp3|wav|ogg|m4a|pdf|zip/;
    const extOk = allowed.test(path.extname(file.originalname).toLowerCase()) || file.mimetype.startsWith('audio/');
    if (extOk) return cb(null, true);
    cb(new Error('Unsupported media format.'));
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in 15 minutes.' }
});

const hasSmtp = Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
const mailer = hasSmtp
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT) || 465,
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    })
  : null;

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access denied' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid or expired session' });
    req.user = user;
    next();
  });
}

// --- AUTH ROUTES (PERMANENT SUPABASE POSTGRESQL STORAGE) ---

app.post('/api/register', authLimiter, async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, Email ID, and Password are required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();

    const { count, error: countErr } = await supabase
      .from('users')
      .select('*', { count: 'exact', head: true });

    if (countErr) {
      console.error('Supabase count error:', countErr);
      return res.status(500).json({ error: 'Database connection error. Check Supabase setup.' });
    }

    const role = count === 0 ? 'admin' : 'user';
    const hashedPassword = await bcrypt.hash(password, 10);

    const { error: insertErr } = await supabase.from('users').insert([
      {
        name: cleanName,
        email: cleanEmail,
        password: hashedPassword,
        role,
        can_post_story: true,
        last_seen: Date.now()
      }
    ]);

    if (insertErr) {
      if (insertErr.code === '23505' || (insertErr.message && insertErr.message.includes('duplicate'))) {
        return res.status(400).json({ error: 'This Email ID is already registered.' });
      }
      console.error('Supabase register error:', insertErr);
      return res.status(500).json({ error: 'Registration failed.' });
    }

    io.emit('refresh_users');
    res.json({
      message: `Registered successfully! ${role === 'admin' ? '(You are the Admin)' : ''}`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error during registration.' });
  }
});

app.post('/api/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email ID and password required.' });

    const cleanEmail = email.trim().toLowerCase();
    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (error || !user) {
      return res.status(400).json({ error: 'Invalid Email ID or Password.' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).json({ error: 'Invalid Email ID or Password.' });

    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        about: user.about,
        avatar_url: user.avatar_url,
        role: user.role,
        can_post_story: user.can_post_story
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Please enter your registered Email ID.' });

    const cleanEmail = email.trim().toLowerCase();
    const { data: user, error } = await supabase
      .from('users')
      .select('id, email')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (error || !user) {
      return res.status(404).json({ error: 'No account found with that Email ID.' });
    }

    const resetToken = crypto.randomInt(100000, 999999).toString();
    const expires = Date.now() + 15 * 60 * 1000;

    const { error: updErr } = await supabase
      .from('users')
      .update({ reset_token: resetToken, reset_expires: expires })
      .eq('id', user.id);

    if (updErr) return res.status(500).json({ error: 'Failed to generate reset code.' });

    if (mailer) {
      try {
        const senderEmail = process.env.SMTP_FROM || process.env.SMTP_USER;
        await mailer.sendMail({
          from: `"MailChat Security" <${senderEmail}>`,
          to: cleanEmail,
          subject: 'Your MailChat Password Reset Code',
          html: `
            <div style="font-family:sans-serif;padding:20px;">
              <h2>Password Reset Request</h2>
              <p>Use the 6-digit code below to reset your password:</p>
              <h1 style="letter-spacing:4px;color:#008069;">${resetToken}</h1>
              <p>This code expires in 15 minutes.</p>
            </div>
          `
        });
        return res.json({ message: 'Reset code sent! Check your email inbox.' });
      } catch (mailErr) {
        console.error('SMTP Email Error:', mailErr);
        return res.status(500).json({ error: 'Failed to send email. Verify SMTP settings.' });
      }
    } else {
      console.log(`\n[PASSWORD RESET] Email: ${cleanEmail} | Reset Code: ${resetToken}\n`);
      return res.json({
        message: 'SMTP not configured — check your server logs for the 6-digit reset code.'
      });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/api/reset-password', authLimiter, async (req, res) => {
  try {
    const { email, code, newPassword } = req.body;
    if (!email || !code || !newPassword) {
      return res.status(400).json({ error: 'All fields are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const { data: user, error } = await supabase
      .from('users')
      .select('id, reset_token, reset_expires')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (error || !user) return res.status(404).json({ error: 'User not found.' });

    if (user.reset_token !== code.trim() || Date.now() > Number(user.reset_expires)) {
      return res.status(400).json({ error: 'Invalid or expired reset code.' });
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    const { error: updErr } = await supabase
      .from('users')
      .update({ password: hashed, reset_token: null, reset_expires: null })
      .eq('id', user.id);

    if (updErr) return res.status(500).json({ error: 'Failed to reset password.' });
    res.json({ message: 'Password updated successfully! You can now log in.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// --- USERS DIRECTORY & SEARCH (STRICTLY BY NAME ONLY — NO EMAIL IDs EXPOSED) ---

app.get('/api/users', authenticateToken, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    let query = supabase
      .from('users')
      .select('id, name, about, avatar_url, role, last_seen')
      .neq('id', req.user.id)
      .order('name', { ascending: true });

    if (q) {
      query = query.ilike('name', `%${q}%`);
    }

    const { data: rows, error } = await query;
    if (error) return res.status(500).json({ error: 'Failed to load users.' });

    const withStatus = (rows || []).map((u) => ({
      id: u.id,
      name: u.name,
      about: u.about,
      avatar_url: u.avatar_url,
      role: u.role,
      last_seen: u.last_seen,
      isOnline: onlineUserSockets.has(u.id)
    }));
    res.json(withStatus);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load users.' });
  }
});

app.get('/api/users/search', authenticateToken, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    let query = supabase
      .from('users')
      .select('id, name, about, avatar_url, last_seen')
      .neq('id', req.user.id)
      .order('name', { ascending: true })
      .limit(50);

    if (q) {
      query = query.ilike('name', `%${q}%`);
    }

    const { data: rows, error } = await query;
    if (error) return res.status(500).json({ error: 'Search failed.' });

    const withStatus = (rows || []).map((u) => ({
      id: u.id,
      name: u.name,
      about: u.about,
      avatar_url: u.avatar_url,
      last_seen: u.last_seen,
      isOnline: onlineUserSockets.has(u.id)
    }));
    res.json(withStatus);
  } catch (err) {
    res.status(500).json({ error: 'Search failed.' });
  }
});

app.put('/api/profile', authenticateToken, async (req, res) => {
  try {
    const { name, about, avatar_url } = req.body;
    if (!name) return res.status(400).json({ error: 'Display Name is required.' });

    const cleanName = name.trim();
    const cleanAbout = (about || 'Hey there! I am using MailChat.').trim();

    const { error } = await supabase
      .from('users')
      .update({ name: cleanName, about: cleanAbout, avatar_url: avatar_url || null })
      .eq('id', req.user.id);

    if (error) return res.status(500).json({ error: 'Failed to update profile.' });

    io.emit('refresh_rooms');
    io.emit('refresh_users');
    res.json({
      id: req.user.id,
      name: cleanName,
      email: req.user.email,
      about: cleanAbout,
      avatar_url: avatar_url || null,
      role: req.user.role
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// --- MEDIA & VOICE UPLOAD -> SUPABASE CLOUD STORAGE ---
app.post('/api/upload', authenticateToken, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const ext = path.extname(req.file.originalname).toLowerCase() || '.webm';
    const isVoiceNote = req.body.isVoice === 'true';

    let mediaType = 'file';
    if (isVoiceNote) mediaType = 'voice';
    else if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) mediaType = 'photo';
    else if (['.mp4', '.webm', '.mov'].includes(ext) && !req.file.mimetype.startsWith('audio/')) mediaType = 'video';
    else if (['.mp3', '.wav', '.ogg', '.m4a'].includes(ext) || req.file.mimetype.startsWith('audio/')) mediaType = 'voice';

    const filePath = `${req.user.id}/${Date.now()}_${crypto.randomInt(1000, 9999)}${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from(STORAGE_BUCKET)
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });

    if (uploadErr) {
      console.error('Supabase Storage upload error:', uploadErr);
      return res.status(500).json({ error: 'Failed to upload media to cloud storage.' });
    }

    const { data: publicUrlData } = supabase.storage
      .from(STORAGE_BUCKET)
      .getPublicUrl(filePath);

    res.json({
      url: publicUrlData.publicUrl,
      mediaType,
      originalName: req.file.originalname
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Upload failed.' });
  }
});

// --- ROOMS & CHATS (SUPABASE POSTGRESQL) ---

app.post('/api/rooms/private', authenticateToken, async (req, res) => {
  try {
    const { targetUserId } = req.body;
    const myId = req.user.id;
    if (!targetUserId || targetUserId === myId) {
      return res.status(400).json({ error: 'Valid target user required.' });
    }

    const roomId = myId < targetUserId ? `dm_${myId}_${targetUserId}` : `dm_${targetUserId}_${myId}`;

    const { data: targetUser, error } = await supabase
      .from('users')
      .select('id, name, about, avatar_url, last_seen')
      .eq('id', targetUserId)
      .maybeSingle();

    if (error || !targetUser) return res.status(404).json({ error: 'User not found.' });

    await supabase
      .from('rooms')
      .upsert({ id: roomId, name: null, is_group: 0, created_by: myId }, { onConflict: 'id', ignoreDuplicates: true });

    await supabase.from('room_members').upsert(
      [
        { room_id: roomId, user_id: myId },
        { room_id: roomId, user_id: targetUserId }
      ],
      { onConflict: 'room_id,user_id', ignoreDuplicates: true }
    );

    res.json({
      id: roomId,
      displayName: targetUser.name,
      otherUserId: targetUser.id,
      otherAbout: targetUser.about,
      otherAvatar: targetUser.avatar_url,
      otherLastSeen: targetUser.last_seen,
      isOnline: onlineUserSockets.has(targetUser.id),
      is_group: 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not open private chat.' });
  }
});

app.post('/api/rooms/group', authenticateToken, async (req, res) => {
  try {
    const { groupName, memberIds } = req.body;
    if (!groupName || !Array.isArray(memberIds) || memberIds.length === 0) {
      return res.status(400).json({ error: 'Group name and at least 1 member are required.' });
    }

    const roomId = `grp_${Date.now()}_${crypto.randomInt(100, 999)}`;
    const allMembers = Array.from(new Set([req.user.id, ...memberIds]));

    const { error: roomErr } = await supabase
      .from('rooms')
      .insert([{ id: roomId, name: groupName.trim(), is_group: 1, created_by: req.user.id }]);

    if (roomErr) return res.status(500).json({ error: 'Could not create group.' });

    const memberRows = allMembers.map((uid) => ({ room_id: roomId, user_id: uid }));
    await supabase.from('room_members').insert(memberRows);

    io.emit('refresh_rooms');
    res.json({ id: roomId, displayName: groupName.trim(), is_group: 1 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create group.' });
  }
});

app.get('/api/rooms', authenticateToken, async (req, res) => {
  try {
    const myId = req.user.id;

    const { data: myMemberships, error: memErr } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('user_id', myId);

    if (memErr) return res.status(500).json({ error: 'Failed to load chats.' });
    const roomIds = (myMemberships || []).map((m) => m.room_id);
    if (roomIds.length === 0) return res.json([]);

    const { data: roomsData } = await supabase
      .from('rooms')
      .select('id, name, is_group')
      .in('id', roomIds);

    const { data: allRoomMembers } = await supabase
      .from('room_members')
      .select('room_id, user_id')
      .in('room_id', roomIds);

    const otherUserIds = Array.from(
      new Set((allRoomMembers || []).filter((m) => m.user_id !== myId).map((m) => m.user_id))
    );

    let otherUsersMap = new Map();
    if (otherUserIds.length > 0) {
      const { data: usersData } = await supabase
        .from('users')
        .select('id, name, about, avatar_url, last_seen')
        .in('id', otherUserIds);

      (usersData || []).forEach((u) => otherUsersMap.set(u.id, u));
    }

    const formatted = await Promise.all(
      (roomsData || []).map(async (r) => {
        const { data: lastMsgRows } = await supabase
          .from('messages')
          .select('content, msg_type')
          .eq('room_id', r.id)
          .order('id', { ascending: false })
          .limit(1);

        const lastMsgObj = lastMsgRows && lastMsgRows[0] ? lastMsgRows[0] : null;

        let otherUser = null;
        if (r.is_group === 0) {
          const partnerMember = (allRoomMembers || []).find(
            (m) => m.room_id === r.id && m.user_id !== myId
          );
          if (partnerMember) {
            otherUser = otherUsersMap.get(partnerMember.user_id) || null;
          }
        }

        return {
          id: r.id,
          displayName: r.is_group ? r.name : otherUser ? otherUser.name : 'Private Chat',
          otherUserId: otherUser ? otherUser.id : null,
          otherAbout: otherUser ? otherUser.about : null,
          otherAvatar: otherUser ? otherUser.avatar_url : null,
          otherLastSeen: otherUser ? otherUser.last_seen : null,
          isOnline: otherUser ? onlineUserSockets.has(otherUser.id) : false,
          lastMsg: lastMsgObj ? lastMsgObj.content : null,
          lastMsgType: lastMsgObj ? lastMsgObj.msg_type : null,
          is_group: r.is_group
        };
      })
    );

    res.json(formatted);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load chats.' });
  }
});

app.get('/api/rooms/:roomId/messages', authenticateToken, async (req, res) => {
  try {
    const { roomId } = req.params;

    const { data: member } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (!member) {
      return res.status(403).json({ error: 'You are not a member of this conversation.' });
    }

    const { data: rows, error } = await supabase
      .from('messages')
      .select('id, sender_id, sender_name, content, msg_type, media_url, gift_data, tagged_user_id, tagged_user_name, timestamp')
      .eq('room_id', roomId)
      .order('id', { ascending: true });

    if (error) return res.status(500).json({ error: 'Failed to load messages.' });
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load messages.' });
  }
});

// --- 24-HOUR STORIES WITH PERMISSIONS ---

app.post('/api/stories', authenticateToken, async (req, res) => {
  try {
    const { mediaType, mediaUrl, caption, bgColor, privacy, allowedUserIds } = req.body;

    const { data: settings } = await supabase
      .from('settings')
      .select('stories_enabled')
      .eq('id', 1)
      .single();

    if (!settings || !settings.stories_enabled) {
      return res.status(403).json({ error: 'Stories feature is currently disabled by Admin.' });
    }

    const { data: userRow } = await supabase
      .from('users')
      .select('can_post_story')
      .eq('id', req.user.id)
      .single();

    if (!userRow || !userRow.can_post_story) {
      return res.status(403).json({ error: 'Admin has restricted your permission to post stories.' });
    }

    if (!mediaUrl && (!caption || !caption.trim())) {
      return res.status(400).json({ error: 'Story requires a photo, video, or text caption.' });
    }

    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;
    const cleanPrivacy = ['all', 'contacts', 'selected'].includes(privacy) ? privacy : 'all';
    const allowedArr = Array.isArray(allowedUserIds) ? allowedUserIds : [];

    const { data: inserted, error } = await supabase
      .from('stories')
      .insert([
        {
          user_id: req.user.id,
          user_name: req.user.name,
          media_type: mediaType || 'text',
          media_url: mediaUrl || null,
          caption: (caption || '').trim(),
          bg_color: bgColor || '#008069',
          privacy: cleanPrivacy,
          allowed_user_ids: allowedArr,
          created_at: now,
          expires_at: expiresAt
        }
      ])
      .select('id')
      .single();

    if (error) return res.status(500).json({ error: 'Failed to publish story.' });
    io.emit('refresh_stories');
    res.json({ id: inserted.id, message: 'Story posted for 24 hours!' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to publish story.' });
  }
});

app.get('/api/stories', authenticateToken, async (req, res) => {
  try {
    const myId = req.user.id;
    const now = Date.now();

    await supabase.from('stories').delete().lte('expires_at', now);

    const { data: stories, error } = await supabase
      .from('stories')
      .select('*')
      .gt('expires_at', now)
      .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: 'Failed to load stories.' });

    const { data: myRooms } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('user_id', myId);

    const roomIds = (myRooms || []).map((r) => r.room_id);
    let contactIds = new Set();

    if (roomIds.length > 0) {
      const { data: peers } = await supabase
        .from('room_members')
        .select('user_id')
        .in('room_id', roomIds);
      (peers || []).forEach((p) => contactIds.add(p.user_id));
    }

    const visibleStories = (stories || []).filter((s) => {
      if (s.user_id === myId) return true;
      if (s.privacy === 'all') return true;
      if (s.privacy === 'contacts') return contactIds.has(s.user_id);
      if (s.privacy === 'selected') {
        const allowed = Array.isArray(s.allowed_user_ids) ? s.allowed_user_ids : [];
        return allowed.includes(myId);
      }
      return false;
    });

    res.json(visibleStories);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load stories.' });
  }
});

app.delete('/api/stories/:id', authenticateToken, async (req, res) => {
  try {
    await supabase
      .from('stories')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.user.id);

    io.emit('refresh_stories');
    res.json({ message: 'Story deleted.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete story.' });
  }
});

// --- THEME & ADMIN CONTROLS ---

app.get('/api/settings', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle();

    if (error || !data) {
      return res.json({
        app_name: 'MailChat',
        primary_color: '#008069',
        bg_color: '#efeae2',
        sidebar_color: '#ffffff',
        stories_enabled: 1
      });
    }
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load theme.' });
  }
});

app.post('/api/admin/settings', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin privileges required.' });
    }
    const { app_name, primary_color, bg_color, sidebar_color, stories_enabled } = req.body;
    const storiesFlag = stories_enabled ? 1 : 0;

    const { error } = await supabase
      .from('settings')
      .update({
        app_name,
        primary_color,
        bg_color,
        sidebar_color,
        stories_enabled: storiesFlag
      })
      .eq('id', 1);

    if (error) return res.status(500).json({ error: 'Failed to update settings.' });
    const updated = { app_name, primary_color, bg_color, sidebar_color, stories_enabled: storiesFlag };
    io.emit('theme_updated', updated);
    io.emit('refresh_stories');
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update settings.' });
  }
});

app.get('/api/admin/users', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    const { data: rows, error } = await supabase
      .from('users')
      .select('id, name, role, can_post_story')
      .order('name', { ascending: true });

    if (error) return res.status(500).json({ error: 'Error fetching users.' });
    res.json({
      users: (rows || []).map((u) => ({
        ...u,
        isOnline: onlineUserSockets.has(u.id)
      }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Error fetching users.' });
  }
});

app.post('/api/admin/users/:userId/story-permission', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    const { can_post_story } = req.body;
    await supabase
      .from('users')
      .update({ can_post_story: Boolean(can_post_story) })
      .eq('id', req.params.userId);

    res.json({ message: 'User story permission updated.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update user permission.' });
  }
});

// --- AUTHENTICATED REAL-TIME SOCKET.IO ---
io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  if (!token) return next(new Error('Authentication required'));

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return next(new Error('Invalid token'));
    socket.user = user;
    next();
  });
});

io.on('connection', (socket) => {
  const userId = socket.user.id;
  const userName = socket.user.name;

  const becameOnline = addUserConnection(userId, socket.id);
  socket.emit('online_users_sync', getOnlineUserIds());
  if (becameOnline) {
    io.emit('user_presence_changed', {
      userId,
      userName,
      isOnline: true,
      onlineUserIds: getOnlineUserIds()
    });
  }

  socket.on('join_room', async (roomId) => {
    const { data: member } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .maybeSingle();

    if (member) {
      socket.join(roomId);
    }
  });

  socket.on('typing_status', ({ roomId, isTyping }) => {
    if (!roomId) return;
    socket.to(roomId).emit('user_typing', {
      roomId,
      userId,
      userName,
      isTyping: Boolean(isTyping)
    });
  });

  socket.on('send_message', async ({ roomId, content, msgType, mediaUrl, giftData, taggedUserId, taggedUserName }) => {
    if (!roomId) return;
    const type = msgType || 'text';
    const cleanText = (content || '').trim();
    if (type === 'text' && !cleanText) return;

    const { data: member } = await supabase
      .from('room_members')
      .select('room_id')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .maybeSingle();

    if (!member) return;

    const { data: inserted, error } = await supabase
      .from('messages')
      .insert([
        {
          room_id: roomId,
          sender_id: userId,
          sender_name: userName,
          content: cleanText,
          msg_type: type,
          media_url: mediaUrl || null,
          gift_data: giftData || null,
          tagged_user_id: taggedUserId || null,
          tagged_user_name: taggedUserName || null
        }
      ])
      .select('*')
      .single();

    if (!error && inserted) {
      io.to(roomId).emit('receive_message', inserted);
      io.emit('refresh_rooms');
    }
  });

  socket.on('disconnect', async () => {
    const wentOffline = removeUserConnection(userId, socket.id);
    if (wentOffline) {
      const now = Date.now();
      await supabase.from('users').update({ last_seen: now }).eq('id', userId);
      io.emit('user_presence_changed', {
        userId,
        userName,
        isOnline: false,
        lastSeen: now,
        onlineUserIds: getOnlineUserIds()
      });
    }
  });
});

if (process.env.VERCEL !== '1') {
  server.listen(PORT, () => {
    console.log(`\nServer running on http://localhost:${PORT}`);
    console.log(`Database Backend: SUPABASE POSTGRESQL + SUPABASE CLOUD STORAGE`);
    console.log(`SMTP Email Mode: ${hasSmtp ? 'ACTIVE (Sending real emails)' : 'CONSOLE FALLBACK (Configure SMTP in .env)'}\n`);
  });
}

module.exports = app;
