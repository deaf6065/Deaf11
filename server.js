// ===== سمع — سيرفر التسميات التوضيحية =====
// تسجيل دخول + لوحة أدمن + أكواد اشتراك + تفريغ صوتي عربي
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import { spawn } from 'child_process';
import { WebSocketServer, WebSocket } from 'ws';
import db from './db.js';

const app = express();
const PORT = process.env.PORT || 3000;
// مفتاح توقيع الجلسات: من .env إن وُجد، وإلا نحفظ مفتاحاً ثابتاً في قاعدة البيانات
// (حتى لا يخرج كل المستخدمين عند كل إعادة تشغيل للسيرفر).
const SECRET = process.env.JWT_SECRET || (() => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('JWT_SECRET');
  if (row && row.value) return row.value;
  const s = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('JWT_SECRET', s);
  return s;
})();
const upload = multer({ limits: { fileSize: 25 * 1024 * 1024 } }); // 25MB حد الملف الصوتي

app.use(express.json());
app.use(express.static('public'));

// ===== لوحة التحكم السرّية =====
// admin.html موجود خارج المجلد العام، فـ /admin.html ما يفتح لأحد.
// نقدّمها فقط على رابط سرّي /p/<ADMIN_SLUG> يعرفه الأدمن وحده.
const ADMIN_HTML = fs.readFileSync(new URL('./private/admin.html', import.meta.url), 'utf8');
app.get('/p/:slug', (req, res) => {
  if (req.params.slug !== adminSlug()) return res.status(404).type('text/plain').send('Not found');
  res.type('html').send(ADMIN_HTML);
});

// ===== إعدادات Telnyx (المكالمات) =====
// تُقرأ من قاعدة البيانات أولاً (من لوحة التحكم)، وإلا من متغيّرات البيئة (.env)
const PUBLIC_URL  = (process.env.PUBLIC_URL || 'https://samea.ipa-ahmad.com').replace(/\/$/, '');
function cfg(key) {
  try { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); if (r && r.value) return r.value; } catch {}
  return process.env[key] || '';
}
function setCfg(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// ===== مفاتيح Deepgram (محرك التفريغ) — إدارة متعددة مع تبديل تلقائي =====
// نخزّنها كمصفوفة JSON في جدول الإعدادات، وكل مفتاح: {id, key, note, dead, err}
function dgKeysRaw() {
  try { const r = JSON.parse(cfg('DEEPGRAM_KEYS') || '[]'); if (Array.isArray(r)) return r; } catch {}
  return [];
}
function dgKeysSave(arr) { setCfg('DEEPGRAM_KEYS', JSON.stringify(arr)); }
// المفاتيح الصالحة للاستخدام (غير المعطّلة)، وإلا نرجع لمفتاح .env كخيار أخير
function dgUsableKeys() {
  const arr = dgKeysRaw().filter(k => k && k.key && !k.dead)
    .map(k => ({ id: k.id, key: String(k.key).replace(/[^\x21-\x7e]/g, '') }))
    .filter(k => k.key);
  if (arr.length) return arr;
  const envKey = (process.env.DEEPGRAM_API_KEY || '').replace(/[^\x21-\x7e]/g, '');
  return envKey ? [{ id: 'env', key: envKey }] : [];
}
// نعلّم مفتاحاً بأنه منتهي (رصيد خلص / غير صالح) حتى يتخطّاه التبديل التلقائي
function dgMarkDead(id, err) {
  if (!id || id === 'env') return;
  const arr = dgKeysRaw();
  const k = arr.find(x => x && x.id === id);
  if (k) { k.dead = true; k.err = err; k.deadAt = Date.now(); dgKeysSave(arr); }
}
function dgNewId() { return Math.random().toString(36).slice(2, 10); }

// ===== باقات الاشتراك (روابط سلة) =====
function pkgsDefault() {
  return [
    { id: 'p1', price: 100, months: 3,  label: '3 شهور',    url: '' },
    { id: 'p2', price: 200, months: 6,  label: '6 شهور',    url: '' },
    { id: 'p3', price: 300, months: 12, label: 'سنة كاملة', url: '' },
  ];
}
function pkgsGet() {
  try { const r = JSON.parse(cfg('PACKAGES') || '[]'); if (Array.isArray(r) && r.length) return r; } catch {}
  return pkgsDefault();
}
function pkgsSave(arr) { setCfg('PACKAGES', JSON.stringify(arr)); }
const telnyxKey  = () => cfg('TELNYX_API_KEY').replace(/[^\x21-\x7e]/g, '');
const telnyxConn = () => cfg('TELNYX_CONNECTION_ID').trim();
const telnyxFrom = () => cfg('TELNYX_NUMBER').trim();
const callOwner = new Map();   // call_control_id -> username
const userCall  = new Map();   // username -> call_control_id
const callFeeds = new Map();   // username -> Set(ws)  (متصفحات المستخدم لعرض النص)

async function telnyx(path, body) {
  try {
    const r = await fetch('https://api.telnyx.com/v2' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + telnyxKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) console.error('Telnyx ' + path + ' -> ' + r.status + ' ' + JSON.stringify(data).slice(0, 300));
    return { ok: r.ok, status: r.status, data };
  } catch (e) { console.error('Telnyx fetch err', e.message); return { ok: false, status: 0, data: {} }; }
}
function pushFeed(username, obj) {
  const set = callFeeds.get(username);
  if (set) for (const ws of set) { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch {} }
}
function cleanupCall(ccid) {
  const u = callOwner.get(ccid);
  callOwner.delete(ccid);
  if (u) { userCall.delete(u); pushFeed(u, { status: 'ended' }); }
}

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
// هل الاشتراكات مُفعّلة؟ الافتراضي: مطفأة (وضع تجربة مجاني للجميع) حتى يشغّلها الأدمن
function subsEnforced() { return cfg('SUBS_ENFORCE') === '1'; }
// المفتاح الرئيسي: هل التطبيق شغّال للمستخدمين؟ الافتراضي: شغّال (إلا إذا أوقفه الأدمن)
function appEnabled() { return cfg('APP_OFF') !== '1'; }

// ===== الإصدار وإجبار التحديث =====
// أقل إصدار مسموح: أي تطبيق مثبّت أقدم منه يتوقف ويُطلب منه التحديث.
function minAppVersion()    { return cfg('MIN_APP_VERSION')    || '1.0'; }
function latestAppVersion() { return cfg('LATEST_APP_VERSION') || '1.0'; }
function updateUrl()        { return cfg('UPDATE_URL')         || 'https://ipa-ahmad.com'; }

// ===== الرابط السرّي للوحة التحكم =====
// يُولَّد عشوائياً أول مرة ويُحفظ. الأدمن يعرفه عبر /api/me أو من داخل اللوحة.
function adminSlug() {
  let s = cfg('ADMIN_SLUG');
  if (!s) { s = crypto.randomBytes(9).toString('base64url'); setCfg('ADMIN_SLUG', s); }
  return s;
}
function activeSub(username) {
  // الضيف (دخول بدون حساب من التطبيق): فعّال طالما الوضع مجاني
  if (typeof username === 'string' && username.startsWith('guest:')) return !subsEnforced();
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u) return false;                    // مستخدم غير موجود
  if (u.role === 'admin') return true;
  if (!subsEnforced()) return true;        // وضع التجربة المجاني: الكل مفتوح
  if (!u.expires) return false;            // ما عنده اشتراك
  return u.expires > Date.now();           // لسا ساري؟
}

