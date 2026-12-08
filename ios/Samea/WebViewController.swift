import UIKit
import WebKit
import AVFoundation

// يغلّف موقع سمع داخل تطبيق آيفون: يحمّل الموقع، يمنح المايك، يفتح الروابط الخارجية (واتساب/سلة)
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {

    private let startURL = "https://samea.ipa-ahmad.com/"
    // إصدار التطبيق المثبّت — ارفعه مع كل بناء جديد (1.0 ← 1.1 ← 2.0)
    private let appVersion = "1.1"
    private var webView: WKWebView!
    private let synthesizer = AVSpeechSynthesizer()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        let prefs = WKWebpagePreferences()
        prefs.allowsContentJavaScript = true
        cfg.defaultWebpagePreferences = prefs

        // نبلّغ الموقع بإصدار التطبيق ومنصّته (يستخدمها نظام إجبار التحديث)
        let js = "window.SameaApp = { version: '\(appVersion)', platform: 'ios', nativeSpeech: true };"
        let script = WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        cfg.userContentController.addUserScript(script)
        cfg.userContentController.add(self, name: "samea")

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        // الصفحة تعالج المناطق الآمنة بنفسها (env(safe-area-inset-*)) فنمدّها لكامل الشاشة
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])

        keepAudioSessionAlive()
        load()
    }

    // يبقي جلسة الصوت فعّالة ليستمر الاستماع أثناء المكالمة العادية وعند الخروج من التطبيق
    private func keepAudioSessionAlive() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .default,
                                 options: [.allowBluetooth, .defaultToSpeaker, .mixWithOthers])
        try? session.setActive(true)
    }

    // جسر الويب ← التطبيق: نطق الرد داخل المكالمة (مثل «النطق المباشر» في iOS)
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == "samea", let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        switch action {
        case "speakToCall":
            if let text = body["text"] as? String, !text.isEmpty {
                speak(text, lang: body["lang"] as? String ?? "ar-SA", intoCall: body["call"] as? Bool ?? true)
            }
        case "stopSpeaking":
            synthesizer.stopSpeaking(at: .immediate)
        default: break
        }
    }

    private func speak(_ text: String, lang: String, intoCall: Bool) {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .default,
                                 options: [.allowBluetooth, .defaultToSpeaker, .mixWithOthers])
        try? session.setActive(true)

        synthesizer.stopSpeaking(at: .immediate)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: lang)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 0.95
        if #available(iOS 18.2, *) {
            // يرسل الصوت إلى الطرف الآخر في المكالمة (يتطلب تفعيله من إعدادات الآيفون)
            synthesizer.mixToTelephonyUplink = intoCall
        }
        synthesizer.speak(utterance)
    }

    private func load() {
        if let url = URL(string: startURL) {
            webView.load(URLRequest(url: url))
        }
    }

    // منح إذن المايك/الكاميرا لصفحة الويب (ميزة التسميات تحتاج المايك) — iOS 15+
    func webView(_ webView: WKWebView,
                 requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.grant)
    }

    // الروابط اللي تفتح نافذة جديدة (واتساب wa.me / سلة) نفتحها خارج التطبيق
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            UIApplication.shared.open(url)
        }
        return nil
    }

    // روابط whatsapp:// و tel:// و mailto:// تُفتح بتطبيقاتها
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(),
           ["whatsapp", "tel", "mailto", "sms"].contains(scheme) {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // لو انقطع النت نحاول نعيد التحميل بسيطاً
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        retryLoad()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        retryLoad()
    }

    private func retryLoad() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.load() }
    }
}
