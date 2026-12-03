// ===== سمع — سيرفر التسميات التوضيحية =====
// تسجيل دخول + لوحة أدمن + أكواد اشتراك + تفريغ صوتي عربي
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import crypto from 'crypto';
import db from './db.js';

const app = express();
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const upload = multer({ limits: { fileSize: 25 * 1024 * 1024 } }); // 25MB حد الملف الصوتي

app.use(express.json());
app.use(express.static('public'));

// ---------- أدوات مساعدة ----------
function sign(user) {
  return jwt.sign({ id: user.id, username: user.username, role: user.role }, SECRET, { expiresIn: '30d' });
}
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'غير مسجّل دخول' });
  try {
    req.user = jwt.verify(token, SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'الجلسة منتهية' });
  }
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'للأدمن فقط' });
  next();
}
function activeSub(username) {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u) return false;
  if (u.role === 'admin') return true;
  if (!u.expires) return false;            // ما عنده اشتراك
  return u.expires > Date.now();           // لسا ساري؟
}

// ---------- تسجيل الدخول ----------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u || !bcrypt.compareSync(password || '', u.password))
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  res.json({
    token: sign(u),
    role: u.role,
    username: u.username,
    active: activeSub(u.username),
    expires: u.expires || null,
  });
});

// ---------- معلومات المستخدم الحالي ----------
app.get('/api/me', auth, (req, res) => {
  const u = db.prepare('SELECT username, role, expires FROM users WHERE id = ?').get(req.user.id);
  res.json({ ...u, active: activeSub(u.username) });
});

// ---------- تفعيل كود اشتراك ----------
app.post('/api/redeem', auth, (req, res) => {
  const { code } = req.body || {};
  const c = db.prepare('SELECT * FROM codes WHERE code = ?').get((code || '').trim().toUpperCase());
  if (!c) return res.status(404).json({ error: 'الكود غير موجود' });
  if (c.used_by) return res.status(400).json({ error: 'الكود مستخدم من قبل' });

  const now = Date.now();
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const base = (u.expires && u.expires > now) ? u.expires : now;      // يضيف على المتبقي
  const newExp = base + c.days * 24 * 60 * 60 * 1000;

  const tx = db.transaction(() => {
    db.prepare('UPDATE users SET expires = ? WHERE id = ?').run(newExp, u.id);
    db.prepare('UPDATE codes SET used_by = ?, used_at = ? WHERE id = ?').run(u.username, now, c.id);
  });
  tx();
  res.json({ ok: true, expires: newExp, added_days: c.days });
});

// ---------- التفريغ الصوتي (يتطلب اشتراك ساري) ----------
app.post('/api/transcribe', auth, upload.single('audio'), async (req, res) => {
  if (!activeSub(req.user.username))
    return res.status(402).json({ error: 'اشتراكك منتهي. فعّل كود للمتابعة.' });
  if (!req.file) return res.status(400).json({ error: 'ما وصل ملف صوتي' });

  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    // ما فيه مفتاح بعد — نرجّع رسالة واضحة بدل ما نكذب على المستخدم
    return res.status(503).json({ error: 'محرك التفريغ غير مفعّل بعد (أضف OPENAI_API_KEY).' });
  }
  try {
    const form = new FormData();
    form.append('file', new Blob([req.file.buffer]), 'audio.webm');
    form.append('model', 'whisper-1');
    form.append('language', 'ar');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: data?.error?.message || 'فشل التفريغ' });
    res.json({ text: data.text || '' });
  } catch (e) {
    res.status(500).json({ error: 'خطأ في التفريغ: ' + e.message });
  }
});

// ================= لوحة الأدمن =================
app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const rows = db.prepare('SELECT id, username, role, expires, created FROM users ORDER BY id DESC').all();
  res.json(rows.map(u => ({ ...u, active: activeSub(u.username) })));
});

app.post('/api/admin/users', auth, adminOnly, (req, res) => {
  const { username, password, days } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'اسم وكلمة مرور مطلوبين' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username))
    return res.status(400).json({ error: 'الاسم موجود' });
  const expires = days ? Date.now() + days * 86400000 : null;
  db.prepare('INSERT INTO users (username, password, role, expires, created) VALUES (?,?,?,?,?)')
    .run(username, bcrypt.hashSync(password, 10), 'user', expires, Date.now());
  res.json({ ok: true });
});

app.delete('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM users WHERE id = ? AND role != 'admin'").run(req.params.id);
  res.json({ ok: true });
});

// توليد أكواد اشتراك
app.post('/api/admin/codes', auth, adminOnly, (req, res) => {
  const { count = 1, days = 30 } = req.body || {};
  const n = Math.min(Math.max(parseInt(count) || 1, 1), 100);
  const out = [];
  const stmt = db.prepare('INSERT INTO codes (code, days, created) VALUES (?,?,?)');
  const tx = db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const code = 'SAMEA-' + crypto.randomBytes(3).toString('hex').toUpperCase()
                 + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      stmt.run(code, parseInt(days) || 30, Date.now());
      out.push(code);
    }
  });
  tx();
  res.json({ codes: out });
});

app.get('/api/admin/codes', auth, adminOnly, (req, res) => {
  res.json(db.prepare('SELECT * FROM codes ORDER BY id DESC LIMIT 200').all());
});

app.listen(PORT, () => console.log(`✅ سمع يعمل على المنفذ ${PORT}`));
