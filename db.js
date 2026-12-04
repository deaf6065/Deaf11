// قاعدة البيانات — SQLite (ملف واحد، ما يحتاج سيرفر قاعدة بيانات منفصل)
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';

const db = new Database('samea.db');
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  username  TEXT UNIQUE NOT NULL,
  password  TEXT NOT NULL,
  role      TEXT NOT NULL DEFAULT 'user',      -- 'admin' أو 'user'
  expires   INTEGER,                           -- وقت انتهاء الاشتراك (ms) أو NULL = دائم
  device    TEXT,                              -- بصمة الجهاز المربوط
  created    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS codes (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  code      TEXT UNIQUE NOT NULL,
  days      INTEGER NOT NULL,                  -- مدة الكود بالأيام
  used_by   TEXT,                              -- اسم المستخدم اللي فعّله
  used_at   INTEGER,
  created    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,                      -- اسم الإعداد (مثل TELNYX_API_KEY)
  value TEXT                                   -- قيمته
);
`);

// إنشاء حساب أدمن افتراضي أول مرة فقط
const adminName = process.env.ADMIN_USER || 'admin';
const adminPass = process.env.ADMIN_PASS || 'admin123';
const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(adminName);
if (!exists) {
  db.prepare('INSERT INTO users (username, password, role, created) VALUES (?,?,?,?)')
    .run(adminName, bcrypt.hashSync(adminPass, 10), 'admin', Date.now());
  console.log(`\n⚡ تم إنشاء حساب الأدمن:  المستخدم: ${adminName}  كلمة المرور: ${adminPass}`);
  console.log('   غيّر كلمة المرور فوراً بعد أول دخول!\n');
}

export default db;