// ===== رسالة الإيقاف (يعدّلها الأدمن: قريباً / إصلاح / تحديث) =====
function offTitle()   { return cfg('OFF_TITLE')   || 'التطبيق موقوف مؤقتاً'; }
function offMessage() { return cfg('OFF_MESSAGE') || 'نعتذر، التطبيق متوقف للصيانة حالياً. جرّب لاحقاً إن شاء الله 🙏'; }

// ===== دخول ضيف (بدون تسجيل) — للتطبيق المجاني من متجرنا (ipa-ahmad) =====
app.post('/api/guest', (req, res) => {
  const id = 'guest:' + crypto.randomBytes(6).toString('hex');
  const token = jwt.sign({ id, username: id, role: 'guest' }, SECRET, { expiresIn: '60d' });
  res.json({ token, role: 'guest', username: 'ضيف', active: activeSub(id) });
});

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
    // الرابط السرّي للوحة التحكم — يُرسَل للأدمن فقط ولا يظهر في أي ملف عام
    panel: u.role === 'admin' ? '/p/' + adminSlug() : undefined,
  });
});

// ---------- تسجيل ذاتي (حساب جديد) ----------
app.post('/api/register', (req, res) => {
  let { username, password } = req.body || {};
  username = (username || '').trim().toLowerCase();
  password = password || '';
  if (!/^[a-z0-9_.]{3,20}$/.test(username))
    return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرف إنجليزي أو أرقام فقط' });
  if (password.length < 4)
    return res.status(400).json({ error: 'كلمة المرور قصيرة (4 أحرف على الأقل)' });
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) return res.status(409).json({ error: 'اسم المستخدم مستخدم — اختر غيره' });
  // الحساب الجديد يبدأ بدون اشتراك فعّال (منتهي) حتى يشتري/يفعّل كود
  const info = db.prepare('INSERT INTO users (username, password, role, expires, created) VALUES (?,?,?,?,?)')
    .run(username, bcrypt.hashSync(password, 10), 'user', Date.now(), Date.now());
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  res.json({ token: sign(u), role: 'user', username: u.username, active: false });
});

// ---------- معلومات المستخدم الحالي ----------
app.get('/api/me', auth, (req, res) => {
  const common = {
    subs_enforced: subsEnforced(),
    app_enabled: appEnabled(),
    min_app_version: minAppVersion(),
    latest_app_version: latestAppVersion(),
    update_url: updateUrl(),
    off_title: offTitle(),
    off_message: offMessage(),
  };
  // الضيف: بدون صف في قاعدة البيانات
  if (req.user.role === 'guest') {
    return res.json({ username: 'ضيف', role: 'guest', expires: null, active: activeSub(req.user.username), ...common });
  }
  const u = db.prepare('SELECT username, role, expires FROM users WHERE id = ?').get(req.user.id);
  if (!u) return res.status(401).json({ error: 'الجلسة منتهية' });
  res.json({
    ...u,
    active: activeSub(u.username),
    ...common,
    // الرابط السرّي للوحة — للأدمن فقط
    panel: u.role === 'admin' ? '/p/' + adminSlug() : undefined,
  });
});
// إعداد عام للصفحة الرئيسية — هل نعرض الباقات؟ + معلومات الإصدار
app.get('/api/public/config', (req, res) => {
  res.json({
    subs_enforced: subsEnforced(),
    min_app_version: minAppVersion(),
    latest_app_version: latestAppVersion(),
    update_url: updateUrl(),
  });
});
// تشغيل/إطفاء الاشتراكات (الأدمن). مطفأة = الجميع يستخدم مجاناً
app.get('/api/admin/subs', auth, adminOnly, (req, res) => {
  res.json({ enforced: subsEnforced() });
});
app.post('/api/admin/subs', auth, adminOnly, (req, res) => {
  setCfg('SUBS_ENFORCE', req.body && req.body.enforced ? '1' : '0');
  res.json({ ok: true, enforced: subsEnforced() });
});

