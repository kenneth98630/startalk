import AVFoundation
import AgoraRtcKit
import Foundation

/// Native Agora audio-only voice manager for iOS hybrid mode.
/// All AVAudioSession & Agora SDK calls run on a dedicated background queue so the main UI thread
/// never stalls, and volume-indication events are strictly diff-throttled to avoid WKWebView IPC spam.
final class NativeAgoraVoiceManager: NSObject {
    private static let watcherUidBase: UInt = 100_000_000

    private let audioQueue = DispatchQueue(label: "xyz.kenneth98630.startalk.nativeVoice", qos: .userInitiated)
    private var engine: AgoraRtcEngineKit?
    private var currentAppId: String = ""
    private var inChannel = false
    private var localUid: UInt = 0
    private var isMuted = true
    private var isDeafened = false
    private var micGain: Int32 = 100
    private var userVolumes: [UInt: Int32] = [:]
    private var auxUids: Set<UInt> = []
    private var lastSpeakingUids: Set<UInt> = []
    private var lastVolumeEmitAt: TimeInterval = 0
    private var sessionConfigured = false
    private var isAppInForeground = true
    private var channelEpoch: UInt64 = 0
    private var activeJoinEpoch: UInt64 = 0
    private var routeDebounceWork: DispatchWorkItem?
    private var activateRetryWork: DispatchWorkItem?
    private var activateRetryAttempt = 0
    private var routeObserver: NSObjectProtocol?

    var onEvent: (([String: Any]) -> Void)?
    var onDevicesChanged: (([String: Any]) -> Void)?

    var isActiveInChannel: Bool {
        audioQueue.sync { inChannel }
    }

