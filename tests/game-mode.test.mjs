import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
function section(a, b) {
  const start = src.indexOf(a);
  const end = src.indexOf(b, start + 1);
  assert.ok(start >= 0 && end > start);
  return src.slice(start, end);
}
const noop = () => {};
function setup() {
  const changes = [];
  const video = { id: 'screen' };
  const audio = { isPlaying: true, setVolume: noop };
  const user = { uid: 3, hasAudio: true, hasVideo: true, videoTrack: video, audioTrack: audio };
  const r = {
    joined: true, sync: Promise.resolve(),
    client: {
      remoteUsers: [user],
      unsubscribe(u, kind) { changes.push('stop ' + kind); u[kind + 'Track'] = null; },
      subscribe(u, kind) { changes.push('start ' + kind); u[kind + 'Track'] = video; },
    },
  };
  let pending;
  let focus = false;
  const ctx = {
    document: { hasFocus: () => focus, addEventListener: noop }, window: { addEventListener: noop },
    setTimeout(fn, delay) { assert.equal(delay, 5000); pending = fn; return 1; },
    clearTimeout() { pending = null; },
    prefs: { backgroundAudio: true, aiDenoise: true }, AudioWorkletNode: class {},
    room: r, wants: '3', shown: '3', multiAudioTarget: null, sources: noop, roster: noop, clearMultiVideoGrid: noop,
    ownsScreen: () => false, isIgnoredRemoteUid: () => false, isScreen: uid => uid % 2 === 1,
    supportsSinkId: false, effectiveScreenVolume: () => 100, video: track => { ctx.display = track; },
    $: () => null, noteError: e => { throw e; },
  };
  vm.runInNewContext(section('function roomInBackground()', 'function bind(r, client, screen)') +
    section('function shouldUseAiDenoise()', 'function createMicAudioContext('), ctx);
  return { ctx, changes, r, user, video,
    setFocus(active) { focus = active; ctx.syncBackgroundVideo(); },
    expire() { pending?.(); },
  };
}

test('game mode bypasses local AI without overwriting the personal preference', () => {
  const { ctx } = setup();
  assert.equal(ctx.shouldUseAiDenoise(), true);
  ctx.prefs.gameMode = true;
  assert.equal(ctx.shouldUseAiDenoise(), false);
  assert.equal(ctx.prefs.aiDenoise, true);
  ctx.prefs.gameMode = false;
  assert.equal(ctx.shouldUseAiDenoise(), true);
});

test('background still receives sound, focus restores only the selected video', async () => {
  const { r, ctx, changes, setFocus, expire, video } = setup();
  setFocus(false);
  assert.deepEqual(changes, []);
  expire();
  await r.sync;
  assert.deepEqual(changes, ['stop video']);
  assert.equal(ctx.display, null);
  setFocus(true);
  await r.sync;
  assert.deepEqual(changes, ['stop video', 'start video']);
  assert.equal(ctx.display, video);
});

test('short blur, PiP, remote control, opt-out and room changes never park the stream', async () => {
  for (const reason of ['focus', 'pip', 'remote', 'disabled', 'left']) {
    const { r, ctx, changes, setFocus, expire } = setup();
    setFocus(false);
    if (reason === 'focus') setFocus(true);
    if (reason === 'pip') ctx.document.pictureInPictureElement = {};
    if (reason === 'remote') r.rcState = { role: 'viewer' };
    if (reason === 'disabled') ctx.prefs.backgroundAudio = false;
    if (reason === 'left') ctx.room = null;
    expire();
    await r.sync;
    assert.ok(!r.videoParked, reason);
    assert.deepEqual(changes, []);
  }
});

test('cancel pending P2P video even before the first frame arrives', async () => {
  const { r, changes, user, setFocus, expire } = setup();
  user.videoTrack = null;
  r.client.hasScreenSubscription = (_, kind) => kind === 'video';
  setFocus(false);
  expire();
  await r.sync;
  assert.deepEqual(changes, ['stop video']);
});

test('burst of room events shares a single reconciliation, with a follow-up during async work', async () => {
  const { ctx, r } = setup();
  const pending = Promise.withResolvers();
  let count = 0;
  ctx.reconcile = async () => { if (++count === 1) await pending.promise; };
  for (let i = 0; i < 20; i++) ctx.schedule(r);
  await Promise.resolve();
  assert.equal(count, 1);
  for (let i = 0; i < 20; i++) ctx.schedule(r);
  pending.resolve();
  await r.sync;
  assert.equal(count, 2);
});