// المفتاح الرئيسي: تشغيل/إيقاف التطبيق لكل المستخدمين (الأدمن يبقى يشتغل دائماً)
app.get('/api/admin/appstate', auth, adminOnly, (req, res) => {
  res.json({ enabled: appEnabled() });
});
app.post('/api/admin/appstate', auth, adminOnly, (req, res) => {
  setCfg('APP_OFF', req.body && req.body.enabled ? '0' : '1');
  res.json({ ok: true, enabled: appEnabled() });
});

// رسالة الإيقاف (قريباً / تحت الإصلاح / تحديث) — يعدّلها الأدمن
app.get('/api/admin/offmsg', auth, adminOnly, (req, res) => {
  res.json({ title: offTitle(), message: offMessage() });
});
app.post('/api/admin/offmsg', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  if (typeof b.title === 'string')   setCfg('OFF_TITLE', b.title.trim().slice(0, 120));
  if (typeof b.message === 'string') setCfg('OFF_MESSAGE', b.message.trim().slice(0, 400));
  res.json({ ok: true, title: offTitle(), message: offMessage() });
});

// ===== إدارة الإصدار وإجبار التحديث (الأدمن) =====
const VER_RE = /^\d{1,3}(\.\d{1,3}){0,2}$/;   // صيغة مثل 1.0 أو 2.1.3
app.get('/api/admin/version', auth, adminOnly, (req, res) => {
  res.json({ min: minAppVersion(), latest: latestAppVersion(), update_url: updateUrl() });
});
app.post('/api/admin/version', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  if (typeof b.min === 'string'    && VER_RE.test(b.min.trim()))    setCfg('MIN_APP_VERSION', b.min.trim());
  if (typeof b.latest === 'string' && VER_RE.test(b.latest.trim())) setCfg('LATEST_APP_VERSION', b.latest.trim());
  if (typeof b.update_url === 'string') setCfg('UPDATE_URL', b.update_url.trim().slice(0, 300));
  res.json({ ok: true, min: minAppVersion(), latest: latestAppVersion(), update_url: updateUrl() });
});

// ===== تغيير كلمة مرور الأدمن من اللوحة =====
app.post('/api/admin/password', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!u || !bcrypt.compareSync(b.current || '', u.password))
    return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' });
  if (!b.new || String(b.new).length < 6)
    return res.status(400).json({ error: 'كلمة المرور الجديدة قصيرة (6 أحرف على الأقل)' });
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(bcrypt.hashSync(String(b.new), 10), u.id);
  res.json({ ok: true });
});

// ===== الرابط السرّي للوحة التحكم (الأدمن) =====
app.get('/api/admin/panel', auth, adminOnly, (req, res) => {
  res.json({ slug: adminSlug(), path: '/p/' + adminSlug() });
});
// تغيير الرابط السرّي: عشوائي، أو مخصّص إذا أرسل slug صالح
app.post('/api/admin/panel/rotate', auth, adminOnly, (req, res) => {
  const custom = req.body && typeof req.body.slug === 'string' ? req.body.slug.trim() : '';
  const slug = /^[A-Za-z0-9_-]{4,40}$/.test(custom) ? custom : crypto.randomBytes(9).toString('base64url');
  setCfg('ADMIN_SLUG', slug);
  res.json({ ok: true, slug, path: '/p/' + slug });
});

