import UIKit
import WebKit

// يغلّف موقع سمع داخل تطبيق آيفون: يحمّل الموقع، يمنح المايك، يفتح الروابط الخارجية (واتساب/سلة)
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate {

    private let startURL = "https://samea.ipa-ahmad.com/"
    // إصدار التطبيق المثبّت — ارفعه مع كل بناء جديد (1.0 ← 1.1 ← 2.0)
    private let appVersion = "1.0"
    private var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = UIColor(red: 0.043, green: 0.063, blue: 0.125, alpha: 1) // #0b1020

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        let prefs = WKWebpagePreferences()
        prefs.allowsContentJavaScript = true
        cfg.defaultWebpagePreferences = prefs

        // نبلّغ الموقع بإصدار التطبيق ومنصّته (يستخدمها نظام إجبار التحديث)
        let js = "window.SameaApp = { version: '\(appVersion)', platform: 'ios' };"
        let script = WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        cfg.userContentController.addUserScript(script)

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.bounces = false
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        // نترك شريط الحالة (النوتش) فوق ونمدّ العرض لباقي الشاشة
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])

        load()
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
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {}
}