const rtcSource = readFileSync(new URL('../public/webrtc-rtc.js', import.meta.url), 'utf8');
async function mockPeers() {
  const messages = [], connections = [];
  class Peer {
    constructor() { this.connectionState = 'connected'; connections.push(this); }
    close() { this.connectionState = 'closed'; }
  }
  const { createP2pClient } = vm.runInNewContext(rtcSource.replace(/^export /gm, '') +
    '\n({createP2pClient})', { RTCPeerConnection: Peer, setTimeout, clearTimeout });
  const client = createP2pClient({ apiFn:async()=>({}), sendWs:msg=>messages.push(msg) });
  await client.join(null, null, null, 2);
  const publish = tracks => client.handleWsMessage({type:'rtc-peers', peers:[{ uid:4, tracks }]});
  const streams = {screenVideo:{trackId:'video'},screenAudio:{trackId:'audio'}};
  publish(streams);
  return { client, connections, messages, publish, streams, user:client.remoteUsers.find(u=>u.uid===5) };
}

test('an ended share cannot silently resubscribe on reconnect, including missing first frame',async()=>{
  const {client, user, messages, publish, streams}=await mockPeers();
  await client.subscribe(user,'video');
  await client.subscribe(user,'audio');
  publish({screenVideo:streams.screenVideo});
  assert.equal(client.hasScreenSubscription(5,'audio'),false);
  assert.equal(client.hasScreenSubscription(5,'video'),true);
  publish({});
  messages.length=0;
  client.reannounce();
  assert.equal(messages.filter(m=>m.signal?.type==='sub').length,0);
  await client.leave();
});

test('late video after parking is ignored, next subscription still plays, audio remains intact',async()=>{
  const {client,user,connections}=await mockPeers();
  const incoming = kind=>connections[0].ontrack({track:{kind,id:kind,readyState:'live',addEventListener:noop,removeEventListener:noop}});
  await client.subscribe(user,'audio');
  await client.subscribe(user,'video');
  incoming('audio');
  const audio=user.audioTrack;
  assert.ok(audio);
  await client.unsubscribe(user,'video');
  incoming('video');
  assert.equal(user.videoTrack,null);
  assert.equal(user.audioTrack,audio);
  await client.subscribe(user,'video');
  incoming('video');
  assert.ok(user.videoTrack);
  assert.equal(user.audioTrack,audio);
  await client.leave();
  assert.equal(client.hasScreenSubscription(5,'audio'),false);
});

test('switching away during a delayed subscribe does not start the obsolete stream',async()=>{
  const {ctx,r,user}=setup();
  const gate=Promise.withResolvers();
  ctx.wants='3';
  user.audioTrack=null;
  let played=0;
  r.client.subscribe=async()=>{await gate.promise;user.audioTrack={setVolume:noop,play(){played++}};};
  const pending=ctx.reconcile(r);
  ctx.wants='none';
  gate.resolve();
  await pending;
  assert.equal(played,0);
  assert.equal(ctx.display,undefined);
});

test('cached speaking badges, rows and cards follow mute changes without scanning the DOM',()=>{
  const element=()=>({dataset:{mic:'true'},lit:false,hasAttribute(){return this.lit;},
    toggleAttribute(k,v){this.lit=v;},setAttribute(k,v){this[k]=v;}});
  const view={row:element(),card:element(),micBadge:element()};
  const r={joined:true,speaking:new Set([4]),profiles:new Map(),memberViews:new Map([[4,view]])};
  const ctx={prefs:{},t:key=>key};
  vm.runInNewContext(section('function updateSpeakingUI(', 'let menuTargetUid'),ctx);
  ctx.updateSpeakingUI(r);
  assert.ok(Object.values(view).every(el=>el.lit));
  assert.equal(view.micBadge.title,'memberSpeaking');
  r.profiles.set(4,{serverMuted:true});
  ctx.updateSpeakingUI(r);
  assert.equal(view.micBadge.title,'serverMutedBadge');
  assert.equal(view.micBadge['aria-label'],'serverMutedBadge');
  assert.ok(Object.values(view).every(el=>!el.lit));
  r.profiles.clear();
  r.speaking.clear();
  view.card=element();
  ctx.updateSpeakingUI(r);
  assert.equal(view.card.lit,false);
});