// ===== العبارات السريعة — لكل مستخدم، يعدّلها بنفسه =====
const DEFAULT_PHRASES = ['السلام عليكم', 'شكراً', 'من فضلك اكتب لي', 'أنا أصمّ، تكلم بوضوح', 'لحظة من فضلك', 'نعم', 'لا', 'أنا في الطريق', 'اتصل فيّ مكتوب لو سمحت'];
function userPhrases(username) {
  try { const r = JSON.parse(cfg('phrases:' + username) || 'null'); if (Array.isArray(r)) return r; } catch {}
  return DEFAULT_PHRASES.slice();
}
app.get('/api/phrases', auth, (req, res) => {
  res.json({ phrases: userPhrases(req.user.username) });
});
app.post('/api/phrases', auth, (req, res) => {
  let arr = (req.body && req.body.phrases) || [];
  if (!Array.isArray(arr)) return res.status(400).json({ error: 'صيغة غير صحيحة' });
  arr = arr.map(s => String(s == null ? '' : s).trim().slice(0, 120)).filter(Boolean).slice(0, 50);
  setCfg('phrases:' + req.user.username, JSON.stringify(arr));
  res.json({ ok: true, phrases: arr });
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
// (نقطة /api/transcribe الحقيقية معرّفة لاحقاً باستخدام Deepgram — نفس مفاتيح التفريغ)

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

// إعدادات المكالمات (Telnyx) — عرض الحالة (لا نرجّع المفتاح كاملاً)
app.get('/api/admin/settings', auth, adminOnly, (req, res) => {
  const key = telnyxKey();
  res.json({
    telnyx_api_key_set: !!key,
    telnyx_api_key_hint: key ? '•••• ' + key.slice(-4) : '',
    telnyx_connection_id: telnyxConn(),
    telnyx_number: telnyxFrom(),
  });
});

// حفظ إعدادات المكالمات (من لوحة التحكم)
app.post('/api/admin/settings', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  // المفتاح: نحفظه فقط لو أرسل قيمة جديدة غير فارغة (حتى لا نمسحه بالخطأ)
  if (typeof b.telnyx_api_key === 'string' && b.telnyx_api_key.trim())
    setCfg('TELNYX_API_KEY', b.telnyx_api_key.replace(/[^\x21-\x7e]/g, ''));
  if (typeof b.telnyx_connection_id === 'string')
    setCfg('TELNYX_CONNECTION_ID', b.telnyx_connection_id.trim());
  if (typeof b.telnyx_number === 'string') {
    let num = b.telnyx_number.replace(/[^\d+]/g, '');
    if (num && !num.startsWith('+')) num = '+' + num;
    setCfg('TELNYX_NUMBER', num);
  }
  res.json({ ok: true });
});

// اختبار إعدادات Telnyx (يتأكد أن المفتاح صالح)
app.get('/api/admin/telnyx-check', auth, adminOnly, async (req, res) => {
  if (!telnyxKey()) return res.json({ ok: false, msg: 'ما فيه مفتاح' });
  try {
    const r = await fetch('https://api.telnyx.com/v2/connections?page[size]=1', {
      headers: { Authorization: 'Bearer ' + telnyxKey() },
    });
    if (r.ok) return res.json({ ok: true, msg: 'المفتاح صالح ✅' });
    return res.json({ ok: false, msg: 'المفتاح غير صالح (' + r.status + ')' });
  } catch (e) { res.json({ ok: false, msg: 'تعذّر الاتصال بـ Telnyx' }); }
});

// ================= إدارة مفاتيح Deepgram من لوحة التحكم =================
// عرض قائمة المفاتيح (مُقنّعة — لا نرجّع المفتاح كاملاً)
app.get('/api/admin/deepgram', auth, adminOnly, (req, res) => {
  const arr = dgKeysRaw();
  const envKey = (process.env.DEEPGRAM_API_KEY || '').replace(/[^\x21-\x7e]/g, '');
  res.json({
    keys: arr.map(k => ({
      id: k.id,
      hint: k.key ? '•••• ' + String(k.key).slice(-4) : '',
      note: k.note || '',
      dead: !!k.dead,
      err: k.err || '',
    })),
    env_fallback: arr.filter(k => k && k.key && !k.dead).length === 0 && !!envKey,
  });
});

// إضافة مفتاح جديد (يُفحَص قبل الحفظ)
app.post('/api/admin/deepgram', auth, adminOnly, async (req, res) => {
  const raw = (req.body?.key || '').replace(/[^\x21-\x7e]/g, '');
  const note = (req.body?.note || '').toString().slice(0, 40);
  if (!raw) return res.status(400).json({ ok: false, msg: 'الصق المفتاح أولاً' });
  const arr = dgKeysRaw();
  if (arr.some(k => k.key === raw)) return res.json({ ok: false, msg: 'المفتاح موجود مسبقاً' });
  // اختبر صلاحية المفتاح عبر واجهة Deepgram
  let valid = null, vmsg = '';
  try {
    const r = await fetch('https://api.deepgram.com/v1/projects', { headers: { Authorization: 'Token ' + raw } });
    valid = r.ok; vmsg = r.ok ? 'صالح ✅' : ('غير صالح (' + r.status + ')');
  } catch { vmsg = 'تعذّر الفحص (حُفظ على أي حال)'; }
  arr.push({ id: dgNewId(), key: raw, note, dead: false, err: '', addedAt: Date.now() });
  dgKeysSave(arr);
  res.json({ ok: true, valid, msg: 'أُضيف المفتاح — ' + vmsg });
});

// حذف مفتاح
app.post('/api/admin/deepgram/delete', auth, adminOnly, (req, res) => {
  const id = (req.body?.id || '').toString();
  dgKeysSave(dgKeysRaw().filter(k => k.id !== id));
  res.json({ ok: true });
});

// إعادة تفعيل مفتاح مُعطّل (مثلاً بعد تعبئة رصيد)
app.post('/api/admin/deepgram/enable', auth, adminOnly, (req, res) => {
  const id = (req.body?.id || '').toString();
  const arr = dgKeysRaw();
  const k = arr.find(x => x.id === id);
  if (k) { k.dead = false; k.err = ''; dgKeysSave(arr); }
  res.json({ ok: true });
});

// ================= باقات الاشتراك (روابط سلة) =================
// للمستخدم: عرض الباقات في شاشة الاشتراك
app.get('/api/packages', auth, (req, res) => {
  res.json({ packages: pkgsGet().map(p => ({ id: p.id, price: p.price, months: p.months, label: p.label, url: p.url || '' })) });
});
// عام (بدون دخول): لعرض الباقات في الصفحة الرئيسية
app.get('/api/public/packages', (req, res) => {
  res.json({ packages: pkgsGet().map(p => ({ id: p.id, price: p.price, months: p.months, label: p.label, url: p.url || '' })) });
});

// ================= تحويل نص إلى صوت (MP3) — محرك Google المجاني =================
// نقسّم النص لمقاطع قصيرة (حد Google ~200 حرف) ونجمّع ملفات MP3
function ttsChunks(text, max) {
  const words = text.split(/\s+/).filter(Boolean);
  const out = []; let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > max) { if (cur) out.push(cur.trim()); cur = w.slice(0, max); }
    else cur = (cur ? cur + ' ' : '') + w;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length ? out : [text.slice(0, max)];
}
// أصوات عربية في Google Cloud TTS (WaveNet = واضح وطبيعي)
const TTS_VOICES = { male: 'ar-XA-Wavenet-B', female: 'ar-XA-Wavenet-A' };   // B/C ذكر، A/D أنثى
// (1) المحرك المدفوع المجاني-ضمن-حد: Google Cloud TTS — صوت واضح ويدعم اختيار ذكر/أنثى
async function ttsGoogleCloud(text) {
  const key = cfg('GOOGLE_TTS_KEY').replace(/[^\x21-\x7e]/g, '');
  if (!key) return null;   // ما فيه مفتاح → نرجع للمحرك المجاني
  const gender = cfg('TTS_GENDER') || 'male';
  const name = TTS_VOICES[gender] || TTS_VOICES.male;
  const r = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: { text },
      voice: { languageCode: 'ar-XA', name },
      audioConfig: { audioEncoding: 'MP3', speakingRate: 1.0 },
    }),
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('google tts ' + r.status + ' ' + t.slice(0, 120)); }
  const d = await r.json();
  if (!d.audioContent) throw new Error('google tts empty');
  return Buffer.from(d.audioContent, 'base64');
}
// (2) المحرك المجاني الاحتياطي: Google Translate (صوت ثابت، للرسائل القصيرة)
async function ttsFree(text) {
  const chunks = ttsChunks(text, 180);
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const buffers = [];
  for (const c of chunks) {
    const url = 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ar&q=' + encodeURIComponent(c);
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': 'https://translate.google.com/' } });
    if (!r.ok) throw new Error('tts status ' + r.status);
    buffers.push(Buffer.from(await r.arrayBuffer()));
  }
  return Buffer.concat(buffers);
}
// (3) تغليظ الصوت لإنتاج "صوت رجّال" مجاناً من نفس الصوت الواضح — عبر ffmpeg (خفض النبرة مع ثبات السرعة)
//     factor < 1 يخفّض النبرة (أغلظ/أقرب للرجّال). نفرض 24kHz أول عشان يشتغل مهما كان معدل الدخل.
function pitchDown(buf, factor = 0.82) {
  return new Promise((resolve, reject) => {
    const sr = 24000, low = Math.round(sr * factor), tempo = (1 / factor).toFixed(4);
    const af = `aresample=${sr},asetrate=${low},aresample=${sr},atempo=${tempo}`;
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-af', af, '-f', 'mp3', 'pipe:1']);
    const out = [], err = [];
    ff.stdout.on('data', d => out.push(d));
    ff.stderr.on('data', d => err.push(d));
    ff.on('error', reject);   // ffmpeg غير مُثبّت مثلاً
    ff.on('close', code => code === 0 && out.length
      ? resolve(Buffer.concat(out))
      : reject(new Error('ffmpeg ' + code + ' ' + Buffer.concat(err).toString().slice(0, 120))));
    ff.stdin.on('error', () => {});
    ff.stdin.write(buf); ff.stdin.end();
  });
}
app.get('/api/tts', auth, async (req, res) => {
  if (!appEnabled() && req.user.role !== 'admin') return res.status(503).json({ error: 'التطبيق موقوف مؤقتاً' });
  const text = (req.query.text || '').toString().trim().slice(0, 800);   // سقف للطول
  if (!text) return res.status(400).json({ error: 'لا يوجد نص' });
  const voice = (req.query.voice || '').toString() === 'male' ? 'male' : 'female';
  try {
    let out = null;
    try { out = await ttsGoogleCloud(text); }   // صوت واضح لو فيه مفتاح (اختياري)
    catch (e) { console.error('GoogleTTS fail → fallback:', e.message); }
    if (!out) out = await ttsFree(text);         // المحرك المجاني (صوت بنت فصحى واضح)
    if (!out || !out.length) throw new Error('empty');
    // زر "رجّال فصحى": نغلّظ نفس الصوت الواضح. لو ffmpeg غير موجود نرجع للصوت الأصلي بدل ما نفشل.
    if (voice === 'male' && !cfg('GOOGLE_TTS_KEY')) {
      const factor = Number(cfg('TTS_MALE_PITCH')) || 0.82;
      try { out = await pitchDown(out, factor); }
      catch (e) { console.error('pitch fail (keeping original):', e.message); }
    }
    res.set('Content-Type', 'audio/mpeg');
    res.set('Content-Disposition', 'inline; filename="samea.mp3"');
    res.send(out);
  } catch (e) {
    console.error('TTS error:', e.message);
    res.status(502).json({ error: 'تعذّر تحويل النص إلى صوت' });
  }
});

