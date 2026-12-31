import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../public/webrtc-rtc.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const media = id => ({ id, readyState: 'live', addEventListener() {}, removeEventListener() {} });

async function fixture(onPull) {
  const closed = [], pulls = [], published = [], timers = new Set();
  let pc;
  class Peer {
    connectionState = 'connected';
    signalingState = 'stable';
    receivers = [];
    constructor() { pc = this; }
    addTransceiver() { return { mid: '0' }; }
    createOffer() { return { type: 'offer', sdp: '' }; }
    createAnswer() { return { type: 'answer', sdp: '' }; }
    setLocalDescription(desc) { this.localDescription = desc; }
    setRemoteDescription(desc) { this.ontrack({ transceiver: {mid: desc.mid}, track: media('early') }); }
    getTransceivers() { return this.receivers; }
    close() { this.connectionState = 'closed'; }
  }
  const factory = vm.runInNewContext(code.replace(/^export /gm, '') + '\ncreateCloudflareSfuClient', {
    window: {}, document: { createElement: () => ({ captureStream: () => ({getVideoTracks: () => [{}]}) }) },
    RTCPeerConnection: Peer, RTCSessionDescription: class { constructor(desc) {Object.assign(this, desc);} },
    setTimeout(fn, ms) { const t = setTimeout(fn, ms); timers.add(t); return t; },
    clearTimeout(t) { clearTimeout(t); timers.delete(t); },
  });
  const client = factory({sendWs() {}, async apiFn(path, {action, payload}) {
    if (action === 'new') return {sessionId: 'self'};
    if (action === 'tracksClose') closed.push(payload.tracks[0].mid);
    if (action === 'tracksNew' && payload.tracks[0].location === 'remote') {
      pulls.push(payload.tracks[0]);
      const mid = String(pulls.length);
      if (onPull) return onPull(mid, pc);
      pc.receivers.push({mid, receiver: {track: media(mid)}});
      return { tracks: [{mid}] };
    }
    return {};
  }});
  await client.join(null, null, null, 2);
  client.on('user-published', (u, kind) => published.push([u.uid,kind]));
  const peers = sessionId => {
    const tracks = Object.fromEntries(['mic', 'screenAudio', 'screenVideo'].map(trackName =>
      [trackName, {sessionId, trackName}]));
    client.handleWsMessage({type:'rtc-peers', peers: sessionId ? [{uid: 4, tracks}] : []});
  };
  peers('a');
  return {client, pc, peers, pulls, closed, published, timers};
}

test('SFU replaces all three sources on session change, ignores a duplicate roster', async () => {
  const {client, peers, pulls, closed, published} = await fixture();
  const [mic, screen] = client.remoteUsers;
  const subscribe = () => Promise.all([client.subscribe(mic, 'audio'), client.subscribe(screen, 'audio'), client.subscribe(screen, 'video')]);
  await subscribe();
  peers('a');
  await subscribe();
  assert.equal(published.length, 3);
  assert.equal(pulls.length, 3);
  peers('b');
  assert.equal(published.length, 6);
  assert.equal(mic.audioTrack, null);
  assert.equal(screen.audioTrack, null);
  assert.equal(screen.videoTrack, null);
  await subscribe();
  assert.deepEqual(closed.sort(), ['1','2','3']);
  assert.deepEqual(pulls.map(p => p.sessionId), ['a','a','a','b','b','b']);
  assert.ok(mic.audioTrack && screen.videoTrack && screen.audioTrack);
  await client.leave();
});

test('SFU discards a late pull even when the same source name comes back', async () => {
  const gate = Promise.withResolvers();
  const {client, peers, closed, timers} = await fixture(() => gate.promise);
  const [mic] = client.remoteUsers;
  const req = client.subscribe(mic, 'audio');
  await tick();
  peers('b');
  peers('a');
  gate.resolve({tracks:[{mid:'1'}]});
  await req;
  assert.equal(mic.audioTrack, null);
  assert.deepEqual(closed, ['1']);
  assert.equal(timers.size, 0);
  await client.leave();
});

test('SFU cancels a missing receiver on departure and protects a rejoined user with the same UID', async () => {
  const {client, peers, timers, closed} = await fixture(mid => mid === '1'
    ? {tracks:[{mid}]} : {tracks:[{mid}], requiresImmediateRenegotiation:true, sessionDescription:{mid}});
  const [old] = client.remoteUsers;
  const req = client.subscribe(old, 'audio');
  await tick();
  assert.equal(timers.size, 1);
  peers(null);
  assert.equal(timers.size, 0);
  peers('b');
  const [fresh] = client.remoteUsers;
  await req;
  await client.subscribe(fresh, 'audio');
  await client.unsubscribe(old, 'audio');
  assert.equal(fresh.audioTrack.getMediaStreamTrack().id, 'early');
  assert.deepEqual(closed, ['1']);
  await client.leave();
});

test('SFU leave while tracksNew is in flight cannot start another receiver timeout', async () => {
  const gate = Promise.withResolvers();
  const {client, timers} = await fixture(() => gate.promise);
  const [mic] = client.remoteUsers;
  const req = client.subscribe(mic, 'audio');
  await tick();
  await client.leave();
  gate.resolve({tracks:[{mid:'1'}]});
  await tick();
  assert.equal(timers.size, 0);
  await req;
  assert.equal(mic.audioTrack, null);
});

test('an old SFU reset is ignored after the replacement session has joined', async()=>{
  const {client}=await fixture();
  let resets=0;
  client.on('sfu-session-reset',()=>resets++);
  client.handleWsMessage({type:'sfu-reset',staleSessionId:'old'});
  assert.equal(resets,0);
  client.handleWsMessage({type:'sfu-reset',staleSessionId:'self'});
  assert.equal(resets,1);
  client.handleWsMessage({type:'sfu-reset'});
  assert.equal(resets,2);
  await client.leave();
});

test('SFU overlapping failure notifications coalesce and leave cancels the retry timer', async()=>{
  const {client,pc,timers}=await fixture();
  pc.connectionState='failed';
  pc.onconnectionstatechange();
  pc.onconnectionstatechange();
  await client.recoverConnection(true);
  assert.equal(client.connectionState,'RECONNECTING');
  assert.equal(timers.size,1);
  await client.leave();
  assert.equal(timers.size,0);
});