test('speaking glow decays to zero, follows a rebuilt card and releases idle and departed speakers',()=>{
  const vibe=readFileSync(new URL('../public/vibe.js',import.meta.url),'utf8');
  const start=vibe.indexOf('  const smoothEnergy =');
  const end=vibe.indexOf('  // ===',start);
  assert.ok(start>=0 && end>start);
  let reads=0,ambient=0,music=0;
  const makeView=()=>({card:{style:{setProperty(k,v){this.energy=Number(v);}},
    classList:{toggle(k,v){this.peak=v;}}}});
  const views=new Map([[4,makeView()],[6,makeView()]]);
  const r={joined:true,memberViews:{get(uid){reads++;return views.get(uid);}}};
  const ctx={getRoom:()=>r,document:{},$:()=>null,updateAmbientDucking:()=>ambient++,
    musicBot:{onSpeakingChanged:()=>music++}};
  vm.runInNewContext(vibe.slice(start,end),ctx);
  const sample=(level=0)=>ctx.onAudioLevels(level?new Map([[4,level]]):new Map(),level>0);
  for(let i=0;i<8;i++)sample(1);
  assert.equal(views.get(4).card.classList.peak,true);
  assert.equal(views.get(6).card.style.energy,undefined);
  views.set(4,makeView());
  sample(1);
  assert.equal(views.get(4).card.classList.peak,true);
  for(let i=0;i<25;i++)sample();
  assert.equal(views.get(4).card.style.energy,0);
  assert.equal(views.get(4).card.classList.peak,false);
  reads=0;
  for(let i=0;i<750;i++)sample();
  assert.equal(reads,0);
  assert.equal(ambient,784);
  assert.equal(music,784);
  sample(0.04);
  views.delete(4);
  sample();
  reads=0;
  sample();
  assert.equal(reads,0);
});

test('game mode can release and recreate meters without muting or closing the original input',()=>{
  let reads=0, disconnects=0;
  class AudioContext {
    state='running';
    createMediaStreamSource(){return {connect:noop,disconnect(){disconnects++}};}
    createAnalyser(){return {getByteTimeDomainData(a){reads++;a.fill(136);},disconnect:noop};}
  }
  const AudioTrack=vm.runInNewContext(rtcSource.replace(/^export /gm, '')+'\nWebRtcAudioTrack',
    {window:{AudioContext},MediaStream:class {}});
  const input={enabled:true,readyState:'live'};
  const mic=new AudioTrack(input,true);
  for(let i=0;i<20;i++){
    assert.ok(mic.getVolumeLevel()>0);
    mic.releaseLevelMeter();
    mic.releaseLevelMeter();
    assert.ok(input.enabled);
  }
  assert.equal(reads,20);
  assert.equal(disconnects,20);
});

test('member views survive identical rosters and invalidate changed profiles, role and language',()=>{
  const ctx={document:{documentElement:{lang:'zh-TW'}},shown:null,
    isRoomHost:r=>r.host,displayName:(_,id)=>String(id),memberPresenceMap:new Map()};
  vm.runInNewContext(section('function prepareMemberViews(', 'function syncChildNodes('),ctx);
  const r={profiles:new Map([[4,{avatar:'a'}]]),host:true};
  const members=[{uid:2,self:true},{uid:4,mic:true}];
  ctx.prepareMemberViews(r,members);
  const prev=r.memberViews;
  for(let i=0;i<100;i++)ctx.prepareMemberViews(r,members);
  assert.equal(prev.get(4),r.memberViews.get(4));
  r.profiles.get(4).avatar='b';
  ctx.prepareMemberViews(r,members);
  assert.notEqual(prev.get(4),r.memberViews.get(4));
  assert.equal(prev.get(2),r.memberViews.get(2));
  r.host=false;
  ctx.prepareMemberViews(r,members);
  assert.notEqual(prev.get(2),r.memberViews.get(2));
  const self=r.memberViews.get(2);
  ctx.document.documentElement.lang='en';
  ctx.prepareMemberViews(r,members.slice(0,1));
  assert.notEqual(self,r.memberViews.get(2));
  assert.equal(r.memberViews.size,1);
});


