import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const roomSource = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
const i18nSource = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');

function extractShareFn() {
  const start = roomSource.indexOf('async function share() {');
  const end = roomSource.indexOf('\nconst finite =', start);
  assert.ok(start > 0 && end > start, 'could not locate share() in room.js');
  return roomSource.slice(start, end);
}

function makeTrack(id) {
  return {
    id,
    closed: false,
    on() {},
    close() { this.closed = true; },
  };
}

function runShareHarness({ picked, desktopApp, createLoopbackResult = null, createScreenResult = null }) {
  const calls = {
    loopbackArgs: [],
    prepareCaptureArgs: [],
    createScreenArgs: [],
    published: [],
    notes: [],
    errors: [],
    wrappedSystemAudio: 0,
  };
  const screenClient = {
    async join() {},
    async publish(tracks) { calls.published.push(tracks); },
    async leave() {},
  };
  const r = {
    joined: true,
    leaving: false,
    engine: 'p2p',
    channel: 'ch1',
    session: 's1',
    uid: 2,
    screen: null,
  };
  const ctx = {
    room: r,
    desktopApp,
    prefs: { codec: 'h264', optMode: 'detail' },
    shareQuality: '720p60',
    shareProfiles: { '720p60': { width: 1280, height: 720, fps: 60 } },
    shareQualitySelect: null,
    settingsShareQualitySelect: null,
    shareQualityKey: 'q',
    IS_IOS_DEVICE: false,
    wants: 'none',
    sessionStorage: { setItem() {} },
    t: k => k,
    chooseElectronSource: async () => picked,
    stopScreen: async () => { r.screen = null; },
    createDesktopLoopbackAudioTrack: async (engine, id, isolate) => {
      calls.loopbackArgs.push({ engine, id, isolate });
      return typeof createLoopbackResult === 'function' ? createLoopbackResult() : createLoopbackResult;
    },
    shareEncoding: q => ({ q }),
    createScreenTrackForEngine: async (engine, opts, audioMode) => {
      calls.createScreenArgs.push({ engine, opts, audioMode });
      return typeof createScreenResult === 'function' ? createScreenResult() : createScreenResult;
    },
    wrapScreenAudioWithGain: async (_engine, a) => {
      calls.wrappedSystemAudio++;
      return a;
    },
    createRtcClientForEngine: () => screenClient,
    bind: () => {},
    updateCodecHint: () => {},
    stopRemoteControl: () => {},
    sendRoomWs: () => {},
    sendRcReady: () => {},
    clearDesktopStageOverlay: () => {},
    sfx: { streamOn() {} },
    updateStreamViewersUI: () => {},
    noteKey: key => calls.notes.push(key),
    noteError: err => calls.errors.push(err),
    schedule: () => {},
    measure: () => {},
    api: async () => ({}),
  };
  vm.runInNewContext(extractShareFn() + '\nthis.share = share;', ctx);
  return { share: ctx.share, calls, r };
}

test('Privacy-1: window share with isolateAudio=true + loopback succeeds publishes isolated audio and prepareCapture(false)', async () => {
  const isoAudio = makeTrack('iso-audio');
  const video = makeTrack('video-1');
  const { share, calls } = runShareHarness({
    picked: { id: 'window:123:0', kind: 'window', audio: true, isolateAudio: true },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      startAudioLoopback: async () => ({ ok: true }),
      prepareCapture: async (id, audio) => { calls.prepareCaptureArgs.push({ id, audio }); return true; },
    },
    createLoopbackResult: isoAudio,
    createScreenResult: video,
  });

  await share();
  assert.deepEqual(calls.loopbackArgs, [{ engine: 'p2p', id: 'window:123:0', isolate: true }]);
  assert.deepEqual(calls.prepareCaptureArgs, [{ id: 'window:123:0', audio: false }]);
  assert.equal(calls.createScreenArgs[0].audioMode, 'disable');
  assert.deepEqual(Array.from(calls.published[0], x => x.id), ['video-1', 'iso-audio']);
  assert.deepEqual(calls.notes, ['noteShareWithAudio']);
});

test('Privacy-2: window share with isolateAudio=true + loopback failure NEVER leaks system audio and discards unexpected non-isolated track', async () => {
  const video = makeTrack('video-2');
  const straySystemAudio = makeTrack('stray-sys-audio');
  const { share, calls } = runShareHarness({
    picked: { id: 'window:456:0', kind: 'window', audio: true, isolateAudio: true },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      startAudioLoopback: async () => ({ ok: false, reason: 'anticheat' }),
      prepareCapture: async (id, audio) => { calls.prepareCaptureArgs.push({ id, audio }); return true; },
    },
    createLoopbackResult: null,
    createScreenResult: [video, straySystemAudio],
  });

  await share();
  assert.deepEqual(calls.prepareCaptureArgs, [{ id: 'window:456:0', audio: false }]);
  assert.equal(calls.createScreenArgs[0].audioMode, 'disable');
  assert.equal(straySystemAudio.closed, true, 'unexpected non-isolated audio must be closed immediately');
  assert.deepEqual(Array.from(calls.published[0], x => x.id), ['video-2'], 'must publish video-only without leaking system audio');
  assert.deepEqual(calls.notes, ['pickerIsolateFallbackNote']);
  assert.equal(calls.wrappedSystemAudio, 0);
});