    override init() {
        super.init()
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] notification in
            self?.handleRouteChange(notification)
        }
    }

    deinit {
        if let observer = routeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        routeDebounceWork?.cancel()
        activateRetryWork?.cancel()
        let kit = engine
        let wasIn = inChannel
        if wasIn {
            audioQueue.async {
                kit?.leaveChannel(nil)
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
    }

    private static func isAuxUid(_ uid: UInt) -> Bool {
        uid >= watcherUidBase || (uid % 2 == 1)
    }

    private func handleRouteChange(_ notification: Notification) {
        guard let info = notification.userInfo,
              let rawReason = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else {
            return
        }
        // React to real output/input route switches (Bluetooth/AirPods/Speaker/Receiver),
        // NEVER react to .categoryChange (which would create an infinite feedback loop).
        guard reason == .newDeviceAvailable || reason == .oldDeviceUnavailable || reason == .override else {
            return
        }
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.routeDebounceWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.emitAudioDevicesLocked()
                guard self.inChannel else { return }
                self.configureMixingAudioSessionLocked(forceActivate: true)
                self.syncMicPublishStateLocked()
            }
            self.routeDebounceWork = work
            self.audioQueue.asyncAfter(deadline: .now() + 0.25, execute: work)
        }
    }

    private func cancelActivateRetryLocked() {
        activateRetryWork?.cancel()
        activateRetryWork = nil
        activateRetryAttempt = 0
    }

    private func scheduleActivateRetryLocked() {
        guard inChannel else { return }
        let delays: [TimeInterval] = [0.35, 0.8, 1.5, 3.0, 5.0, 5.0]
        guard activateRetryAttempt < delays.count else { return }
        let delay = delays[activateRetryAttempt]
        activateRetryAttempt += 1
        activateRetryWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.inChannel else { return }
            self.configureMixingAudioSessionLocked(forceActivate: true)
            self.syncMicPublishStateLocked()
        }
        activateRetryWork = work
        audioQueue.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func configureMixingAudioSessionLocked(forceActivate: Bool) {
        let session = AVAudioSession.sharedInstance()
        let desiredOptions: AVAudioSession.CategoryOptions = [
            .mixWithOthers, .allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker,
        ]
        let needsCategory = !sessionConfigured
            || session.category != .playAndRecord
            || session.mode != .voiceChat
            || !session.categoryOptions.contains(.mixWithOthers)

        do {
            if needsCategory {
                try session.setCategory(.playAndRecord, mode: .voiceChat, options: desiredOptions)
                sessionConfigured = true
            }
            if forceActivate || needsCategory {
                try session.setActive(true)
            }
            cancelActivateRetryLocked()
        } catch {
            sessionConfigured = false
            scheduleActivateRetryLocked()
        }
    }

    func setAppInForeground(_ fg: Bool) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.isAppInForeground = fg
            if fg {
                self.lastVolumeEmitAt = 0
            }
        }
    }

    func handleInterruptionBegan() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.sessionConfigured = false
            self.cancelActivateRetryLocked()
        }
    }

    func handleMediaServicesReset() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.sessionConfigured = false
            self.cancelActivateRetryLocked()
            guard self.inChannel else { return }
            self.configureMixingAudioSessionLocked(forceActivate: true)
            self.syncMicPublishStateLocked()
            self.emitAudioDevicesLocked()
        }
    }

    /// Re-asserts local microphone publish & mute state so output route switches can never leave
    /// remote peers seeing "muted" while local UI believes mic is open.
    private func syncMicPublishStateLocked() {
        guard let kit = engine, inChannel else { return }
        let opts = AgoraRtcChannelMediaOptions()
        opts.publishMicrophoneTrack = !isMuted
        kit.updateChannel(with: opts)
        kit.muteLocalAudioStream(isMuted)
    }

    func reactivateSessionIfNeeded() {
        audioQueue.async { [weak self] in
            guard let self, self.inChannel else { return }
            self.configureMixingAudioSessionLocked(forceActivate: true)
            self.syncMicPublishStateLocked()
        }
    }

    private func ensureEngineLocked(appId: String) -> AgoraRtcEngineKit? {
        if let existing = engine, currentAppId == appId {
            return existing
        }
        if engine != nil {
            AgoraRtcEngineKit.destroy()
            engine = nil
            spatialEnabled = false
        }
        let cfg = AgoraRtcEngineConfig()
        cfg.appId = appId
        cfg.channelProfile = .communication
        cfg.audioScenario = .gameStreaming

        let kit = AgoraRtcEngineKit.sharedEngine(with: cfg, delegate: self)
        kit.setParameters("{\"che.audio.keep.audiosession\":true}")
        kit.setParameters("{\"che.audio.allow.mix.with.others\":true}")
        kit.enableAudio()
        kit.disableVideo()
        if let ainsMode = AUDIO_AINS_MODE(rawValue: 1) { // AINS_MODE_AGGRESSIVE
            kit.setAINSMode(true, mode: ainsMode)
        }
        kit.setDefaultAudioRouteToSpeakerphone(true)
        kit.enableAudioVolumeIndication(300, smooth: 3, reportVad: true)

        self.engine = kit
        self.currentAppId = appId
        return kit
    }

    private func performJoinLocked(
        kit: AgoraRtcEngineKit,
        channel: String,
        token: String,
        uid: UInt,
        epoch: UInt64
    ) {
        guard self.channelEpoch == epoch else { return }
        self.configureMixingAudioSessionLocked(forceActivate: true)

        self.localUid = uid
        self.auxUids.removeAll()
        self.lastSpeakingUids.removeAll()
        self.lastVolumeEmitAt = 0

        let muted = self.isMuted
        let deafened = self.isDeafened
        kit.adjustRecordingSignalVolume(Int(self.micGain))

        let opts = AgoraRtcChannelMediaOptions()
        opts.autoSubscribeAudio = true
        opts.autoSubscribeVideo = false
        opts.publishMicrophoneTrack = !muted
        opts.clientRoleType = .broadcaster

        let code = kit.joinChannel(byToken: token, channelId: channel, uid: uid, mediaOptions: opts)
        if code == 0 {
            self.inChannel = true
            self.activeJoinEpoch = epoch
            kit.muteLocalAudioStream(muted)
            kit.muteAllRemoteAudioStreams(deafened)
            self.emitAudioDevicesLocked()
        } else {
            self.inChannel = false
            self.emit(["type": "error", "code": Int(code)])
        }
    }

    func join(
        appId: String,
        channel: String,
        token: String,
        uid: UInt,
        muted: Bool,
        deafened: Bool,
        micGain: Int32,
        userVolumes: [UInt: Int32]
    ) {
        guard !appId.isEmpty, !channel.isEmpty else { return }
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.channelEpoch &+= 1
            let myEpoch = self.channelEpoch
            self.cancelActivateRetryLocked()
            guard let kit = self.ensureEngineLocked(appId: appId) else { return }

            // Stage initial state BEFORE async leaveChannel so any user mute/deafen/volume changes
            // arriving during the leave transition are preserved instead of overwritten.
            self.isMuted = muted
            self.isDeafened = deafened
            self.micGain = max(0, min(200, micGain))
            self.userVolumes = userVolumes.mapValues { max(0, min(200, $0)) }

            if self.inChannel {
                self.inChannel = false
                let leaveCode = kit.leaveChannel { [weak self] _ in
                    self?.audioQueue.async {
                        guard let self, self.channelEpoch == myEpoch else { return }
                        self.performJoinLocked(
                            kit: kit,
                            channel: channel,
                            token: token,
                            uid: uid,
                            epoch: myEpoch
                        )
                    }
                }
                // If leaveChannel returns non-zero, Agora will NOT invoke the completion closure;
                // proceed immediately so rejoin never hangs indefinitely.
                if leaveCode != 0 {
                    self.performJoinLocked(
                        kit: kit,
                        channel: channel,
                        token: token,
                        uid: uid,
                        epoch: myEpoch
                    )
                }
                return
            }

            self.performJoinLocked(
                kit: kit,
                channel: channel,
                token: token,
                uid: uid,
                epoch: myEpoch
            )
        }
    }

    func leave() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.channelEpoch &+= 1
            self.cancelActivateRetryLocked()
            let wasIn = self.inChannel
            self.inChannel = false
            self.sessionConfigured = false
            self.auxUids.removeAll()
            self.lastSpeakingUids.removeAll()
            if wasIn {
                self.engine?.leaveChannel(nil)
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
    }

    func setMute(_ muted: Bool, force: Bool = false) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if !force && self.isMuted == muted && self.inChannel { return }
            self.isMuted = muted
            guard self.inChannel else { return }
            if !muted {
                self.configureMixingAudioSessionLocked(forceActivate: force)
            }
            self.syncMicPublishStateLocked()
        }
    }

    func setDeafen(_ deafened: Bool) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if self.isDeafened == deafened && self.inChannel { return }
            self.isDeafened = deafened
            guard let kit = self.engine, self.inChannel else { return }
            kit.muteAllRemoteAudioStreams(deafened)
            if !deafened {
                for aux in self.auxUids {
                    kit.muteRemoteAudioStream(aux, mute: true)
                }
                for (uid, vol) in self.userVolumes where !Self.isAuxUid(uid) {
                    kit.adjustUserPlaybackSignalVolume(uid, volume: Int32(max(0, min(200, vol))))
                }
            }
        }
    }

    private var spatialEnabled = false

    func setSpatialPosition(uid: UInt, pan: Double, gain: Double) {
        audioQueue.async { [weak self] in
            guard let self, let kit = self.engine, self.inChannel else { return }
            if !self.spatialEnabled {
                kit.enableSoundPositionIndication(true)
                self.spatialEnabled = true
            }
            let clampedPan = max(-1.0, min(1.0, pan))
            let clampedGain = max(0.0, min(100.0, gain * 100.0))
            kit.setRemoteVoicePosition(uid, pan: clampedPan, gain: clampedGain)
        }
    }

    func setUserVolume(uid: UInt, volume: Int32) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            let clamped = max(0, min(200, volume))
            if self.userVolumes[uid] == clamped { return }
            self.userVolumes[uid] = clamped
            guard let kit = self.engine, self.inChannel, !Self.isAuxUid(uid) else { return }
            kit.adjustUserPlaybackSignalVolume(uid, volume: clamped)
        }
    }

    func setMicGain(_ volume: Int32) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            let clamped = max(0, min(200, volume))
            if self.micGain == clamped { return }
            self.micGain = clamped
            self.engine?.adjustRecordingSignalVolume(Int(clamped))
        }
    }

    func setSpeakerphone(_ enabled: Bool) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if self.inChannel {
                self.configureMixingAudioSessionLocked(forceActivate: true)
                self.engine?.setEnableSpeakerphone(enabled)
                self.syncMicPublishStateLocked()
            }
            self.emitAudioDevicesLocked()
        }
    }

    func setPreferredInput(portUid: String) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            let session = AVAudioSession.sharedInstance()
            if self.inChannel {
                self.configureMixingAudioSessionLocked(forceActivate: false)
            }
            if portUid.isEmpty {
                try? session.setPreferredInput(nil)
            } else if let target = (session.availableInputs ?? []).first(where: { $0.uid == portUid }) {
                try? session.setPreferredInput(target)
            }
            if self.inChannel {
                self.configureMixingAudioSessionLocked(forceActivate: true)
                self.syncMicPublishStateLocked()
            }
            self.emitAudioDevicesLocked()
        }
    }

    func requestAudioDevices() {
        audioQueue.async { [weak self] in
            self?.emitAudioDevicesLocked()
        }
    }

    private func emitAudioDevicesLocked() {
        let session = AVAudioSession.sharedInstance()
        let activeInputUid = session.currentRoute.inputs.first?.uid ?? ""
        let inputs: [[String: Any]] = (session.availableInputs ?? []).map { port in
            [
                "id": port.uid,
                "label": port.portName,
                "active": port.uid == activeInputUid,
            ]
        }
        let outPort = session.currentRoute.outputs.first
        let outputName = outPort?.portName ?? ""
        let payload: [String: Any] = [
            "inputs": inputs,
            "activeInputId": activeInputUid,
            "outputName": outputName,
        ]
        DispatchQueue.main.async { [weak self] in
            self?.onDevicesChanged?(payload)
        }
    }

    func renewToken(_ token: String) {
        guard !token.isEmpty else { return }
        audioQueue.async { [weak self] in
            self?.engine?.renewToken(token)
        }
    }

    private func emit(_ payload: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.onEvent?(payload)
        }
    }
}

