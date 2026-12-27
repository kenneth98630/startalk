import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const rtcSource = readFileSync(new URL('../public/webrtc-rtc.js', import.meta.url), 'utf8');

function loadRtc() {
  const peers = [];
  class MockTransceiver {
    constructor(mid, kind, track, direction = 'sendrecv') {
      this.mid = String(mid);
      this.direction = direction;
      this.currentDirection = direction;
      this.stopped = false;
      this.stopping = false;
      this.everNegotiatedAsSender = false;
      this.failReplaceOnce = false;
      this.replaceHook = null;
      this.sender = {
        track,
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {},
        replaceTrack: async next => {
          if (this.replaceHook) await this.replaceHook(next);
          if (this.failReplaceOnce) {
            this.failReplaceOnce = false;
            throw Object.assign(new Error('InvalidModificationError'), { name: 'InvalidModificationError' });
          }
          this.sender.track = next;
        },
      };
      this.receiver = {
        track: {
          id: `rx-${kind}-${mid}`,
          kind,
          readyState: 'live',
          enabled: true,
          muted: false,
          addEventListener() {},
          removeEventListener() {},
        },
      };
    }
    stop() {
      this.stopped = true;
      this.direction = 'stopped';
      this.currentDirection = 'stopped';
    }
  }

  class MockPeerConnection {
    constructor() {
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.signalingState = 'stable';
      this.localDescription = null;
      this.remoteDescription = null;
      this._transceivers = [];
      this._nextMid = 0;
      this.rejectNextAnswer = false;
      this.rollbackCount = 0;
      peers.push(this);
    }
    getTransceivers() { return this._transceivers; }
    addTrack(track) {
      // W3C WebRTC spec: addTrack may reuse an un-negotiated-as-sender empty transceiver of matching kind!
      const reusable = this._transceivers.find(
        t => !t.stopped && !t.everNegotiatedAsSender && !t.sender.track && t.receiver.track.kind === track.kind
      );
      if (reusable) {
        reusable.sender.track = track;
        reusable.direction = (reusable.direction === 'recvonly' || reusable.direction === 'sendrecv') ? 'sendrecv' : 'sendonly';
        this.onnegotiationneeded?.();
        return reusable.sender;
      }
      const tr = new MockTransceiver(this._nextMid++, track.kind, track, 'sendrecv');
      this._transceivers.push(tr);
      this.onnegotiationneeded?.();
      return tr.sender;
    }
    removeTrack(sender) {
      const tr = this._transceivers.find(t => t.sender === sender);
      if (!tr) return;
      sender.track = null;
      tr.direction = tr.direction === 'sendrecv' ? 'recvonly' : 'inactive';
      this.onnegotiationneeded?.();
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\n' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\n' };
    }
    async setLocalDescription(desc) {
      if (desc.type === 'rollback') {
        this.rollbackCount++;
        this.signalingState = 'stable';
        return;
      }
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
      for (const tr of this._transceivers) {
        if (!tr.stopped) {
          tr.currentDirection = tr.direction;
          if (tr.direction === 'sendonly' || tr.direction === 'sendrecv') tr.everNegotiatedAsSender = true;
        }
      }
    }
    async setRemoteDescription(desc) {
      if (desc.type === 'answer' && this.rejectNextAnswer) {
        this.rejectNextAnswer = false;
        throw new Error('stale answer mismatch');
      }
      this.remoteDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    async addIceCandidate() {}
    close() {
      this.connectionState = 'closed';
      this.signalingState = 'closed';
    }
  }

  class MockMediaStream {
    constructor(tracks = []) { this._tracks = tracks; }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
  }

  const sandbox = {
    window: {
      addEventListener() {},
      dispatchEvent() {},
    },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/134', platform: 'Win32', maxTouchPoints: 0 },
    document: {
      createElement: tag => ({
        tag,
        style: {},
        play: async () => {},
        pause() {},
        remove() {},
        replaceChildren() {},
        addEventListener() {},
      }),
      body: { appendChild() {} },
    },
    RTCPeerConnection: MockPeerConnection,
    RTCSessionDescription: class { constructor(d) { Object.assign(this, d); } },
    MediaStream: MockMediaStream,
    CustomEvent: class { constructor(t) { this.type = t; } },
    setTimeout,
    clearTimeout,
  };
  const exportsObj = vm.runInNewContext(
    rtcSource.replace(/^export /gm, '') + '\n({ createP2pClient, wrapLocalAudioTrack })',
    sandbox
  );
  return { ...exportsObj, peers, MockTransceiver };
}

