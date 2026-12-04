# سمع — غلاف تطبيق iOS (WKWebView)

ملفات Swift تغلّف موقع سمع (samea.ipa-ahmad.com) داخل تطبيق آيفون.

## كيف تبنيه
ارفع محتويات مجلد `Samea/` كملف ZIP في لوحة **ipa-ahmad.com** (رفع مشروع Xcode / ZIP).
الأداة تولّد مشروع Xcode تلقائياً وتبني IPA.

## وش يسوّي
- يحمّل `https://samea.ipa-ahmad.com/`
- يمنح إذن المايك (ميزة التسميات)
- يفتح روابط واتساب/سلة خارجياً
- الوضع الداكن + دعم النوتش

لتغيير رابط البداية: عدّل `startURL` في `WebViewController.swift`.