extension NativeAgoraVoiceManager: AgoraRtcEngineDelegate {
    func rtcEngine(_ engine: AgoraRtcEngineKit, didJoinChannel channel: String, withUid uid: UInt, elapsed: Int) {
        audioQueue.async { [weak self] in
            guard let self, self.channelEpoch == self.activeJoinEpoch else { return }
            self.inChannel = true
            self.localUid = uid
            self.emit(["type": "joined", "uid": uid])
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, connectionChangedTo state: AgoraConnectionState, reason: AgoraConnectionChangedReason) {
        audioQueue.async { [weak self] in
            guard let self, self.channelEpoch == self.activeJoinEpoch, self.inChannel else { return }
            if state == .failed || (state == .disconnected && reason != .reasonLeaveChannel) {
                self.inChannel = false
                self.lastSpeakingUids.removeAll()
                self.emit(["type": "connection-lost", "reason": reason.rawValue])
            }
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, didLeaveChannelWith stats: AgoraChannelStats) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            // Ignore stale leave callbacks superseded by a newer join() epoch.
            if self.channelEpoch != self.activeJoinEpoch { return }
            self.inChannel = false
            self.lastSpeakingUids.removeAll()
            self.emit(["type": "left"])
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, didJoinedOfUid uid: UInt, elapsed: Int) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if Self.isAuxUid(uid) {
                self.auxUids.insert(uid)
                engine.muteRemoteAudioStream(uid, mute: true)
                return
            }
            if self.isDeafened {
                engine.muteRemoteAudioStream(uid, mute: true)
            } else if let vol = self.userVolumes[uid] {
                engine.adjustUserPlaybackSignalVolume(uid, volume: vol)
            }
            self.emit(["type": "user-joined", "uid": uid])
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, didOfflineOfUid uid: UInt, reason: AgoraUserOfflineReason) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if Self.isAuxUid(uid) {
                self.auxUids.remove(uid)
                return
            }
            self.lastSpeakingUids.remove(uid)
            if self.spatialEnabled {
                engine.setRemoteVoicePosition(uid, pan: 0.0, gain: 100.0)
            }
            self.emit(["type": "user-left", "uid": uid])
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, reportAudioVolumeIndicationOfSpeakers speakers: [AgoraRtcAudioVolumeInfo], totalVolume: Int) {
        audioQueue.async { [weak self] in
            guard let self, self.inChannel, self.isAppInForeground else { return }
            var list: [[String: Any]] = []
            var currentSpeaking = Set<UInt>()
            for s in speakers {
                let realUid = s.uid == 0 ? self.localUid : s.uid
                if realUid == 0 || Self.isAuxUid(realUid) { continue }
                if realUid == self.localUid && self.isMuted { continue }
                let rawLevel = min(1.0, max(0.0, Double(s.volume) / 255.0))
                if rawLevel >= 0.08 {
                    let level = (rawLevel * 100.0).rounded() / 100.0
                    currentSpeaking.insert(realUid)
                    list.append(["uid": realUid, "level": level])
                }
            }
            // Skip WKWebView evaluateJavaScript completely when silent and unchanged!
            if currentSpeaking.isEmpty && self.lastSpeakingUids.isEmpty {
                return
            }
            let now = Date().timeIntervalSinceReferenceDate
            let stateChanged = currentSpeaking != self.lastSpeakingUids
            if !stateChanged && (now - self.lastVolumeEmitAt) < 0.28 {
                return
            }
            self.lastSpeakingUids = currentSpeaking
            self.lastVolumeEmitAt = now
            self.emit(["type": "volume-indication", "speakers": list])
        }
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, tokenPrivilegeWillExpire token: String) {
        emit(["type": "token-will-expire"])
    }

    func rtcEngineRequestToken(_ engine: AgoraRtcEngineKit) {
        emit(["type": "token-did-expire"])
    }

    func rtcEngine(_ engine: AgoraRtcEngineKit, didOccurError errorCode: AgoraErrorCode) {
        emit(["type": "error", "code": errorCode.rawValue])
    }
}