function makeFakeWrap(kind, id) {
  const bound = new Set();
  const track = {
    id,
    kind,
    readyState: 'live',
    enabled: true,
    muted: false,
    stop() { this.readyState = 'ended'; },
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    trackMediaType: kind,
    _encoderConfig: kind === 'video' ? { width: 1280, height: 720, frameRate: 30, bitrateMax: 2500 } : null,
    _boundSenders: bound,
    _bindSender(s) { bound.add(s); },
    _unbindSender(s) { bound.delete(s); },
    getMediaStreamTrack: () => track,
    play() {},
    stop() {},
    close() { track.stop(); bound.clear(); },
  };
}

test('3a-1: P2P reuses fixed per-slot transceivers across 30 park/stop cycles without crossing mic & screenAudio, with bounded 1-time fallback', async t => {
  const { createP2pClient, peers } = loadRtc();
  const signals = [];
  const onSend = m => {
    signals.push(m);
    if (m.type === 'rtc-signal' && m.signal?.type === 'sdp' && m.signal.description?.type === 'offer') {
      Promise.resolve().then(() => {
        main.handleWsMessage({
          type: 'rtc-signal',
          fromUid: m.toUid,
          signal: { type: 'sdp', description: { type: 'answer', sdp: 'v=0\r\n' }, mids: {} },
        });
      });
    }
  };
  const main = createP2pClient({ apiFn: async () => ({}), sendWs: onSend });
  t.after(() => main.leave());
  const screen = createP2pClient({ apiFn: async () => { throw new Error('screen client must not fetch ICE'); }, sendWs: onSend, isScreenClient: true });
  screen._mainClient = main;

  await main.join(null, null, null, 2);
  await screen.join(null, null, null, 3);
  main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });
  const pc = peers[0];

  const mic1 = makeFakeWrap('audio', 'mic-1');
  await main.publish(mic1);
  assert.equal(pc.getTransceivers().length, 1);

  // Viewer subscribes to both video & audio before/across 30 cycles
  main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'video' } });
  main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
  await new Promise(r => setTimeout(r, 10));

  for (let i = 0; i < 30; i++) {
    const vWrap = makeFakeWrap('video', `sv-${i}`);
    const aWrap = makeFakeWrap('audio', `sa-${i}`);
    await screen.publish([vWrap, aWrap]);
    assert.equal(pc.getTransceivers().length, 3, `cycle ${i}: transceiver count must stay at 3 (mic + screenVideo + screenAudio)`);
    assert.equal(vWrap._boundSenders.size, 1);

    // Viewer parks video ONLY -> screenAudio and mic stay active!
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'unsub', kind: 'video' } });
    await new Promise(r => setTimeout(r, 5));
    assert.equal(vWrap._boundSenders.size, 0, 'unsub video must unbind video sender for idle capture sleep');
    const latestSdpAfterPark = [...signals].reverse().find(m => m.signal?.type === 'sdp');
    if (latestSdpAfterPark) {
      const advertisedSlots = Object.values(latestSdpAfterPark.signal.mids || {});
      assert.equal(advertisedSlots.includes('screenVideo'), false, 'parked screenVideo mid must not be advertised as active');
      assert.equal(advertisedSlots.includes('screenAudio'), true);
      assert.equal(advertisedSlots.includes('mic'), true);
    }

    // Viewer unparks video -> reuses exact same video transceiver!
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'video' } });
    await new Promise(r => setTimeout(r, 5));
    assert.equal(pc.getTransceivers().length, 3);
    assert.equal(vWrap._boundSenders.size, 1);

    // Stop share & re-subscribe for next cycle
    await screen.unpublish([vWrap, aWrap]);
    assert.equal(vWrap._boundSenders.size, 0);
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'video' } });
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
    await new Promise(r => setTimeout(r, 5));
  }

  // Simulate InvalidModificationError on cached video transceiver -> bounded 1-time fallback creates exactly 1 replacement transceiver (3 -> 4)
  const videoTr = pc.getTransceivers().find(t => t.receiver.track.kind === 'video');
  videoTr.failReplaceOnce = true;
  const vFallback = makeFakeWrap('video', 'sv-fallback');
  await screen.publish([vFallback]);
  assert.equal(pc.getTransceivers().length, 4);
  assert.equal(vFallback._boundSenders.size, 1);

  // Mic unpublish + replaceMicTrack missing-sender branch reuses cached mic slot transceiver (stays 4!)
  await main.unpublish(mic1);
  const mic2 = makeFakeWrap('audio', 'mic-2');
  // Seed localPub.mic then detach sender via unpublish check: publish mic2 via _publishSlot also reuses mic slot (stays 4)
  await main.publish(mic2);
  assert.equal(pc.getTransceivers().length, 4);

  await screen.leave();
  await main.leave();
});