test('Privacy-3: legacy desktop without startAudioLoopback still fails closed when isolateAudio=true', async () => {
  const video = makeTrack('video-3');
  const { share, calls } = runShareHarness({
    picked: { id: 'window:789:0', kind: 'window', audio: true, isolateAudio: true },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      // No startAudioLoopback (legacy .exe)
      prepareCapture: async (id, audio) => { calls.prepareCaptureArgs.push({ id, audio }); return true; },
    },
    createScreenResult: video,
  });

  await share();
  assert.equal(calls.loopbackArgs.length, 0);
  assert.deepEqual(calls.prepareCaptureArgs, [{ id: 'window:789:0', audio: false }]);
  assert.equal(calls.createScreenArgs[0].audioMode, 'disable');
  assert.deepEqual(Array.from(calls.published[0], x => x.id), ['video-3']);
  assert.deepEqual(calls.notes, ['pickerIsolateFallbackNote']);
});

test('Privacy-4: unchecking isolateAudio=false allows explicit full-system audio share cleanly', async () => {
  const video = makeTrack('video-4');
  const sysAudio = makeTrack('sys-audio');
  const { share, calls } = runShareHarness({
    picked: { id: 'window:999:0', kind: 'window', audio: true, isolateAudio: false },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      prepareCapture: async (id, audio) => { calls.prepareCaptureArgs.push({ id, audio }); return true; },
    },
    createScreenResult: [video, sysAudio],
  });

  await share();
  assert.deepEqual(calls.prepareCaptureArgs, [{ id: 'window:999:0', audio: true }]);
  assert.equal(calls.createScreenArgs[0].audioMode, 'auto');
  assert.equal(sysAudio.closed, false);
  assert.equal(calls.wrappedSystemAudio, 1);
  assert.deepEqual(Array.from(calls.published[0], x => x.id), ['video-4', 'sys-audio']);
  assert.deepEqual(calls.notes, ['noteShareWithAudio']);
});

test('Privacy-5: prepareCapture returning false or rejecting closes started customAudio without leaking helper', async () => {
  const isoA = makeTrack('iso-false');
  const h1 = runShareHarness({
    picked: { id: 'window:111:0', kind: 'window', audio: true, isolateAudio: true },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      startAudioLoopback: async () => ({ ok: true }),
      prepareCapture: async () => false,
    },
    createLoopbackResult: isoA,
    createScreenResult: makeTrack('unused'),
  });
  await h1.share();
  assert.equal(isoA.closed, true);
  assert.equal(h1.calls.createScreenArgs.length, 0);

  const isoB = makeTrack('iso-throw');
  const h2 = runShareHarness({
    picked: { id: 'window:222:0', kind: 'window', audio: true, isolateAudio: true },
    desktopApp: {
      isElectron: true,
      listSources: async () => [],
      startAudioLoopback: async () => ({ ok: true }),
      prepareCapture: async () => { throw new Error('ipc-failed'); },
    },
    createLoopbackResult: isoB,
    createScreenResult: makeTrack('unused'),
  });
  await assert.rejects(() => h2.share(), /ipc-failed/);
  assert.equal(isoB.closed, true);

  // Verify all 3 languages in i18n.js clearly state video-only fallback (never claims switched to system audio)
  assert.ok(i18nSource.includes('未能隔离窗口声音，目前只分享画面'));
  assert.ok(i18nSource.includes('未能隔離視窗聲音，目前只分享畫面'));
  assert.ok(i18nSource.includes('Could not isolate window audio; sharing video only'));
});

test('Electron Agora retries only the chosen source without audio after device startup failed',async()=>{
  const calls=[];
  const ctx={desktopApp:{isElectron:true},isAudioReadError:()=>true,
    sdk:{async createScreenVideoTrack(_spec,mode){
      calls.push(mode);
      if(mode==='auto') throw Error('Could not start audio source');
      return {id:'video-only'};
    }}};
  vm.runInNewContext(roomSource.slice(roomSource.indexOf('async function createScreenTrackForEngine('),roomSource.indexOf('// Drops only the voice route.')),ctx);
  const track=await ctx.createScreenTrackForEngine('agora',{prepareVideoOnly:()=>{calls.push('rearm');return true;}},'auto');
  assert.equal(track.id,'video-only');
  assert.deepEqual(calls,['auto','rearm','disable']);
});

test('same-engine repair during capture disposes stale tracks and allows another share',async()=>{
  let n=0;
  const audio=makeTrack('stale-audio');
  const video=makeTrack('stale-video');
  const {share,r,calls}=runShareHarness({
    picked:{id:'window:7:0',kind:'window',isolateAudio:true,audio:true},
    desktopApp:{isElectron:true,listSources(){},startAudioLoopback(){},prepareCapture:()=>true},
    createLoopbackResult:()=>n ? makeTrack('fresh-audio') : audio,
    createScreenResult:()=>{if (!n++) {r.engineEpoch=2;return video;} return makeTrack('fresh-video');},
  });
  await share();
  assert.ok(audio.closed && video.closed);
  assert.equal(r.capturePending,false);
  assert.equal(calls.published.length,0);
  await share();
  assert.equal(calls.published.length,1);
});
