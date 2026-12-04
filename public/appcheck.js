// حارس عام لكل الصفحات:
//  1) لو الأدمن أوقف التطبيق  → شاشة «موقوف مؤقتاً».
//  2) لو إصدار التطبيق المثبّت أقدم من المطلوب → شاشة «حدّث التطبيق».
// الأدمن مستثنى دائماً. مستخدم المتصفح (بدون تطبيق مثبّت) لا يُجبر على التحديث
// لأن الموقع يحمّل أحدث نسخة دائماً.
(function () {
  var token = localStorage.getItem('token');
  if (!token) return;   // صفحات الدخول تتكفّل بنفسها
  fetch('/api/me', { headers: { 'Authorization': 'Bearer ' + token } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return;
      if (d.role === 'admin') return;                       // الأدمن ما يتأثر
      if (d.app_enabled === false) return showStopped(d.off_title, d.off_message);   // المفتاح الرئيسي

      // إجبار التحديث — فقط للتطبيق المثبّت الذي يبلّغ عن إصداره
      var app = window.SameaApp;
      if (app && app.version && d.min_app_version &&
          cmpVer(app.version, d.min_app_version) < 0) {
        showUpdate(d.latest_app_version, d.update_url);
      }
    })
    .catch(function () {});

  // مقارنة إصدارات مثل 1.0 / 1.1 / 2.0  (سالب = أقدم)
  function cmpVer(a, b) {
    var x = String(a).split('.'), y = String(b).split('.');
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var n = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
      if (n) return n;
    }
    return 0;
  }

  function overlay(html) {
    var o = document.createElement('div');
    o.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#07080d;color:#f5f6fa;' +
      'display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;' +
      'font-family:-apple-system,"SF Arabic","Segoe UI",system-ui,sans-serif';
    o.innerHTML = html;
    (document.body || document.documentElement).appendChild(o);
  }

  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
  function showStopped(title, msg) {
    var t = title || 'التطبيق موقوف مؤقتاً';
    var m = msg || 'نعتذر، التطبيق متوقف للصيانة حالياً. جرّب لاحقاً إن شاء الله 🙏';
    overlay('<div style="max-width:360px"><div style="font-size:64px">🛠️</div>' +
      '<h2 style="margin:18px 0 10px;font-size:24px">' + esc(t) + '</h2>' +
      '<p style="color:#8b8b92;font-size:16px;line-height:1.9">' + esc(m).replace(/\n/g,'<br>') + '</p></div>');
  }

  function showUpdate(latest, url) {
    var link = (url && /^https?:\/\//.test(url)) ? url : 'https://ipa-ahmad.com';
    overlay('<div style="max-width:340px">' +
      '<div style="font-size:64px">🚀</div>' +
      '<h2 style="margin:18px 0 10px;font-size:24px">يتوفّر تحديث جديد</h2>' +
      '<p style="color:#7c818e;font-size:16px;line-height:1.9">نسختك قديمة وما تشتغل بعد الآن.<br>حدّث للإصدار <b style="color:#f5f6fa">' + (latest || '') + '</b> عشان تكمّل استخدام سمع.</p>' +
      '<a href="' + link + '" style="display:inline-block;margin-top:18px;background:#0a84ff;color:#fff;' +
      'padding:14px 28px;border-radius:16px;text-decoration:none;font-size:17px;font-weight:700">⬇️ حدّث الآن</a>' +
      '</div>');
  }
})();