// اقتراحات ردود بسيطة بناءً على نص الرسالة الواردة
function replySuggestions(text) {
  const t = text || '';
  const out = [];
  if (/سلام/.test(t)) out.push('وعليكم السلام ورحمة الله');
  if (/كيف حالك|شخبار|اخبار|أخبار|عساك/.test(t)) out.push('بخير الحمدلله، وأنت؟');
  if (/شكر|مشكور|يعطيك العافية/.test(t)) out.push('العفو 🙏', 'الله يعافيك');
  if (/وين|أين|فين/.test(t)) out.push('أنا في البيت', 'أنا في الطريق');
  if (/متى|وقت|الساعة/.test(t)) out.push('بعد شوي', 'الحين');
  if (/\?|؟|هل |تبي|ودك|تقدر/.test(t)) out.push('إي أكيد', 'لا، آسف', 'أبشر');
  for (const b of ['تمام 👍', 'إن شاء الله', 'أبشر طال عمرك', 'اتصل فيّ مكتوب لو سمحت', 'أنا أصم، راسلني مكتوب']) {
    if (out.length >= 6) break; if (!out.includes(b)) out.push(b);
  }
  return out.slice(0, 6);
}
// تحويل ملف صوتي (رسالة واتساب من أبوك مثلاً) إلى نص — Deepgram المُسجّل المسبق، مع تبديل تلقائي للمفاتيح
app.post('/api/transcribe', auth, upload.single('audio'), async (req, res) => {
  if (!appEnabled() && req.user.role !== 'admin') return res.status(503).json({ error: 'التطبيق موقوف مؤقتاً' });
  if (req.user.role !== 'admin' && !activeSub(req.user.username))
    return res.status(403).json({ error: 'اشتراكك منتهي' });
  const buf = req.file && req.file.buffer;
  if (!buf || !buf.length) return res.status(400).json({ error: 'ما فيه ملف صوت' });
  const keys = dgUsableKeys();
  if (!keys.length) return res.status(503).json({ error: 'لا يوجد مفتاح صوتي مُفعّل' });
  const ctype = req.file.mimetype || 'application/octet-stream';
  const url = 'https://api.deepgram.com/v1/listen?model=nova-3&language=ar&smart_format=true&punctuate=true';
  let lastErr = '';
  for (const k of keys) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Token ' + k.key, 'Content-Type': ctype }, body: buf });
      if (r.status === 401 || r.status === 402 || r.status === 403) {
        dgMarkDead(k.id, r.status + ' مفتاح غير صالح/رصيد منتهي'); lastErr = 'مفتاح ' + r.status; continue;
      }
      if (!r.ok) { const tx = await r.text().catch(() => ''); lastErr = 'deepgram ' + r.status + ' ' + tx.slice(0, 80); continue; }
      const d = await r.json();
      const alt = d && d.results && d.results.channels && d.results.channels[0] && d.results.channels[0].alternatives && d.results.channels[0].alternatives[0];
      const text = ((alt && alt.transcript) || '').trim();
      return res.json({ text, suggestions: replySuggestions(text) });
    } catch (e) { lastErr = e.message; }
  }
  res.status(502).json({ error: 'تعذّر تحويل الصوت إلى نص' + (lastErr ? ' (' + lastErr + ')' : '') });
});