test('desktop capture picker releases previews and ignores stale requests after closing',async()=>{
  const elements = new Map();
  const $ = id => {
    if(!elements.has(id))elements.set(id,{
      children:[],addEventListener:noop,removeEventListener:noop,
      showModal(){this.open=true;},close(){this.open=false;},
      replaceChildren(...nodes){this.children=nodes;},setAttribute:noop,
      insertBefore(el){this.children.push(el);el.remove=()=>this.children.splice(this.children.indexOf(el),1);},
    });
    return elements.get(id);
  };
  const grid=$('captureGrid');
  const gate=Promise.withResolvers();
  let sources=gate.promise;
  const ctx={$,t:String,desktopApp:{listSources:()=>sources},
    document:{createElement:()=>({append:noop,appendChild:noop,setAttribute(k,v){this[k]=v;},getAttribute(k){return this[k];}})},
    noteError:noop,shareQualitySelect:null,shareQuality:'720p60',setInterval:()=>1,clearInterval:noop};
  vm.runInNewContext(section('function syncChildNodes(', 'function renderVoiceGrid(')+
    section('async function chooseElectronSource()', 'async function share()'),ctx);
  const old=ctx.chooseElectronSource();
  $('cancelSourceBtn').onclick();
  assert.equal(await old,null);
  const entry=id=>({id,name:id,kind:'screen'});
  sources=[entry('a'),entry('b')];
  const fresh=ctx.chooseElectronSource();
  gate.resolve([entry('old')]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(grid.children.length,2);
  const first=grid.children[0];
  grid.children[1].onclick();
  sources=[entry('a')];
  await $('refreshSources').onclick();
  await $('refreshSources').onclick();
  assert.equal($('confirmSourceBtn').disabled,true);
  assert.equal(grid.children[0],first);
  first.onclick();
  first.ondblclick();
  assert.equal((await fresh).id,'a');
  assert.equal(grid.children.length,0);
});

test('hidden game mode stops idle meters, wakes for music ducking and resumes the visible voice ring',()=>{
  let clock=1000, needsDucking=false, raw=0, reads=0, released=0, paint=0;
  const levels=[], intervals=new Map();
  const audioTrack={getVolumeLevel(){reads++;return raw;},releaseLevelMeter(){released++;}};
  const user={uid:4,hasAudio:true,audioTrack};
  const r={joined:true,engine:'p2p',uid:2,speaking:new Set(),profiles:new Map(),client:{remoteUsers:[user]}};
  const ctx={r,document:{hidden:true},prefs:{gameMode:true},desktopApp:null,
    stale:()=>false,Date:{now:()=>clock},roomInBackground:()=>ctx.document.hidden,
    isNativeAgoraVoice:()=>false,isScreen:()=>false,isIgnoredRemoteUid:()=>false,
    SPEAKING_HOLD_MS:300,SPEAKING_LEVEL_ON:0.08,normalizeAudioLevel:(_,v)=>v,
    setInterval(fn,ms){intervals.set(fn,ms);return fn;},clearInterval:fn=>intervals.delete(fn),
    $:()=>null,updateSpeakingUI:()=>paint++,
    vibeMod:{needsSpeechLevels:()=>needsDucking,onAudioLevels:(map,active)=>levels.push([map?.size,active])}};
  vm.runInNewContext(section('// Keep the fast detector', "client.on('user-joined'"),ctx);
  const sample=()=>{clock+=intervals.get(r.vadTimer);r.vadTimer();};
  for(let i=0;i<120;i++)sample();
  assert.equal(intervals.get(r.vadTimer),500);
  assert.equal(reads,0);
  assert.equal(released,1);
  assert.equal(paint,0);
  needsDucking=true;
  raw=0.8;
  sample();
  assert.equal(intervals.get(r.vadTimer),80);
  assert.deepEqual(levels.at(-1),[undefined,true]);
  raw=0;
  for(let i=0;i<5;i++)sample();
  assert.deepEqual(levels.at(-1),[undefined,false]);
  needsDucking=false;
  sample();
  assert.equal(released,2);
  ctx.document.hidden=false;
  raw=0.6;
  sample();
  assert.equal(intervals.size,1);
  assert.equal(intervals.get(r.vadTimer),80);
  assert.deepEqual(levels.at(-1),[1,true]);
  assert.ok(r.speaking.has(4));
  r.leaving=true;
  const before=reads;
  sample();
  assert.equal(reads,before);
});
