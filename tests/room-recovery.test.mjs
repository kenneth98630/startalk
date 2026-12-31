import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
const noop = () => {};
function section(start, end) {
  const i = src.indexOf(start), j = src.indexOf(end, i + 1);
  assert.ok(i >= 0 && j > i, start);
  return src.slice(i, j);
}
// Exercise the shipped functions, with only the browser/RTC boundaries replaced.
function setup(overrides = {}) {
  const room = { engine:'p2p', joined:true, roomCode:'123456', client:{ kind:'p2p', unpublish:noop, publish:noop }, chatWs:{}, speaking:new Set() };
  let snap;
  const ctx = {
    room, micRecoverInFlight:false, activeMicGainNode:null, activeMicGainCtx:null,
    isCtxPaused:()=>false,lastMicRecoverAt:0, VALID_ENGINES:['p2p','cf','agora'], noteKey:noop, engineFullLabel:String,
    controls:noop, stopMicTest:noop, teardownVoice:async r => { r.client=null; r.mic=null; },
    sendRoomWs:noop, bind:noop, schedule:noop, refreshMembers:noop,
    sfx:{joinRoom:noop, micOff:noop, micOn:noop, deafen:noop}, noteError:noop, clearInterval,
    window:{}, ensureAgoraSdk:noop, api:async()=>({}), joinAgoraWithHybridSupport:noop,
    leave:async()=>{ ctx.room=null; }, setTimeout:fn=>queueMicrotask(fn),
    createRtcClientForEngine:(r,kind)=>({kind,join:noop,leave:noop}),
    isNativeAgoraVoice:()=>false, createMicTrackForEngine:()=>({ close:noop }), micTestState:null,
    localStorage:{setItem:(_,value)=>{snap=JSON.parse(value);},removeItem:()=>{snap=null;}},
    roster:noop, applyAudioVolumes:noop, populateDevices:noop, vibeMod:null, ...overrides,
  };
  vm.runInNewContext([
    section('const ACTIVE_ROOM_SNAP_KEY', 'const WEB_APP_VERSION'),
    section('async function applyEngineSwitch(', 'async function join()'),
    section('async function recoverLocalMicIfNeeded(', 'function scheduleLocalMicRecovery('),
    section('function canReplaceMic(', 'function clearDesktopStageOverlay('),
    section('async function refreshMembers(', '\n}') + '\n}',
  ].join('\n'), ctx);
  return {r:room, ctx, snap:()=>snap};
}

test('mic off persists before audio shutdown, deafen immediately persists and leave cannot resurrect',async()=>{
  const {r,ctx,snap}=setup();
  await ctx.microphone();
  assert.equal(snap().mic,true);
  const delay=Promise.withResolvers();
  ctx.stopMicTest=()=>delay.promise;
  const mute=ctx.microphone();
  assert.equal(snap().mic,false);
  delay.resolve();
  await mute;
  ctx.toggleDeafen();
  assert.equal(snap().deaf,true);
  r.leaving=true;
  ctx.clearActiveRoomSnapshot();
  ctx.saveActiveRoomSnapshot(r,true);
  assert.equal(snap(),null);
});

test('host mute while publishing closes the late track and keeps rejoin muted',async()=>{
  let closed=false;
  const {r,ctx,snap}=setup({createMicTrackForEngine:()=>({close:()=>{closed=true;}})});
  r.client.publish=()=>ctx.applySelfModerationState(r,true,true);
  await ctx.microphone();
  assert.ok(closed);
  assert.equal(snap().mic,false);
  assert.equal(snap().deaf,true);
  assert.ok(!r.mic);
});

test('two SDK failures retire the old route and leave the server room',async()=>{
  let tries=0;
  const {r,ctx}=setup({ensureAgoraSdk(){tries++;throw Error('offline');}});
  await ctx.applyEngineSwitch(r,'agora');
  assert.equal(tries,2);
  assert.equal(r.client,null);
  assert.equal(ctx.room,null);
});

test('newer host decision during backoff cancels the stale switch',async()=>{
  const waiting=Promise.withResolvers();
  const {r,ctx}=setup({
    setTimeout:(fn,ms)=>{assert.equal(ms,750);waiting.resolve(fn);},
    createRtcClientForEngine:(_,kind)=>({kind,join(){if(kind==='cf')throw Error('offline');},leave:noop}),
  });
  const attempt=ctx.applyEngineSwitch(r,'cf');
  const resume=await waiting.promise;
  await ctx.applyEngineSwitch(r,'p2p');
  resume();
  await attempt;
  assert.equal(ctx.room,r);
  assert.equal(r.client.kind,'p2p');
  assert.equal(r.engine,'p2p');
});