// إعدادات صوت واتساب (Google TTS) — للأدمن
app.get('/api/admin/tts', auth, adminOnly, (req, res) => {
  const k = cfg('GOOGLE_TTS_KEY').replace(/[^\x21-\x7e]/g, '');
  res.json({ key_set: !!k, key_hint: k ? '•••• ' + k.slice(-4) : '', gender: cfg('TTS_GENDER') || 'male' });
});
app.post('/api/admin/tts', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  if (typeof b.key === 'string' && b.key.trim()) setCfg('GOOGLE_TTS_KEY', b.key.replace(/[^\x21-\x7e]/g, ''));
  if (b.gender === 'male' || b.gender === 'female') setCfg('TTS_GENDER', b.gender);
  res.json({ ok: true });
});
// للأدمن: نفس البيانات للتحرير
app.get('/api/admin/packages', auth, adminOnly, (req, res) => {
  res.json({ packages: pkgsGet() });
});
// حفظ الباقات (السعر/المدة/الاسم/رابط سلة)
app.post('/api/admin/packages', auth, adminOnly, (req, res) => {
  const inc = Array.isArray(req.body?.packages) ? req.body.packages : [];
  const out = pkgsGet().map((p, i) => {
    const b = inc.find(x => x && x.id === p.id) || inc[i] || {};
    let url = (typeof b.url === 'string') ? b.url.trim().slice(0, 300) : (p.url || '');
    if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;   // نكمّل البروتوكول لو ناقص
    return {
      id: p.id,
      price: Math.max(0, parseInt(b.price) || p.price),
      months: Math.max(1, parseInt(b.months) || p.months),
      label: (typeof b.label === 'string' && b.label.trim()) ? b.label.trim().slice(0, 40) : p.label,
      url,
    };
  });
  pkgsSave(out);
  res.json({ ok: true });
});

// ================= المكالمات عبر Telnyx =================
// بدء مكالمة: السيرفر يتصل بالطرف الثاني، Telnyx يفرّغ الكلام ويرسله لنا
app.post('/api/call/start', auth, async (req, res) => {
  if (!activeSub(req.user.username)) return res.status(402).json({ error: 'اشتراكك منتهي. فعّل كود للمتابعة.' });
  if (!telnyxKey() || !telnyxConn() || !telnyxFrom())
    return res.status(503).json({ error: 'المكالمات غير مفعّلة بعد (أضف مفاتيح Telnyx من لوحة التحكم).' });
  let to = (req.body?.to || '').replace(/[^\d+]/g, '');
  if (!to) return res.status(400).json({ error: 'اكتب رقم صحيح' });
  if (!to.startsWith('+')) { to = to.startsWith('00') ? '+' + to.slice(2) : to.startsWith('0') ? '+966' + to.slice(1) : '+' + to; }
  // أنهِ أي مكالمة سابقة لنفس المستخدم
  const prev = userCall.get(req.user.username);
  if (prev) { telnyx(`/calls/${prev}/actions/hangup`, {}); cleanupCall(prev); }
  const r = await telnyx('/calls', {
    connection_id: telnyxConn(), to, from: telnyxFrom(),
    webhook_url: PUBLIC_URL + '/telnyx/webhook',
    timeout_secs: 30,
  });
  if (!r.ok) {
    const detail = r.data?.errors?.[0]?.detail || '';
    if (/outbound (voice )?profile/i.test(detail))
      return res.status(502).json({ error: 'إعداد Telnyx ناقص: اربط Outbound Voice Profile بتطبيق Call Control (قسم Outbound) وفعّل السعودية في الدول المسموحة.' });
    return res.status(502).json({ error: detail || 'فشل بدء المكالمة' });
  }
  const ccid = r.data?.data?.call_control_id;
  if (!ccid) return res.status(502).json({ error: 'ما رجّع Telnyx معرّف المكالمة' });
  callOwner.set(ccid, req.user.username);
  userCall.set(req.user.username, ccid);
  res.json({ ok: true, to });
});