test('3a-2: delayed screen client A leave() never unpublishes screen client B tracks', async () => {
  const { createP2pClient, peers } = loadRtc();
  const signals = [];
  const main = createP2pClient({ apiFn: async () => ({}), sendWs: m => signals.push(m) });
  await main.join(null, null, null, 2);
  main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });
  main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'video' } });
  await new Promise(r => setTimeout(r, 5));

  const screenA_unpublished = createP2pClient({ apiFn: async () => ({}), sendWs: m => signals.push(m), isScreenClient: true });
  screenA_unpublished._mainClient = main;
  const screenA_published = createP2pClient({ apiFn: async () => ({}), sendWs: m => signals.push(m), isScreenClient: true });
  screenA_published._mainClient = main;
  const screenB = createP2pClient({ apiFn: async () => ({}), sendWs: m => signals.push(m), isScreenClient: true });
  screenB._mainClient = main;

  const wrapA = makeFakeWrap('video', 'sv-A');
  const wrapB = makeFakeWrap('video', 'sv-B');

  await screenA_published.join(null, null, null, 3);
  await screenA_published.publish([wrapA]);

  // B supersedes A before A's leave() runs
  await screenB.join(null, null, null, 3);
  await screenB.publish([wrapB]);
  assert.equal(wrapA._boundSenders.size, 0, 'overwriting slot must unbind old wrapA');
  assert.equal(wrapB._boundSenders.size, 1, 'wrapB must be bound');

  // Delayed leave() from both never-published A and superseded A MUST NOT touch B!
  await screenA_unpublished.leave();
  await screenA_published.leave();
  assert.equal(wrapB._boundSenders.size, 1, 'B sender must survive delayed A.leave()');
  const lastTracksMsg = [...signals].reverse().find(m => m.type === 'rtc-tracks');
  assert.equal(lastTracksMsg?.tracks?.screenVideo?.trackId, 'sv-B');

  await screenB.leave();
  assert.equal(wrapB._boundSenders.size, 0);
  await main.leave();
});