test('old member poll cannot undo a completed switch',async()=>{
  const req=Promise.withResolvers();
  const {r,ctx}=setup({api:()=>req.promise,syncNamesFromMap:()=>false});
  const polling=ctx.refreshMembers(r);
  ctx.refreshMembers=noop;
  await ctx.applyEngineSwitch(r,'cf');
  req.resolve({engine:'p2p'});
  await polling;
  assert.equal(r.client.kind,'cf');
  assert.equal(r.switchingEngine,null);
});

for (const operation of ['rebuildLiveMic', 'recoverLocalMicIfNeeded']) {
  test(operation + ' discards a replacement if host mutes mid-swap', async()=>{
    let closed=false;
    const {r,ctx,snap}=setup({createMicTrackForEngine:()=>({close:()=>{closed=true;}})});
    r.mic={close:noop};
    r.micWanted=true;
    r.client.replaceMicTrack=async()=>{
      await ctx.applySelfModerationState(r,true,false);
      return true;
    };
    await ctx[operation](r);
    assert.equal(closed,true);
    assert.equal(r.mic,null);
    assert.equal(snap().mic,false);
  });
}

test('reconcileGhostPeers heals split-brain ghost rooms across P2P and Agora with cooldown', () => {
  let reannounces = 0;
  let wsReconnects = 0;
  let agoraEnsures = 0;
  const switches = [];
  const r = {
    uid: 2,
    joined: true,
    leaving: false,
    switchingEngine: null,
    engine: 'p2p',
    chatWs: { readyState: 1 },
    client: { remoteUsers: [], reannounce() { reannounces++; } },
  };
  const ctx = {
    room: r,
    WebSocket: { OPEN: 1 },
    isIgnoredRemoteUid: () => false,
    isScreen: uid => uid % 2 === 1,
    connectChat: () => { wsReconnects++; },
    ensureAgoraConnected: async () => { agoraEnsures++; },
    applyEngineSwitch: async (_r, eng, attempt, forceSame) => { switches.push({ eng, attempt, forceSame }); },
  };
  vm.runInNewContext(section('function reconcileGhostPeers(', '\nasync function collectMetrics('), ctx);

  // 1) Self missing from rtcOnlineUids triggers immediate reannounce even if no other peer is online
  ctx.reconcileGhostPeers(r, { onlineUids: [2], rtcOnlineUids: [] }, 10000);
  assert.equal(reannounces, 1);
  assert.equal(switches.length, 0);

  // 2) Peer 4 is online on server but missing locally -> Miss #1 nudges reannounce, Miss #2 heals in-place
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [2, 4] }, 25000);
  assert.equal(reannounces, 2);
  assert.equal(switches.length, 0);
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [2, 4] }, 40000);
  assert.deepEqual(switches, [{ eng: 'p2p', attempt: 0, forceSame: true }]);

  // 3) Cooldown blocks repeated heals within 45s
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [2, 4] }, 55000);
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [2, 4] }, 70000);
  assert.equal(switches.length, 1);

  // 4) Once peer appears in remoteUsers, miss counter resets cleanly
  r.client.remoteUsers = [{ uid: 4 }];
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [2, 4] }, 85000);
  assert.equal(r.ghostMissCount, 0);

  // 5) Agora split-brain: Miss #1 calls ensureAgoraConnected, Miss #2 triggers in-place Agora rebuild
  r.engine = 'agora';
  r.client.remoteUsers = [];
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [] }, 100000);
  assert.equal(agoraEnsures, 1);
  assert.equal(switches.length, 1);
  ctx.reconcileGhostPeers(r, { onlineUids: [2, 4], rtcOnlineUids: [] }, 115000);
  assert.equal(switches.length, 2);
  assert.deepEqual(switches[1], { eng: 'agora', attempt: 0, forceSame: true });
  assert.equal(wsReconnects, 0);
});

test('manual repair can fail twice without leaving or losing the chat/host, then recover muted', async () => {
  const { r, ctx } = setup();
  const chat = r.chat = { messages: [{id:'keep'}] };
  r.hostMember = 1;
  r.deafened = true;
  r.micWanted = false;
  let joins = 0;
  ctx.createRtcClientForEngine = () => ({
    join: () => { if (++joins <= 2) throw Error('offline'); }, leave:noop,
  });
  assert.equal(await ctx.applyEngineSwitch(r,'p2p',0,true),false);
  assert.equal(r.voiceRepairFailed,true);
  assert.equal(r.client,null);
  assert.equal(ctx.room,r);
  assert.equal(r.chat,chat);
  assert.equal(r.hostMember,1);
  assert.equal(await ctx.applyEngineSwitch(r,'p2p',0,true),true);
  assert.equal(r.voiceRepairFailed,false);
  assert.equal(r.deafened,true);
  assert.equal(r.mic,null);
  assert.equal(joins,3);
});

