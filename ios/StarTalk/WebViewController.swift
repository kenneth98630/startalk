import AVKit
import UIKit
import WebKit

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?
    init(target: WKScriptMessageHandler) {
        self.target = target
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class WebViewController: UIViewController {
    private static let serverUrlStorageKey = "startalk_custom_server_url"
    private static let themeStorageKey = "startalk_last_theme"
    private static let bridgeName = "starTalk"

    private let audioManager = AudioSessionManager()
    private let nativeVoice = NativeAgoraVoiceManager()
    private let routePickerView = AVRoutePickerView(frame: .zero)
    private var webView: WKWebView!
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    private var currentTheme: String = {
        if let saved = UserDefaults.standard.string(forKey: WebViewController.themeStorageKey),
           saved == "dark" || saved == "light" {
            return saved
        }
        return UITraitCollection.current.userInterfaceStyle == .dark ? "dark" : "light"
    }()
    private var keepAwakeRequested = false
    private var nativeVoiceActive = false
    private var pendingReloadAfterTermination = false
    private var recentTerminationTimes: [TimeInterval] = []
    private var slowLoadWork: DispatchWorkItem?

    // Initial loading indicator (prevents blank screen on slow networks)
    private let loadingContainer = UIView()
    private let loadingSpinner = UIActivityIndicatorView(style: .medium)
    private let loadingLabel = UILabel()
    private let loadingSlowBtn = UIButton(type: .system)

    // Offline / load-error overlay UI
    private let errorOverlay = UIView()
    private let errorCard = UIView()
    private let errorTitleLabel = UILabel()
    private let errorDetailLabel = UILabel()
    private let retryButton = UIButton(type: .system)
    private let serverButton = UIButton(type: .system)

    // Launch server-URL prompt overlay (shown on every launch when no server URL is baked into Info.plist)
    private let serverGateOverlay = UIView()
    private let serverGateCard = UIView()
    private let serverGateTitleLabel = UILabel()
    private let serverGateSubLabel = UILabel()
    private let serverGateField = UITextField()
    private let serverGateErrLabel = UILabel()
    private let serverGateConnectBtn = UIButton(type: .system)

    private var sessionServerUrl: URL?

    private var defaultServerUrlString: String {
        (Bundle.main.object(forInfoDictionaryKey: "STARTALK_SERVER_URL") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var bundledServerUrl: URL? {
        Self.validatedServerUrl(defaultServerUrlString)
    }

    private var activeServerUrl: URL? {
        sessionServerUrl ?? bundledServerUrl
    }

    private var trustedHost: String {
        activeServerUrl?.host?.lowercased() ?? ""
    }

    private var appVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "2.0.4"
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        currentTheme == "dark" ? .lightContent : .darkContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        applyNativeThemeColors()
        setupWebView()
        setupRoutePicker()
        setupLoadingOverlay()
        setupErrorOverlay()
        setupServerGateOverlay()
        setupLifecycleObservers()
        setupCustomServerGesture()
        if let baked = bundledServerUrl {
            loadTargetUrl(baked)
        } else {
            showServerGateOverlay()
        }
    }

    deinit {
        slowLoadWork?.cancel()
        nativeVoice.leave()
        NotificationCenter.default.removeObserver(self)
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.bridgeName)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        URLCache.shared.removeAllCachedResponses()
    }

    private func setupWebView() {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let controller = WKUserContentController()
        controller.add(WeakScriptMessageHandler(target: self), name: Self.bridgeName)
        controller.addUserScript(WKUserScript(
            source: makeBridgeScript(appVersion: appVersion),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.userContentController = controller

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = false
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.maximumZoomScale = 1.0
        wv.scrollView.minimumZoomScale = 1.0
        wv.scrollView.pinchGestureRecognizer?.isEnabled = false
        wv.scrollView.delegate = self

        view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: view.topAnchor),
            wv.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            wv.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        self.webView = wv
    }

    private func setupLifecycleObservers() {
        audioManager.onInterruptionBegan = { [weak self] in
            self?.nativeVoice.handleInterruptionBegan()
        }
        audioManager.onResumeNeeded = { [weak self] in
            self?.nativeVoice.reactivateSessionIfNeeded()
            self?.dispatchAudioResumeToWeb()
        }
        audioManager.onMediaServicesReset = { [weak self] in
            self?.nativeVoice.handleMediaServicesReset()
            self?.dispatchAudioResumeToWeb()
        }
        nativeVoice.onEvent = { [weak self] payload in
            self?.dispatchNativeVoiceEventToWeb(payload)
        }
        nativeVoice.onDevicesChanged = { [weak self] payload in
            self?.dispatchNativeAudioDevicesToWeb(payload)
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
    }

    @objc private func handleWillResignActive() {
        UIApplication.shared.isIdleTimerDisabled = false
    }

    @objc private func handleDidEnterBackground() {
        nativeVoice.setAppInForeground(false)
    }

    @objc private func handleWillEnterForeground() {
        nativeVoice.setAppInForeground(true)
        nativeVoice.reactivateSessionIfNeeded()
        if pendingReloadAfterTermination {
            pendingReloadAfterTermination = false
            recoverFromWebContentTermination()
        }
    }

    @objc private func handleDidBecomeActive() {
        UIApplication.shared.isIdleTimerDisabled = keepAwakeRequested
        nativeVoice.reactivateSessionIfNeeded()
        if keepAwakeRequested {
            dispatchAudioResumeToWeb()
        }
    }

    private func dispatchAudioResumeToWeb() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('tide:ios-audio-resume'));", completionHandler: nil)
    }

    private func setupRoutePicker() {
        routePickerView.isHidden = true
        routePickerView.prioritizesVideoDevices = false
        view.addSubview(routePickerView)
    }

    private func openSystemAudioRoutePicker() {
        for sub in routePickerView.subviews {
            if let btn = sub as? UIButton {
                btn.sendActions(for: .touchUpInside)
                return
            }
        }
    }

    private func dispatchNativeVoiceEventToWeb(_ payload: [String: Any]) {
        if let type = payload["type"] as? String,
           type == "left" || type == "error" || type == "connection-lost" {
            if !nativeVoice.isActiveInChannel {
                nativeVoiceActive = false
            }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tide:native-voice', { detail: \(json) }));", completionHandler: nil)
    }

    private func dispatchNativeAudioDevicesToWeb(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tide:native-audio-devices', { detail: \(json) }));", completionHandler: nil)
    }

    private func setupCustomServerGesture() {
        let tap = UITapGestureRecognizer(target: self, action: #selector(promptCustomServerUrl))
        tap.numberOfTouchesRequired = 3
        tap.numberOfTapsRequired = 2
        tap.delaysTouchesBegan = false
        tap.delaysTouchesEnded = false
        tap.cancelsTouchesInView = false
        tap.delegate = self
        view.addGestureRecognizer(tap)
    }

    private func loadActiveServer() {
        guard let url = activeServerUrl else {
            showServerGateOverlay()
            return
        }
        serverGateOverlay.isHidden = true
        loadTargetUrl(url)
    }

    private func showServerGateOverlay() {
        slowLoadWork?.cancel()
        loadingSpinner.stopAnimating()
        loadingContainer.isHidden = true
        errorOverlay.isHidden = true
        serverGateErrLabel.isHidden = true
        let saved = UserDefaults.standard.string(forKey: Self.serverUrlStorageKey) ?? ""
        serverGateField.text = sessionServerUrl?.absoluteString ?? saved
        serverGateOverlay.isHidden = false
        view.bringSubviewToFront(serverGateOverlay)
    }

    private func resetSessionStateForNavigation() {
        if nativeVoiceActive || nativeVoice.isActiveInChannel {
            nativeVoice.leave()
        }
        nativeVoiceActive = false
        keepAwakeRequested = false
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func loadTargetUrl(_ url: URL) {
        resetSessionStateForNavigation()
        errorOverlay.isHidden = true
        loadingContainer.alpha = 1
        loadingContainer.isHidden = false
        loadingSlowBtn.isHidden = true
        loadingSpinner.startAnimating()
        slowLoadWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, !self.loadingContainer.isHidden else { return }
            self.loadingSlowBtn.isHidden = false
        }
        slowLoadWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 5.0, execute: work)
        let req = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 20)
        webView.load(req)
    }

    private func hideLoadingOverlaySmooth() {
        slowLoadWork?.cancel()
        slowLoadWork = nil
        loadingSpinner.stopAnimating()
        guard !loadingContainer.isHidden else { return }
        UIView.animate(withDuration: 0.18, animations: {
            self.loadingContainer.alpha = 0
        }, completion: { _ in
            self.loadingContainer.isHidden = true
            self.loadingContainer.alpha = 1
            self.loadingSlowBtn.isHidden = true
        })
    }

    private func recoverFromWebContentTermination() {
        let now = Date().timeIntervalSinceReferenceDate
        recentTerminationTimes = recentTerminationTimes.filter { now - $0 < 15.0 }
        recentTerminationTimes.append(now)
        if recentTerminationTimes.count > 2 {
            slowLoadWork?.cancel()
            loadingSpinner.stopAnimating()
            loadingContainer.isHidden = true
            errorDetailLabel.text = "頁面多次異常重載，請點擊重新載入。"
            errorOverlay.isHidden = false
            view.bringSubviewToFront(errorOverlay)
            return
        }
        if let cur = webView.url, cur.host?.lowercased() == trustedHost {
            loadTargetUrl(cur)
        } else {
            loadActiveServer()
        }
    }

    private func applyNativeThemeColors() {
        let isDark = currentTheme == "dark"
        let bg = isDark
            ? UIColor(red: 21.0 / 255.0, green: 22.0 / 255.0, blue: 25.0 / 255.0, alpha: 1.0) // #151619
            : UIColor(red: 250.0 / 255.0, green: 252.0 / 255.0, blue: 255.0 / 255.0, alpha: 1.0) // #FAFCFF
        view.backgroundColor = bg
        webView?.backgroundColor = bg
        webView?.scrollView.backgroundColor = bg

        errorOverlay.backgroundColor = bg
        errorCard.backgroundColor = isDark
            ? UIColor(red: 30.0 / 255.0, green: 32.0 / 255.0, blue: 38.0 / 255.0, alpha: 1.0)
            : UIColor.white
        errorCard.layer.borderColor = (isDark
            ? UIColor.white.withAlphaComponent(0.12)
            : UIColor.black.withAlphaComponent(0.08)).cgColor
        errorTitleLabel.textColor = isDark ? .white : UIColor(red: 20.0 / 255.0, green: 24.0 / 255.0, blue: 38.0 / 255.0, alpha: 1.0)
        errorDetailLabel.textColor = isDark
            ? UIColor.white.withAlphaComponent(0.72)
            : UIColor.black.withAlphaComponent(0.62)
        loadingContainer.backgroundColor = bg
        loadingSpinner.color = isDark ? .white : UIColor(red: 90.0 / 255.0, green: 96.0 / 255.0, blue: 120.0 / 255.0, alpha: 1.0)
        loadingLabel.textColor = errorDetailLabel.textColor
        serverGateOverlay.backgroundColor = bg
        serverGateCard.backgroundColor = errorCard.backgroundColor
        serverGateCard.layer.borderColor = errorCard.layer.borderColor
        serverGateTitleLabel.textColor = errorTitleLabel.textColor
        serverGateSubLabel.textColor = errorDetailLabel.textColor
        serverGateField.backgroundColor = isDark
            ? UIColor(red: 38.0 / 255.0, green: 40.0 / 255.0, blue: 48.0 / 255.0, alpha: 1.0)
            : UIColor(red: 243.0 / 255.0, green: 246.0 / 255.0, blue: 252.0 / 255.0, alpha: 1.0)
        serverGateField.textColor = errorTitleLabel.textColor
        serverGateField.layer.borderColor = errorCard.layer.borderColor
        setNeedsStatusBarAppearanceUpdate()
    }

    private func setupServerGateOverlay() {
        serverGateOverlay.translatesAutoresizingMaskIntoConstraints = false
        serverGateOverlay.isHidden = true

        serverGateCard.translatesAutoresizingMaskIntoConstraints = false
        serverGateCard.layer.cornerRadius = 20
        serverGateCard.layer.borderWidth = 1

        serverGateTitleLabel.translatesAutoresizingMaskIntoConstraints = false
        serverGateTitleLabel.font = .systemFont(ofSize: 19, weight: .bold)
        serverGateTitleLabel.textAlignment = .center
        serverGateTitleLabel.text = "連線至星語伺服器"

        serverGateSubLabel.translatesAutoresizingMaskIntoConstraints = false
        serverGateSubLabel.font = .systemFont(ofSize: 13, weight: .regular)
        serverGateSubLabel.textAlignment = .center
        serverGateSubLabel.numberOfLines = 0
        serverGateSubLabel.text = "請輸入你自建的星語伺服器網址（https:// 或區網 http://192.168.*）"

        serverGateField.translatesAutoresizingMaskIntoConstraints = false
        serverGateField.placeholder = "https://your-startalk-server.example.com"
        serverGateField.keyboardType = .URL
        serverGateField.autocapitalizationType = .none
        serverGateField.autocorrectionType = .no
        serverGateField.returnKeyType = .go
        serverGateField.clearButtonMode = .whileEditing
        serverGateField.font = .systemFont(ofSize: 14)
        serverGateField.layer.cornerRadius = 11
        serverGateField.layer.borderWidth = 1
        serverGateField.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        serverGateField.leftViewMode = .always
        serverGateField.addTarget(self, action: #selector(handleServerGateConnect), for: .editingDidEndOnExit)

        serverGateErrLabel.translatesAutoresizingMaskIntoConstraints = false
        serverGateErrLabel.font = .systemFont(ofSize: 12.5, weight: .medium)
        serverGateErrLabel.textColor = UIColor(red: 239.0 / 255.0, green: 68.0 / 255.0, blue: 68.0 / 255.0, alpha: 1.0)
        serverGateErrLabel.textAlignment = .center
        serverGateErrLabel.numberOfLines = 0
        serverGateErrLabel.isHidden = true

        serverGateConnectBtn.translatesAutoresizingMaskIntoConstraints = false
        serverGateConnectBtn.setTitle("連線進入", for: .normal)
        serverGateConnectBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        serverGateConnectBtn.backgroundColor = UIColor(red: 124.0 / 255.0, green: 92.0 / 255.0, blue: 255.0 / 255.0, alpha: 1.0)
        serverGateConnectBtn.setTitleColor(.white, for: .normal)
        serverGateConnectBtn.layer.cornerRadius = 12
        serverGateConnectBtn.addTarget(self, action: #selector(handleServerGateConnect), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [
            serverGateTitleLabel, serverGateSubLabel, serverGateField, serverGateErrLabel, serverGateConnectBtn,
        ])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(16, after: serverGateSubLabel)

        serverGateCard.addSubview(stack)
        serverGateOverlay.addSubview(serverGateCard)
        view.addSubview(serverGateOverlay)

        NSLayoutConstraint.activate([
            serverGateOverlay.topAnchor.constraint(equalTo: view.topAnchor),
            serverGateOverlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            serverGateOverlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            serverGateOverlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            serverGateCard.centerYAnchor.constraint(equalTo: serverGateOverlay.centerYAnchor, constant: -36),
            serverGateCard.centerXAnchor.constraint(equalTo: serverGateOverlay.centerXAnchor),
            serverGateCard.widthAnchor.constraint(lessThanOrEqualToConstant: 350),
            serverGateCard.leadingAnchor.constraint(greaterThanOrEqualTo: serverGateOverlay.leadingAnchor, constant: 24),
            serverGateCard.trailingAnchor.constraint(lessThanOrEqualTo: serverGateOverlay.trailingAnchor, constant: -24),

            stack.topAnchor.constraint(equalTo: serverGateCard.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: serverGateCard.bottomAnchor, constant: -22),
            stack.leadingAnchor.constraint(equalTo: serverGateCard.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: serverGateCard.trailingAnchor, constant: -20),

            serverGateField.heightAnchor.constraint(equalToConstant: 44),
            serverGateConnectBtn.heightAnchor.constraint(equalToConstant: 44),
        ])
        applyNativeThemeColors()
    }

    @objc private func handleServerGateConnect() {
        let raw = (serverGateField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let valid = Self.validatedServerUrl(raw) else {
            serverGateErrLabel.text = "請輸入有效的 https:// 網址，或區網 http://192.168.* 位址。"
            serverGateErrLabel.isHidden = false
            return
        }
        serverGateField.resignFirstResponder()
        serverGateErrLabel.isHidden = true
        sessionServerUrl = valid
        UserDefaults.standard.set(valid.absoluteString, forKey: Self.serverUrlStorageKey)
        serverGateOverlay.isHidden = true
        loadTargetUrl(valid)
    }

    private func setupLoadingOverlay() {
        loadingContainer.translatesAutoresizingMaskIntoConstraints = false
        loadingSpinner.translatesAutoresizingMaskIntoConstraints = false
        loadingLabel.translatesAutoresizingMaskIntoConstraints = false
        loadingLabel.font = .systemFont(ofSize: 14, weight: .medium)
        loadingLabel.textAlignment = .center
        loadingLabel.text = "正在連線至星語..."

        loadingSlowBtn.translatesAutoresizingMaskIntoConstraints = false
        loadingSlowBtn.setTitle("切換伺服器 / 重新載入", for: .normal)
        loadingSlowBtn.titleLabel?.font = .systemFont(ofSize: 13.5, weight: .medium)
        loadingSlowBtn.setTitleColor(UIColor(red: 124.0 / 255.0, green: 92.0 / 255.0, blue: 255.0 / 255.0, alpha: 1.0), for: .normal)
        loadingSlowBtn.isHidden = true
        loadingSlowBtn.addTarget(self, action: #selector(promptCustomServerUrl), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [loadingSpinner, loadingLabel, loadingSlowBtn])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12

        loadingContainer.addSubview(stack)
        view.addSubview(loadingContainer)
        NSLayoutConstraint.activate([
            loadingContainer.topAnchor.constraint(equalTo: view.topAnchor),
            loadingContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            loadingContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            loadingContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.centerXAnchor.constraint(equalTo: loadingContainer.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: loadingContainer.centerYAnchor),
        ])
        applyNativeThemeColors()
    }

    private func setupErrorOverlay() {
        errorOverlay.translatesAutoresizingMaskIntoConstraints = false
        errorOverlay.isHidden = true

        errorCard.translatesAutoresizingMaskIntoConstraints = false
        errorCard.layer.cornerRadius = 20
        errorCard.layer.borderWidth = 1

        errorTitleLabel.translatesAutoresizingMaskIntoConstraints = false
        errorTitleLabel.font = .systemFont(ofSize: 18, weight: .bold)
        errorTitleLabel.textAlignment = .center
        errorTitleLabel.text = "無法連線至星語伺服器"

        errorDetailLabel.translatesAutoresizingMaskIntoConstraints = false
        errorDetailLabel.font = .systemFont(ofSize: 13.5, weight: .regular)
        errorDetailLabel.textAlignment = .center
        errorDetailLabel.numberOfLines = 0

        retryButton.translatesAutoresizingMaskIntoConstraints = false
        retryButton.setTitle("重新載入", for: .normal)
        retryButton.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        retryButton.backgroundColor = UIColor(red: 124.0 / 255.0, green: 92.0 / 255.0, blue: 255.0 / 255.0, alpha: 1.0)
        retryButton.setTitleColor(.white, for: .normal)
        retryButton.layer.cornerRadius = 12
        retryButton.addTarget(self, action: #selector(handleRetryTapped), for: .touchUpInside)

        serverButton.translatesAutoresizingMaskIntoConstraints = false
        serverButton.setTitle("切換伺服器網址", for: .normal)
        serverButton.titleLabel?.font = .systemFont(ofSize: 14, weight: .medium)
        serverButton.setTitleColor(UIColor(red: 124.0 / 255.0, green: 92.0 / 255.0, blue: 255.0 / 255.0, alpha: 1.0), for: .normal)
        serverButton.addTarget(self, action: #selector(promptCustomServerUrl), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [errorTitleLabel, errorDetailLabel, retryButton, serverButton])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(18, after: errorDetailLabel)

        errorCard.addSubview(stack)
        errorOverlay.addSubview(errorCard)
        view.addSubview(errorOverlay)

        NSLayoutConstraint.activate([
            errorOverlay.topAnchor.constraint(equalTo: view.topAnchor),
            errorOverlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            errorOverlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            errorOverlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            errorCard.centerYAnchor.constraint(equalTo: errorOverlay.centerYAnchor),
            errorCard.centerXAnchor.constraint(equalTo: errorOverlay.centerXAnchor),
            errorCard.widthAnchor.constraint(lessThanOrEqualToConstant: 340),
            errorCard.leadingAnchor.constraint(greaterThanOrEqualTo: errorOverlay.leadingAnchor, constant: 24),
            errorCard.trailingAnchor.constraint(lessThanOrEqualTo: errorOverlay.trailingAnchor, constant: -24),

            stack.topAnchor.constraint(equalTo: errorCard.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: errorCard.bottomAnchor, constant: -20),
            stack.leadingAnchor.constraint(equalTo: errorCard.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: errorCard.trailingAnchor, constant: -20),

            retryButton.heightAnchor.constraint(equalToConstant: 44),
        ])
        applyNativeThemeColors()
    }

    @objc private func handleRetryTapped() {
        loadActiveServer()
    }

    @objc private func promptCustomServerUrl() {
        let alert = UIAlertController(
            title: "星語伺服器網址",
            message: "僅支援 https:// 或區網開發位址（http://192.168.*）。留空可恢復預設網址。",
            preferredStyle: .alert
        )
        alert.addTextField { [weak self] tf in
            tf.placeholder = "https://your-startalk-server.example.com"
            tf.text = self?.activeServerUrl?.absoluteString ?? UserDefaults.standard.string(forKey: Self.serverUrlStorageKey)
            tf.keyboardType = .URL
            tf.autocapitalizationType = .none
            tf.autocorrectionType = .no
            tf.clearButtonMode = .whileEditing
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "清除網址", style: .destructive) { [weak self] _ in
            self?.sessionServerUrl = nil
            UserDefaults.standard.removeObject(forKey: Self.serverUrlStorageKey)
            self?.loadActiveServer()
        })
        alert.addAction(UIAlertAction(title: "套用並載入", style: .default) { [weak self] _ in
            guard let self else { return }
            let input = (alert.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if input.isEmpty {
                self.sessionServerUrl = nil
                UserDefaults.standard.removeObject(forKey: Self.serverUrlStorageKey)
                self.loadActiveServer()
                return
            }
            guard let valid = Self.validatedServerUrl(input) else {
                let errAlert = UIAlertController(
                    title: "網址格式不合法",
                    message: "請輸入有效的 https:// 網址，或區網 http://192.168.* 位址。",
                    preferredStyle: .alert
                )
                errAlert.addAction(UIAlertAction(title: "知道了", style: .default))
                self.present(errAlert, animated: true)
                return
            }
            self.sessionServerUrl = valid
            UserDefaults.standard.set(valid.absoluteString, forKey: Self.serverUrlStorageKey)
            self.loadActiveServer()
        })
        present(alert, animated: true)
    }

    private static func validatedServerUrl(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if scheme == "https" { return url }
        if scheme == "http" && (host.hasPrefix("192.168.") || host == "localhost" || host == "127.0.0.1") {
            return url
        }
        return nil
    }

    private func presentActivitySheet(items: [Any], cleanupDir: URL? = nil) {
        let vc = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let dir = cleanupDir {
            vc.completionWithItemsHandler = { _, _, _, _ in
                try? FileManager.default.removeItem(at: dir)
            }
        }
        var presenter: UIViewController = self
        while let next = presenter.presentedViewController, !next.isBeingDismissed {
            presenter = next
        }
        if let pop = vc.popoverPresentationController {
            pop.sourceView = presenter.view
            pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
            pop.permittedArrowDirections = []
        }
        if presenter is UIAlertController || presenter is UIActivityViewController {
            presenter.dismiss(animated: false) { [weak self] in
                guard let self else {
                    if let dir = cleanupDir { try? FileManager.default.removeItem(at: dir) }
                    return
                }
                self.present(vc, animated: true)
            }
            return
        }
        presenter.present(vc, animated: true)
    }

    private func makeBridgeScript(appVersion: String) -> String {
        let escapedVer = appVersion.replacingOccurrences(of: "'", with: "\\'")
        return """
        (function () {
          function markIosApp() {
            if (document.documentElement) {
              document.documentElement.dataset.iosApp = 'true';
            }
          }
          markIosApp();
          document.addEventListener('DOMContentLoaded', markIosApp);

          function postNative(payload) {
            try {
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(Self.bridgeName)) {
                window.webkit.messageHandlers.\(Self.bridgeName).postMessage(payload);
              }
            } catch (e) {}
          }

          window.iosApp = Object.freeze({
            isNativeIos: true,
            hasNativeVoice: true,
            appVersion: '\(escapedVer)',
            setKeepAwake: function (on) {
              postNative({ action: 'setKeepAwake', value: Boolean(on) });
            },
            setTheme: function (theme) {
              postNative({ action: 'setTheme', value: theme === 'dark' ? 'dark' : 'light' });
            },
            saveImage: function (dataUrl, filename) {
              postNative({ action: 'saveImage', dataUrl: String(dataUrl || ''), filename: String(filename || 'startalk-shot.png') });
            },
            haptic: function (style) {
              postNative({ action: 'haptic', style: String(style || 'light') });
            },
            setSpatialPosition: function (uid, pan, gain) {
              var p = Number(pan);
              var g = Number(gain);
              postNative({ action: 'setSpatialPosition', uid: Number(uid) || 0, pan: Number.isFinite(p) ? p : 0, gain: Number.isFinite(g) ? g : 1 });
            },
            voiceJoin: function (cfg) {
              postNative({ action: 'voiceJoin', cfg: cfg || {} });
            },
            voiceLeave: function () {
              postNative({ action: 'voiceLeave' });
            },
            voiceSetMute: function (muted) {
              postNative({ action: 'voiceSetMute', value: Boolean(muted) });
            },
            voiceSetDeafen: function (deafened) {
              postNative({ action: 'voiceSetDeafen', value: Boolean(deafened) });
            },
            voiceSetUserVolume: function (uid, volume) {
              postNative({ action: 'voiceSetUserVolume', uid: Number(uid) || 0, volume: Number(volume) || 0 });
            },
            voiceSetMicGain: function (volume) {
              postNative({ action: 'voiceSetMicGain', volume: Number(volume) || 0 });
            },
            voiceRenewToken: function (token) {
              postNative({ action: 'voiceRenewToken', token: String(token || '') });
            },
            voiceSyncMute: function (muted) {
              postNative({ action: 'voiceSyncMute', value: Boolean(muted) });
            },
            openAudioRoutePicker: function () {
              postNative({ action: 'openAudioRoutePicker' });
            },
            setSpeakerphone: function (on) {
              postNative({ action: 'setSpeakerphone', value: Boolean(on) });
            },
            requestAudioDevices: function () {
              postNative({ action: 'requestAudioDevices' });
            },
            setAudioInput: function (portUid) {
              postNative({ action: 'setAudioInput', portUid: String(portUid || '') });
            }
          });

          function syncThemeToNative() {
            var theme = document.documentElement && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
            postNative({ action: 'setTheme', value: theme });
          }

          document.addEventListener('DOMContentLoaded', function () {
            markIosApp();
            syncThemeToNative();
            if (document.documentElement && typeof MutationObserver !== 'undefined') {
              var obs = new MutationObserver(function () { syncThemeToNative(); });
              obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
            }
          });
        })();
        """
    }
}

// MARK: - WKScriptMessageHandler
extension WebViewController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.bridgeName else { return }
        let originHost = message.frameInfo.securityOrigin.host.lowercased()
        guard !trustedHost.isEmpty && originHost == trustedHost else { return }
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "setKeepAwake":
            let active = (body["value"] as? Bool) ?? false
            keepAwakeRequested = active
            UIApplication.shared.isIdleTimerDisabled = active
            if active && !nativeVoiceActive {
                audioManager.configureForActiveRoom()
            }

        case "voiceJoin":
            if let cfg = body["cfg"] as? [String: Any] {
                let appId = cfg["appId"] as? String ?? ""
                let channel = cfg["channel"] as? String ?? ""
                guard !appId.isEmpty, !channel.isEmpty else { break }
                nativeVoiceActive = true
                let token = cfg["token"] as? String ?? ""
                let uid = UInt((cfg["uid"] as? NSNumber)?.uint64Value ?? 0)
                let muted = (cfg["muted"] as? Bool) ?? true
                let deafened = (cfg["deafened"] as? Bool) ?? false
                let micGain = Int32((cfg["micGain"] as? NSNumber)?.int32Value ?? 100)
                var vols: [UInt: Int32] = [:]
                if let rawVols = cfg["userVolumes"] as? [String: Any] {
                    for (k, v) in rawVols {
                        if let u = UInt(k), let n = v as? NSNumber {
                            vols[u] = n.int32Value
                        }
                    }
                }
                nativeVoice.join(
                    appId: appId,
                    channel: channel,
                    token: token,
                    uid: uid,
                    muted: muted,
                    deafened: deafened,
                    micGain: micGain,
                    userVolumes: vols
                )
            }

        case "voiceLeave":
            nativeVoiceActive = false
            nativeVoice.leave()

        case "voiceSetMute":
            let muted = (body["value"] as? Bool) ?? true
            nativeVoice.setMute(muted)

        case "voiceSetDeafen":
            let deafened = (body["value"] as? Bool) ?? false
            nativeVoice.setDeafen(deafened)

        case "voiceSetUserVolume":
            let uid = UInt((body["uid"] as? NSNumber)?.uint64Value ?? 0)
            let vol = Int32((body["volume"] as? NSNumber)?.int32Value ?? 100)
            if uid > 0 {
                nativeVoice.setUserVolume(uid: uid, volume: vol)
            }

        case "voiceSetMicGain":
            let vol = Int32((body["volume"] as? NSNumber)?.int32Value ?? 100)
            nativeVoice.setMicGain(vol)

        case "voiceRenewToken":
            if let token = body["token"] as? String {
                nativeVoice.renewToken(token)
            }

        case "voiceSyncMute":
            let muted = (body["value"] as? Bool) ?? true
            nativeVoice.setMute(muted, force: true)

        case "openAudioRoutePicker":
            openSystemAudioRoutePicker()

        case "setSpeakerphone":
            let enabled = (body["value"] as? Bool) ?? true
            nativeVoice.setSpeakerphone(enabled)

        case "requestAudioDevices":
            nativeVoice.requestAudioDevices()

        case "setAudioInput":
            let portUid = body["portUid"] as? String ?? ""
            nativeVoice.setPreferredInput(portUid: portUid)

        case "setTheme":
            let theme = (body["value"] as? String) == "dark" ? "dark" : "light"
            if theme != currentTheme {
                currentTheme = theme
                UserDefaults.standard.set(theme, forKey: Self.themeStorageKey)
                applyNativeThemeColors()
            }

        case "haptic":
            let style = (body["style"] as? String) ?? "light"
            DispatchQueue.main.async {
                if style == "selection" {
                    let g = UISelectionFeedbackGenerator()
                    g.selectionChanged()
                } else {
                    let impactStyle: UIImpactFeedbackGenerator.FeedbackStyle = style == "medium" ? .medium : (style == "heavy" ? .heavy : .light)
                    let g = UIImpactFeedbackGenerator(style: impactStyle)
                    g.impactOccurred()
                }
            }

        case "setSpatialPosition":
            let uid = UInt((body["uid"] as? NSNumber)?.uint64Value ?? 0)
            let pan = (body["pan"] as? NSNumber)?.doubleValue ?? 0.0
            let gain = (body["gain"] as? NSNumber)?.doubleValue ?? 1.0
            if uid > 0 {
                nativeVoice.setSpatialPosition(uid: uid, pan: pan, gain: gain)
            }

        case "saveImage":
            guard let dataUrl = body["dataUrl"] as? String,
                  let commaIdx = dataUrl.firstIndex(of: ",") else { return }
            let b64 = String(dataUrl[dataUrl.index(after: commaIdx)...])
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters),
                      let image = UIImage(data: data) else { return }
                DispatchQueue.main.async {
                    self?.presentActivitySheet(items: [image])
                }
            }

        default:
            break
        }
    }
}