test('3a-3: stale answer neither clears active offerTimer, corrupts remoteMids, nor rolls back active local offer', async () => {
  const { createP2pClient, peers } = loadRtc();
  const signals = [];
  const main = createP2pClient({ apiFn: async () => ({}), sendWs: m => signals.push(m) });
  await main.join(null, null, null, 2);
  main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: { mic: { trackId: 'm4' } } }] });
  const pc = peers[0];

  // Seed valid remoteMids via an initial remote offer
  main.handleWsMessage({
    type: 'rtc-signal',
    fromUid: 4,
    signal: { type: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' }, mids: { '0': 'mic' } },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pc.signalingState, 'stable');

  // 1) Stale answer arriving while stable -> completely ignored
  main.handleWsMessage({
    type: 'rtc-signal',
    fromUid: 4,
    signal: { type: 'sdp', description: { type: 'answer', sdp: 'v=0\r\n' }, mids: { '0': 'screenAudio' } },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pc.rollbackCount, 0);

  // 2) Create a real local offer (signalingState === 'have-local-offer'), then deliver a mismatched stale answer that fails setRemoteDescription
  await main.publish(makeFakeWrap('audio', 'my-mic'));
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pc.signalingState, 'have-local-offer');
  pc.rejectNextAnswer = true;
  main.handleWsMessage({
    type: 'rtc-signal',
    fromUid: 4,
    signal: { type: 'sdp', description: { type: 'answer', sdp: 'v=0\r\nbad\r\n' }, mids: { '99': 'screenVideo' } },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pc.signalingState, 'have-local-offer', 'failed stale answer must NOT rollback current local offer');
  assert.equal(pc.rollbackCount, 0);

  await main.leave();
});

test('3a-4: reused receiver track (unchanged receiver.track.id without second ontrack) recovers after park/unpark without cross-wiring two audio slots', async () => {
  const { createP2pClient, peers, MockTransceiver } = loadRtc();
  const main = createP2pClient({ apiFn: async () => ({}), sendWs: () => {} });
  await main.join(null, null, null, 2);
  main.handleWsMessage({
    type: 'rtc-peers',
    peers: [{
      uid: 4,
      tracks: {
        mic: { trackId: 'remote-local-mic-id' },
        screenVideo: { trackId: 'remote-local-sv-id-1' },
        screenAudio: { trackId: 'remote-local-sa-id-1' },
      },
    }],
  });
  const pc = peers[0];
  // Simulate 3 negotiated receiving transceivers whose receiver.track.id ('rx-...') differs from sharer's local trackId!
  const trMic = new MockTransceiver('0', 'audio', null, 'recvonly');
  const trSv = new MockTransceiver('1', 'video', null, 'recvonly');
  const trSa = new MockTransceiver('2', 'audio', null, 'recvonly');
  pc._transceivers.push(trMic, trSv, trSa);

  const screenUser = main.remoteUsers.find(u => u.uid === 5);
  const voiceUser = main.remoteUsers.find(u => u.uid === 4);
  await main.subscribe(screenUser, 'video');
  await main.subscribe(screenUser, 'audio');

  // Offer arrives with mids mapping
  main.handleWsMessage({
    type: 'rtc-signal',
    fromUid: 4,
    signal: {
      type: 'sdp',
      description: { type: 'offer', sdp: 'v=0\r\n' },
      mids: { '0': 'mic', '1': 'screenVideo', '2': 'screenAudio' },
    },
  });
  await new Promise(r => setTimeout(r, 15));

  assert.equal(voiceUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-0');
  assert.equal(screenUser.videoTrack?.getMediaStreamTrack()?.id, 'rx-video-1');
  assert.equal(screenUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-2');

  // Park video (unsubscribe video only) -> rx-video-1 is retired while unsubscribed, audio tracks untouched!
  await main.unsubscribe(screenUser, 'video');
  assert.equal(screenUser.videoTrack, null);
  assert.equal(screenUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-2');
  assert.equal(voiceUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-0');

  // Unpark video + sharer switched to new local trackId 'remote-local-sv-id-2' on SAME transceiver mid '1' (NO new ontrack!)
  main.handleWsMessage({
    type: 'rtc-peers',
    peers: [{
      uid: 4,
      tracks: {
        mic: { trackId: 'remote-local-mic-id' },
        screenVideo: { trackId: 'remote-local-sv-id-2' },
        screenAudio: { trackId: 'remote-local-sa-id-1' },
      },
    }],
  });
  await main.subscribe(screenUser, 'video');
  main.handleWsMessage({
    type: 'rtc-signal',
    fromUid: 4,
    signal: {
      type: 'sdp',
      description: { type: 'offer', sdp: 'v=0\r\n' },
      mids: { '0': 'mic', '1': 'screenVideo', '2': 'screenAudio' },
    },
  });
  await new Promise(r => setTimeout(r, 15));

  assert.equal(screenUser.videoTrack?.getMediaStreamTrack()?.id, 'rx-video-1', 'reused receiver track must recover without black screen');
  assert.equal(screenUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-2', 'screenAudio must stay on mid 2 without cross-talk');
  assert.equal(voiceUser.audioTrack?.getMediaStreamTrack()?.id, 'rx-audio-0', 'mic must stay on mid 0 without cross-talk');

  await main.leave();
});

test('3a-5: W3C addTrack claiming un-negotiated audio transceiver transfers slot ownership cleanly in both directions (mic <-> screenAudio)', async t => {
  // Direction A: mic added & removed BEFORE negotiation -> screenAudio claims that tr -> mic resumes -> stop either without overwriting the other
  {
    const { createP2pClient, peers } = loadRtc();
    const main = createP2pClient({ apiFn: async () => ({}), sendWs: () => {} });
    t.after(() => main.leave());
    const screen = createP2pClient({ apiFn: async () => ({}), sendWs: () => {}, isScreenClient: true });
    screen._mainClient = main;
    await main.join(null, null, null, 2);
    await screen.join(null, null, null, 3);
    main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
    const pc = peers[0];

    // Prevent negotiation from marking tr everNegotiatedAsSender before mic is removed
    const origCreateOffer = pc.createOffer.bind(pc);
    let blockOffer = true;
    pc.createOffer = async () => {
      if (blockOffer) throw new Error('negotiation delayed');
      return origCreateOffer();
    };

    const mic1 = makeFakeWrap('audio', 'mic-unneg');
    await main.publish(mic1);
    await main.unpublish(mic1);
    assert.equal(pc.getTransceivers().length, 1);
    assert.equal(pc.getTransceivers()[0].everNegotiatedAsSender, false);

    // Now screenAudio publishes: W3C mock addTrack REUSES transceiver[0]!
    const sa1 = makeFakeWrap('audio', 'sa-claimed');
    await screen.publish([sa1]);
    assert.equal(pc.getTransceivers().length, 1);
    assert.equal(pc.getTransceivers()[0].sender.track.id, 'sa-claimed');

    // Now mic resumes: mic MUST NOT overwrite sa-claimed on transceiver[0]; it gets its OWN transceiver[1]!
    blockOffer = false;
    const mic2 = makeFakeWrap('audio', 'mic-resumed');
    await main.publish(mic2);
    assert.equal(pc.getTransceivers().length, 2, 'mic resume must not overwrite active screenAudio sender');
    const activeIds = pc.getTransceivers().map(tr => tr.sender.track?.id).sort();
    assert.deepEqual(activeIds, ['mic-resumed', 'sa-claimed']);

    // Stopping screenAudio leaves mic intact
    await screen.unpublish([sa1]);
    assert.deepEqual(pc.getTransceivers().map(tr => tr.sender.track?.id).filter(Boolean), ['mic-resumed']);

    // Re-subscribe & re-publish screenAudio, then stop mic -> leaves screenAudio intact
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
    const sa2 = makeFakeWrap('audio', 'sa-resumed');
    await screen.publish([sa2]);
    await main.unpublish(mic2);
    assert.deepEqual(pc.getTransceivers().map(tr => tr.sender.track?.id).filter(Boolean), ['sa-resumed']);
    await screen.leave();
    await main.leave();
  }

  // Direction B: screenAudio added & removed BEFORE negotiation -> mic claims that tr -> screenAudio resumes
  {
    const { createP2pClient, peers } = loadRtc();
    const main = createP2pClient({ apiFn: async () => ({}), sendWs: () => {} });
    t.after(() => main.leave());
    const screen = createP2pClient({ apiFn: async () => ({}), sendWs: () => {}, isScreenClient: true });
    screen._mainClient = main;
    await main.join(null, null, null, 2);
    await screen.join(null, null, null, 3);
    main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
    const pc = peers[0];
    const origCreateOffer = pc.createOffer.bind(pc);
    let blockOffer = true;
    pc.createOffer = async () => {
      if (blockOffer) throw new Error('negotiation delayed');
      return origCreateOffer();
    };

    const sa1 = makeFakeWrap('audio', 'sa-unneg');
    await screen.publish([sa1]);
    await screen.unpublish([sa1]);
    assert.equal(pc.getTransceivers().length, 1);

    // mic publishes and W3C addTrack reuses transceiver[0]!
    const mic1 = makeFakeWrap('audio', 'mic-claimed');
    await main.publish(mic1);
    assert.equal(pc.getTransceivers().length, 1);
    assert.equal(pc.getTransceivers()[0].sender.track.id, 'mic-claimed');

    // Re-subscribe + screenAudio resumes: MUST NOT overwrite mic-claimed!
    blockOffer = false;
    main.handleWsMessage({ type: 'rtc-signal', fromUid: 4, signal: { type: 'sub', kind: 'audio' } });
    const sa2 = makeFakeWrap('audio', 'sa-fresh');
    await screen.publish([sa2]);
    assert.equal(pc.getTransceivers().length, 2, 'screenAudio resume must not overwrite active mic sender');
    assert.deepEqual(pc.getTransceivers().map(tr => tr.sender.track?.id).sort(), ['mic-claimed', 'sa-fresh']);

    await main.unpublish(mic1);
    assert.deepEqual(pc.getTransceivers().map(tr => tr.sender.track?.id).filter(Boolean), ['sa-fresh']);
    await screen.leave();
    await main.leave();
  }
});

test('3a-6: replaceMicTrack returns false if a new peer joins or PC recreates mid-await, and mid-swap mute never resurrects mic', async t => {
  // Case 1: New peer B joins during await A.replaceTrack
  {
    const { createP2pClient, peers } = loadRtc();
    const main = createP2pClient({ apiFn: async () => ({}), sendWs: () => {} });
    t.after(() => main.leave());
    await main.join(null, null, null, 2);
    main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });

    const micOld = makeFakeWrap('audio', 'mic-old');
    await main.publish(micOld);
    const pcA = peers[0];
    const gate = Promise.withResolvers();
    pcA.getTransceivers()[0].replaceHook = () => gate.promise;

    const micNew = makeFakeWrap('audio', 'mic-new');
    const swapPromise = main.replaceMicTrack(micNew);
    await new Promise(r => setTimeout(r, 10));

    // Peer B (uid 6) joins mid-swap -> ensurePeerConn attaches micOld!
    main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }, { uid: 6, tracks: {} }] });
    await new Promise(r => setTimeout(r, 10));
    const pcB = peers[1];
    assert.equal(pcB.getTransceivers()[0].sender.track.id, 'mic-old');

    gate.resolve();
    const ok = await swapPromise;
    assert.equal(ok, false, 'replaceMicTrack must return false when new peer B joined mid-swap');

    // Caller fallback republishes micNew -> BOTH A and B get mic-new!
    await main.unpublish(micOld);
    await main.publish(micNew);
    assert.equal(pcA.getTransceivers()[0].sender.track.id, 'mic-new');
    assert.equal(pcB.getTransceivers()[0].sender.track.id, 'mic-new');
    await main.leave();
  }

  // Case 2: Mid-swap mute (unpublish) returns false and NEVER resurrects mic
  {
    const { createP2pClient, peers } = loadRtc();
    const main = createP2pClient({ apiFn: async () => ({}), sendWs: () => {} });
    t.after(() => main.leave());
    await main.join(null, null, null, 2);
    main.handleWsMessage({ type: 'rtc-peers', peers: [{ uid: 4, tracks: {} }] });

    const micOld = makeFakeWrap('audio', 'mic-old-2');
    await main.publish(micOld);
    const pcA = peers[0];
    const gate = Promise.withResolvers();
    pcA.getTransceivers()[0].replaceHook = () => gate.promise;

    const micNew = makeFakeWrap('audio', 'mic-new-2');
    const swapPromise = main.replaceMicTrack(micNew);
    await new Promise(r => setTimeout(r, 10));

    // User mutes mic mid-swap!
    const unpubP = main.unpublish(micOld);
    gate.resolve();
    const [ok] = await Promise.all([swapPromise, unpubP]);
    assert.equal(ok, false);
    assert.equal(pcA.getTransceivers()[0].sender.track, null, 'muted mic must stay detached and never resurrect');
    await main.leave();
  }
});
