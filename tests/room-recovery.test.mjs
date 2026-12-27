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