// نطق رد داخل المكالمة (يُسمع للطرف الثاني)
app.post('/api/call/say', auth, async (req, res) => {
  const ccid = userCall.get(req.user.username);
  if (!ccid) return res.status(400).json({ error: 'ما فيه مكالمة شغّالة' });
  const text = (req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'اكتب شيئاً' });
  const r = await telnyx(`/calls/${ccid}/actions/speak`, {
    payload: text,
    voice: process.env.TELNYX_VOICE || 'female',
    language: process.env.TELNYX_TTS_LANG || 'arb',
  });
  if (!r.ok) return res.status(502).json({ error: 'فشل النطق' });
  res.json({ ok: true });
});

// إنهاء المكالمة
app.post('/api/call/hangup', auth, async (req, res) => {
  const ccid = userCall.get(req.user.username);
  if (ccid) { await telnyx(`/calls/${ccid}/actions/hangup`, {}); cleanupCall(ccid); }
  res.json({ ok: true });
});

// استقبال أحداث Telnyx (يجب ضبط رابط الـ webhook في لوحة Telnyx على هذا العنوان)
app.post('/telnyx/webhook', (req, res) => {
  res.sendStatus(200); // رد سريع مطلوب
  try {
    const ev = req.body?.data; if (!ev) return;
    const type = ev.event_type;
    const ccid = ev.payload?.call_control_id;
    if (type === 'call.answered') {
      // ابدأ التفريغ المباشر بالعربي
      telnyx(`/calls/${ccid}/actions/transcription_start`, {
        language: process.env.TELNYX_STT_LANG || 'ar',
        transcription_engine: process.env.TELNYX_STT_ENGINE || 'B',
        transcription_tracks: 'inbound',   // كلام الطرف الثاني فقط
      });
      const u = callOwner.get(ccid); if (u) pushFeed(u, { status: 'answered' });
    } else if (type === 'call.transcription') {
      const td = ev.payload?.transcription_data || {};
      const t = td.transcript;
      const u = callOwner.get(ccid);
      if (u && t) pushFeed(u, { text: t, final: td.is_final !== false });
    } else if (type === 'call.hangup') {
      cleanupCall(ccid);
    } else if (type === 'call.speak.ended') {
      // لا شيء
    }
  } catch (e) { console.error('telnyx webhook err', e.message); }
});

// ================= البث المباشر عبر Deepgram =================
// العميل يفتح WebSocket على /stream?token=... ، نتحقق من الاشتراك،
// ثم نمرّر الصوت إلى Deepgram ونرجّع النص لحظياً.
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });        // التسميات (صوت الجوال)
const wssCall = new WebSocketServer({ noServer: true });    // عرض نص المكالمة
// توجيه ترقية WebSocket حسب المسار
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
  if (pathname === '/stream') wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  else if (pathname === '/callfeed') wssCall.handleUpgrade(req, socket, head, ws => wssCall.emit('connection', ws, req));
  else socket.destroy();
});
// متصفح المستخدم يفتح /callfeed لاستقبال نص المكالمة لحظياً
wssCall.on('connection', (client, req) => {
  let user;
  try { user = jwt.verify(new URL(req.url, 'http://x').searchParams.get('token') || '', SECRET); }
  catch { return client.close(); }
  const uname = user.username;
  if (!callFeeds.has(uname)) callFeeds.set(uname, new Set());
  callFeeds.get(uname).add(client);
  client.on('close', () => { const s = callFeeds.get(uname); if (s) { s.delete(client); if (!s.size) callFeeds.delete(uname); } });
});

