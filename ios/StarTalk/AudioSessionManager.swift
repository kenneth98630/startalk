import AVFoundation
import Foundation

/// Cooperative AVAudioSession manager.
/// Deliberately avoids force-activating `.playAndRecord` on the lobby screen so we never
/// interrupt other apps' audio or conflict with WebKit's internal WebRTC CoreAudio unit.
final class AudioSessionManager {
    var onInterruptionBegan: (() -> Void)?
    var onResumeNeeded: (() -> Void)?
    var onMediaServicesReset: (() -> Void)?
    private var interruptionObserver: NSObjectProtocol?
    private var resetObserver: NSObjectProtocol?

    init() {
        let session = AVAudioSession.sharedInstance()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            self?.handleInterruption(notification)
        }
        resetObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: session,
            queue: .main
        ) { [weak self] _ in
            self?.onMediaServicesReset?()
        }
    }

    deinit {
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = resetObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    /// Gently configures background-compatible audio options when the user is in an active room.
    /// Does NOT call `setActive(true)` aggressively so WebKit remains the owner of mic capture.
    func configureForActiveRoom() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .mixWithOthers]
            )
        } catch {
            // Non-fatal: WebKit will still manage its own WebRTC audio session.
        }
    }

    private func handleInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
            return
        }
        switch type {
        case .began:
            onInterruptionBegan?()
        case .ended:
            onResumeNeeded?()
        @unknown default:
            break
        }
    }
}
