# 🚀 نشر "سمع" على الخادم (Ubuntu VPS)

الخطوات التالية تُنفَّذ داخل الخادم عبر SSH. نبدأ بـ IP الخادم مؤقتاً.

---

## 1) تثبيت Node.js (مرة واحدة)
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs git
node -v    # يفترض يطبع v22.x
```

## 2) سحب المشروع
```bash
cd /opt
git clone https://github.com/deaf6065/Deaf11.git samea
cd samea
npm install --omit=dev
```

## 3) إعداد المتغيرات السرية (.env)
> هنا يوضع مفتاح OpenAI — داخل الخادم فقط، ولا يُرفع على GitHub أبداً.

```bash
cat > /opt/samea/.env <<'EOF'
PORT=3000
ADMIN_USER=admin
ADMIN_PASS=ضع_كلمة_مرور_قوية_هنا
JWT_SECRET=الصق_هنا_نص_عشوائي_طويل
OPENAI_API_KEY=sk-ضع_مفتاحك_هنا
EOF
chmod 600 /opt/samea/.env
```
لتوليد JWT_SECRET عشوائي:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 4) تشغيله كخدمة دائمة (systemd)
تبقى شغّالة وتعيد التشغيل تلقائياً لو انطفأ الخادم.
```bash
cat > /etc/systemd/system/samea.service <<'EOF'
[Unit]
Description=Samea captions
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/samea
EnvironmentFile=/opt/samea/.env
ExecStart=/usr/bin/node server.js
Restart=always
User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now samea
systemctl status samea --no-pager
```

## 5) فتح المنفذ والدخول
```bash
ufw allow 3000/tcp   # إذا الجدار الناري مفعّل
```
افتح من المتصفح:  `http://IP-الخادم:3000`

ادخل بحساب الأدمن (ADMIN_USER / ADMIN_PASS)، ومن لوحة الأدمن:
- أضف مستخدمين، أو
- ولّد أكواد اشتراك ووزّعها.

---

## 🔄 تحديث المشروع لاحقاً
```bash
cd /opt/samea
git pull
npm install --omit=dev
systemctl restart samea
```

## 📜 مراقبة الأخطاء
```bash
journalctl -u samea -f
```

---

## لاحقاً: دومين + HTTPS (موصى به قبل الإطلاق الحقيقي)
المايكروفون في المتصفح يحتاج **HTTPS** على الجوال (يعمل على `http` فقط عبر localhost).
لذلك قبل أن يستخدمه أصدقاؤك من جوالهم، نربط دومين ونفعّل شهادة مجانية:
```bash
apt-get install -y nginx certbot python3-certbot-nginx
# ثم نضبط nginx يمرّر الطلبات إلى المنفذ 3000، ونصدر شهادة:
# certbot --nginx -d your-domain.com
```
> ملاحظة مهمة: على الآيفون، تسجيل الصوت من المتصفح **لا يعمل إلا عبر HTTPS**.
> أي اختبار من الجوال يحتاج دومين + شهادة. اختبار IP المؤقت يصلح من الكمبيوتر فقط.
