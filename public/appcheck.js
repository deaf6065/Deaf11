// حارس عام: لو الأدمن أوقف التطبيق، نعرض شاشة «موقوف» لكل المستخدمين (ما عدا الأدمن)
(function () {
  var token = localStorage.getItem('token');
  if (!token) return;   // صفحات الدخول تتكفّل بنفسها
  fetch('/api/me', { headers: { 'Authorization': 'Bearer ' + token } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return;
      if (d.app_enabled === false && d.role !== 'admin') showStopped();
    })
    .catch(function () {});

  function showStopped() {
    var o = document.createElement('div');
    o.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b1020;color:#e8ecf5;' +
      'display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;' +
      'font-family:-apple-system,"SF Arabic","Segoe UI",system-ui,sans-serif';
    o.innerHTML = '<div><div style="font-size:64px">🛠️</div>' +
      '<h2 style="margin:18px 0 10px;font-size:24px">التطبيق موقوف مؤقتاً</h2>' +
      '<p style="color:#8a93a8;font-size:16px;line-height:1.9">نعتذر، التطبيق متوقف للصيانة حالياً.<br>جرّب لاحقاً إن شاء الله 🙏</p></div>';
    (document.body || document.documentElement).appendChild(o);
  }
})();