// MARK: - WKNavigationDelegate
extension WebViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        resetSessionStateForNavigation()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hideLoadingOverlaySmooth()
        errorOverlay.isHidden = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        nativeVoice.leave()
        nativeVoiceActive = false
        keepAwakeRequested = false
        UIApplication.shared.isIdleTimerDisabled = false
        if UIApplication.shared.applicationState == .background {
            pendingReloadAfterTermination = true
            return
        }
        recoverFromWebContentTermination()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showErrorIfNeeded(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showErrorIfNeeded(error)
    }

    private func showErrorIfNeeded(_ error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        if nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 { return }
        slowLoadWork?.cancel()
        slowLoadWork = nil
        loadingSpinner.stopAnimating()
        loadingContainer.isHidden = true
        loadingSlowBtn.isHidden = true
        errorDetailLabel.text = "\(activeServerUrl?.absoluteString ?? "")\n\(error.localizedDescription)"
        errorOverlay.isHidden = false
        view.bringSubviewToFront(errorOverlay)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        if navigationAction.targetFrame?.isMainFrame == true,
           let url = navigationAction.request.url {
            let scheme = url.scheme?.lowercased() ?? ""
            let host = url.host?.lowercased() ?? ""
            if navigationAction.navigationType == .linkActivated,
               (scheme == "http" || scheme == "https"),
               !trustedHost.isEmpty,
               host != trustedHost {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
                decisionHandler(.cancel)
                return
            }
            if (scheme == "http" || scheme == "https") && !trustedHost.isEmpty && host != trustedHost {
                resetSessionStateForNavigation()
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let http = navigationResponse.response as? HTTPURLResponse {
            let disp = (http.value(forHTTPHeaderField: "Content-Disposition") ?? "").lowercased()
            if disp.contains("attachment") || !navigationResponse.canShowMIMEType {
                decisionHandler(.download)
                return
            }
        } else if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

// MARK: - WKUIDelegate
extension WebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let host = origin.host.lowercased()
        if !trustedHost.isEmpty && host == trustedHost {
            decisionHandler(.grant)
        } else {
            decisionHandler(.deny)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        if !trustedHost.isEmpty && url.host?.lowercased() == trustedHost {
            webView.load(navigationAction.request)
        } else {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }
}

// MARK: - WKDownloadDelegate
extension WebViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let safeName = suggestedFilename
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
        let finalName = safeName.isEmpty ? "startalk-file" : safeName
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("startalk-dl-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let dest = dir.appendingPathComponent(finalName)
            downloadDestinations[ObjectIdentifier(download)] = dest
            completionHandler(dest)
        } catch {
            completionHandler(nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let fileUrl = downloadDestinations.removeValue(forKey: key) else { return }
        presentActivitySheet(items: [fileUrl], cleanupDir: fileUrl.deletingLastPathComponent())
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let fileUrl = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: fileUrl.deletingLastPathComponent())
        }
    }
}

// MARK: - UIScrollViewDelegate (prevent accidental pinch/double-tap zoom on shell)
extension WebViewController: UIScrollViewDelegate {
    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        nil
    }
}

// MARK: - UIGestureRecognizerDelegate (never delay or block normal web taps)
extension WebViewController: UIGestureRecognizerDelegate {
    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        true
    }
}