test('SFU reset rebinds published screen to new voice PC without another capture', async () => {
  const sent = [];
  const { r,ctx } = setup({ createRtcClientForEngine: (_r,_engine,isScreen) => ({
    join:noop, leave:noop, publish: tracks => sent.push({isScreen,tracks})
  })});
  r.engine='cf'; r.uid=2;
  const video={}, audio={};
  const screen = r.screen = {published:true,client:{},video,audio};
  const old=screen.client;
  assert.equal(await ctx.applyEngineSwitch(r,'cf',0,true),true);
  assert.equal(screen,r.screen);
  assert.notEqual(screen.client,old);
  assert.equal(sent.length,1);
  assert.equal(sent[0].isScreen,true);
  assert.equal(sent[0].tracks[0],video);
  assert.equal(sent[0].tracks[1],audio);
});

test('ghost detection needs sustained same-peer RTC absence and keeps an active share',async()=>{
  const restarts=[];
  const {r,ctx}=setup({WebSocket:{OPEN:1},isIgnoredRemoteUid:()=>false,isScreen:uid=>uid%2,closeDetailsPopover:noop,$:noop});
  vm.runInNewContext(section('function reconcileGhostPeers(', 'async function collectMetrics('),ctx);
  r.uid=2;r.chatWs.readyState=1;r.client.remoteUsers=[];
  r.client.recoverConnection=force=>restarts.push(force);
  const screen=r.screen={published:true};
  const poll=(uid,time,online=true)=>ctx.reconcileGhostPeers(r,{onlineUids:[2,uid],rtcOnlineUids:online?[2,uid]:[2]},time);
  poll(4,1000,false); poll(4,15000,false);
  poll(4,30000); poll(4,31500); poll(6,43000);
  assert.deepEqual(restarts,[]);
  poll(6,57000);
  assert.deepEqual(restarts,[true]);
  await ctx.reconnectVoice(r);
  assert.deepEqual(restarts,[true,true]);
  assert.equal(r.screen,screen);
});

test('zero incoming audio packets trigger only targeted ICE recovery, never on mute or counter progress',()=>{
  const triggered=[];
  const {r,ctx}=setup({WebSocket:{OPEN:1}});
  vm.runInNewContext(section('function observeVoicePackets(', 'async function closeRoom('),ctx);
  r.chatWs.readyState=1;
  r.client.remoteUsers=[{uid:4,hasAudio:true,audioTrack:{}}];
  r.client.recoverConnection=(force,uid)=>triggered.push([force,uid]);
  const sample=(now,count=20)=>ctx.observeVoicePackets(r,[['4',{streamId:'mic',measuredAt:now,packetsReceived:count}]],now);
  sample(1000,1);sample(16000,2);sample(31000);
  r.deafened=true;sample(46000);sample(61000);
  r.deafened=false;sample(76000);sample(91000);
  assert.deepEqual(triggered,[]);
  sample(106000);sample(121000);
  assert.deepEqual(triggered,[[true,4]]);
});

test('missing local WS membership replaces only the confirmed orphan, never the replacement socket',()=>{
  const {r,ctx}=setup({WebSocket:{OPEN:1},isScreen:()=>false,isIgnoredRemoteUid:()=>false});
  let replaced=0;
  ctx.connectChat=(_r,retry)=>{assert.ok(retry);replaced++;};
  vm.runInNewContext(section('function reconcileGhostPeers(', 'async function collectMetrics('),ctx);
  r.uid=2;r.chatWs.readyState=1;r.client.remoteUsers=[];
  const poll=now=>ctx.reconcileGhostPeers(r,{onlineUids:[],rtcOnlineUids:[]},now);
  poll(1000);
  r.chatWs={readyState:1};
  poll(16000);
  assert.equal(replaced,0);
  poll(31000);poll(46000);poll(61000);
  assert.equal(replaced,1);
  assert.equal(r.client.kind,'p2p');
});

test('Agora stalled with cached roster can recover without losing an independently published screen', async()=>{
  const {r,ctx}=setup({WebSocket:{OPEN:1},isScreen:()=>false,isIgnoredRemoteUid:()=>false,ensureAgoraConnected:async()=>{}});
  vm.runInNewContext(section('function reconcileGhostPeers(', 'async function collectMetrics('),ctx);
  r.engine='agora';r.uid=2;r.chatWs.readyState=1;
  const old = r.client = {connectionState:'RECONNECTING',remoteUsers:[{uid:4}]};
  const s=r.screen={published:true,client:{}};
  for(const now of [1000,16000,31000])ctx.reconcileGhostPeers(r,{onlineUids:[2,4]},now);
  assert.equal(r.client,old);
  ctx.reconcileGhostPeers(r,{onlineUids:[2,4]},46000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.client.kind,'agora');
  assert.equal(r.screen,s);
  assert.equal(ctx.room,r);
});