wss.on('connection', (client, req) => {
  // تحقّق من الجلسة والاشتراك
  let user;
  try {
    const url = new URL(req.url, 'http://x');
    user = jwt.verify(url.searchParams.get('token') || '', SECRET);
  } catch {
    client.send(JSON.stringify({ error: 'الجلسة منتهية' }));
    return client.close();
  }
  if (!appEnabled() && user.role !== 'admin') {
    client.send(JSON.stringify({ error: 'التطبيق موقوف مؤقتاً' }));
    return client.close();
  }
  if (!activeSub(user.username)) {
    client.send(JSON.stringify({ error: 'اشتراكك منتهي' }));
    return client.close();
  }
  // مفاتيح Deepgram مع تبديل تلقائي عند انتهاء الرصيد أو بطلان المفتاح
  const keys = dgUsableKeys();
  if (!keys.length) {
    client.send(JSON.stringify({ error: 'محرك التفريغ غير مفعّل (أضف مفتاح Deepgram من لوحة التحكم).' }));
    return client.close();
  }

  // اتصال بـ Deepgram للبث المباشر — صوت خام PCM 16kHz (nova-3 يدعم العربي والإنجليزي)
  let lang = 'ar';
  try { lang = new URL(req.url, 'http://x').searchParams.get('lang') === 'en' ? 'en' : 'ar'; } catch {}
  const dgUrl = 'wss://api.deepgram.com/v1/listen?'
    + `model=nova-3&language=${lang}&interim_results=true`
    + '&smart_format=true&punctuate=true&diarize=true'   // diarize = تفريق المتكلمين
    + '&endpointing=800&utterance_end_ms=1200&no_delay=true'   // تدفّق متواصل بدون تقطيع
    + '&encoding=linear16&sample_rate=16000&channels=1';

  let dg = null;
  let dgOpen = false;
  let attempt = 0;        // أي مفتاح نجرّبه الآن
  let bytesIn = 0;        // كم بايت صوت وصلنا من المتصفح
  let bytesToDg = 0;      // كم بايت أرسلنا إلى Deepgram
  let dgMsgs = 0;         // كم رسالة رجّعها Deepgram
  const queue = [];
  const seenSpeakers = new Set();   // أرقام المتحدثين اللي ظهروا (نعرف هل فيه أكثر من شخص)
  let lastSpeaker = null;           // آخر متحدث مثبّت (حتى لا نكرّر اسمه)
  // كل 8 ثوانٍ نرسل نبضة إبقاء حتى لا يغلق Deepgram الاتصال عند الصمت
  const keepAlive = setInterval(() => {
    if (dgOpen && dg && dg.readyState === 1) dg.send(JSON.stringify({ type: 'KeepAlive' }));
  }, 8000);

  function connectDg() {
    if (attempt >= keys.length) {   // جرّبنا كل المفاتيح وكلها منتهية
      clearInterval(keepAlive);
      try { client.send(JSON.stringify({ error: 'كل مفاتيح التفريغ منتهية — أضف أو جدّد مفتاحاً من لوحة التحكم' })); } catch {}
      try { client.close(); } catch {}
      return;
    }
    const curKey = keys[attempt];
    dgOpen = false;
    dg = new WebSocket(dgUrl, { headers: { Authorization: 'Token ' + curKey.key } });

    dg.on('open', () => {
      dgOpen = true;
      console.log(`DG open ✓ key#${attempt + 1}/${keys.length} queued=${queue.length}`);
      queue.forEach(b => { dg.send(b); bytesToDg += b.length || 0; });
      queue.length = 0;
    });

    dg.on('message', (data) => {
      dgMsgs++;
      try {
        const msg = JSON.parse(data.toString());
        // سجّل أي رسالة ليست نصاً (Metadata / Error / UtteranceEnd) لمعرفة السبب
        if (msg.type && msg.type !== 'Results') console.log('DG msg type=' + msg.type + ' ' + JSON.stringify(msg).slice(0, 300));
        const alt = msg.channel?.alternatives?.[0];
        if (alt && alt.transcript) {
          const isFinal = msg.is_final === true;
          const words = alt.words || [];
          // نتيجة مثبّتة مع معلومات متحدثين → نرسلها مقسّمة حسب المتحدث (لعرض المحادثة)
          if (isFinal && words.length && words[0].speaker !== undefined) {
            let parts = [], curS = words[0].speaker, buf = [];
            for (const w of words) {
              seenSpeakers.add(w.speaker);
              if (w.speaker !== curS) { parts.push({ speaker: curS, text: buf.join(' ') }); buf = []; curS = w.speaker; }
              buf.push(w.punctuated_word || w.word);
            }
            parts.push({ speaker: curS, text: buf.join(' ') });
            client.send(JSON.stringify({ final: true, segments: parts, speakers: seenSpeakers.size }));
          } else {
            // نتيجة مؤقتة (أو بدون معلومات متحدث) — نص مباشر + رقم المتحدث إن وُجد
            const sp = words[0] && words[0].speaker;
            client.send(JSON.stringify({ final: isFinal, text: alt.transcript, speaker: sp, speakers: seenSpeakers.size }));
          }
        }
      } catch {}
    });

    // لو رفض Deepgram الاتصال (مفتاح غلط/رصيد منتهي) نعلّمه وننتقل للتالي تلقائياً
    dg.on('unexpected-response', (reqo, resp) => {
      let body = '';
      resp.on('data', d => body += d.toString());
      resp.on('end', () => {
        const sc = resp.statusCode;
        console.error(`Deepgram rejected key#${attempt + 1}:`, sc, body.slice(0, 200));
        if (sc === 401 || sc === 402 || sc === 403) {
          dgMarkDead(curKey.id, sc === 402 ? '402 رصيد منتهي' : sc + ' مفتاح غير صالح');
          attempt++;
          try { dg.removeAllListeners(); dg.close(); } catch {}
          connectDg();    // ← التبديل التلقائي للمفتاح التالي
        } else {
          clearInterval(keepAlive);
          try { client.send(JSON.stringify({ error: 'محرك التفريغ رفض الاتصال (' + sc + ')' })); } catch {}
          try { client.close(); } catch {}
        }
      });
    });

    dg.on('error', (e) => { console.error('Deepgram error:', e.message); });
    dg.on('close', (code, reason) => {
      console.error(`Deepgram closed key#${attempt + 1}: ${code} reason="${reason.toString()}" | صوت=${bytesIn} أرسلنا=${bytesToDg} رسائل=${dgMsgs}`);
    });
  }

  connectDg();

  // صوت من المتصفح -> Deepgram
  client.on('message', (chunk) => {
    const len = chunk.length || 0;
    bytesIn += len;
    if (dgOpen && dg && dg.readyState === 1) { dg.send(chunk); bytesToDg += len; }
    else queue.push(chunk);   // نخزّن الصوت ريثما يفتح اتصال أحد المفاتيح
  });
  client.on('close', () => {
    console.log(`Client closed | صوت=${bytesIn} أرسلنا=${bytesToDg} رسائل=${dgMsgs}`);
    clearInterval(keepAlive);
    try { dg && dg.close(); } catch {}
  });
});

server.listen(PORT, () => console.log(`✅ سمع يعمل على المنفذ ${PORT}`));
