import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const code = file => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const rtc = code('webrtc-rtc.js');
const room = code('room.js');
function section(src, from, to) {
  const i = src.indexOf(from), j = src.indexOf(to, i+1);
  assert.ok(i >= 0 && j > i, from);
  return src.slice(i,j);
}
const noop = () => {};
const {Video, sampler} = vm.runInNewContext(rtc.replace(/^export /gm,'') +
  '\n({Video:WebRtcVideoTrack, sampler:makeStatsSampler})', {setTimeout,clearTimeout});
const cfg = {adaptive:true, width:{ideal:1920}, height:{ideal:1080},frameRate:{ideal:60}, bitrateMax:8500};
const slow = {active:true,reason:'bandwidth',loss:0.12};
const clean = {active:true,reason:'none',loss:0};
function sender() {
  return {
    params:{encodings:[{maxBitrate:8500000,maxFramerate:60}]},
    getParameters(){return structuredClone(this.params);},
    async setParameters(next){this.params=next;},
  };
}
function video(config=cfg) {
  const track={addEventListener:noop,removeEventListener:noop,getConstraints:()=>({width:1920}),
    applyConstraints:async c=>{track.applied=c;}};
  return new Video(track,true,config);
}

test('adaptive caps are per sender and restore the manual ceiling after sustained recovery',async()=>{
  const v=video(), a=sender(), b=sender();
  v._bindSender(a);
  v._bindSender(b);
  const cap=()=>a.params.encodings[0];
  await v.adaptSender(a,slow);
  assert.equal(cap().maxFramerate,60);
  await v.adaptSender(a,slow);
  assert.equal(cap().maxFramerate,30);
  assert.equal(cap().scaleResolutionDownBy,1.5);
  for(let i=0;i<2;i++)await v.adaptSender(a,slow);
  assert.equal(cap().maxFramerate,20);
  assert.equal(cap().maxBitrate,2720000);
  assert.equal(b.params.encodings[0].maxFramerate,60);
  for(let i=0;i<5;i++)await v.adaptSender(a,clean);
  assert.equal(cap().maxFramerate,20);
  await v.adaptSender(a,clean);
  assert.equal(cap().maxFramerate,30);
  for(let i=0;i<6;i++)await v.adaptSender(a,clean);
  assert.equal(cap().maxFramerate,60);
  assert.equal(cap().maxBitrate,8500000);
  assert.equal(cap().scaleResolutionDownBy,1);
});

test('high RTT alone, isolated drops, absent media and disabled adaptation never reduce quality',async()=>{
  const v=video(), a=sender();
  v._bindSender(a);
  for(let i=0;i<20;i++){
    await v.adaptSender(a,slow);
    await v.adaptSender(a,i%2 ? {...clean,rttMs:400} : {active:false});
  }
  assert.equal(a.params.encodings[0].maxFramerate,60);
  await v.setEncoderConfiguration({...cfg,adaptive:false});
  for(let i=0;i<8;i++)await v.adaptSender(a,slow);
  assert.equal(a.params.encodings[0].maxFramerate,60);
});

test('100 manual quality switches, rollback across peers, and sender detach',async()=>{
  const v=video(), a=sender(), b=sender();
  v._bindSender(a);
  v._bindSender(b);
  for(let i=0;i<100;i++) await v.setEncoderConfiguration(i%2?cfg:{...cfg,bitrateMax:3500});
  b.setParameters=async()=>{throw Error('refused');};
  await assert.rejects(v.setEncoderConfiguration({...cfg,bitrateMax:1200}),/refused/);
  assert.equal(a.params.encodings[0].maxBitrate,8500000);
  assert.equal(v._encoderConfig,cfg);
  assert.equal(v._track.applied.width,1920);
  v._unbindSender(b);
  await v.setEncoderConfiguration({...cfg,bitrateMax:1200});
  assert.equal(a.params.encodings[0].maxBitrate,1200000);
  v.close();
  assert.equal(v._senders.size,0);
});

test('sample uses selected ICE pair, recent voice loss, separate from shared audio and stale feedback',async()=>{
  const read=sampler();
  const stats=new Map();
  const put=s=>stats.set(s.id,s);
  put({id:'t',type:'transport',selectedCandidatePairId:'selected'});
  put({id:'selected',type:'candidate-pair',state:'succeeded',currentRoundTripTime:0.062});
  put({id:'other',type:'candidate-pair',state:'succeeded',currentRoundTripTime:0.4});
  put({id:'mic',type:'inbound-rtp',kind:'audio',trackIdentifier:'in',packetsReceived:97,packetsLost:3,jitter:.014});
  put({id:'music',type:'inbound-rtp',kind:'audio',trackIdentifier:'shared',jitter:.19});
  put({id:'remote',type:'remote-inbound-rtp',reportsReceived:1,fractionLost:.12});
  put({id:'out',type:'outbound-rtp',kind:'video',remoteId:'remote',bytesSent:1,packetsSent:1});
  const sample=()=>read({getStats:async()=>stats},'','video',new Map([['in',2]]));
  const first=await sample();
  assert.equal(first.rttMs,62);
  assert.equal(first.audio[2].lossPercent,null);
  assert.equal(first.audio[2].jitterMs,14);
  assert.equal(Object.keys(first.audio).length,1);
  Object.assign(stats.get('mic'),{packetsReceived:195,packetsLost:5});
  Object.assign(stats.get('out'),{bytesSent:120,packetsSent:3});
  const second=await sample();
  assert.equal(second.audio[2].lossPercent,2);
  assert.equal(second.pressure.loss,null);
  assert.ok(second.pressure.active);
  stats.get('remote').reportsReceived++;
  assert.equal((await sample()).pressure.loss,.12);
});

test('late stats are discarded after viewer switches to another screen',async()=>{
  const gate=Promise.withResolvers();
  const seen=[];
  const client={
    refreshStats:()=>gate.promise, getRemoteAudioStats:()=>({2:{jitterMs:14,lossPercent:1}}),
    getRemoteVideoStats:()=>({3:{receiveFrameRate:30}}),getRTCStats:()=>({RTT:12})
  };
  const r={joined:true,client,sending:true};
  const ctx={room:r,shown:'3',prefs:{},document:{},$:()=>({open:true}),isScreen:()=>false,
    finite:v=>v??null,kbps:noop,metrics:data=>seen.push(data),saveActiveRoomSnapshot:noop};
  vm.runInNewContext(section(room,'async function collectMetrics(', 'async function closeRoom('),ctx);
  const first=ctx.collectMetrics(r);
  assert.equal(seen.length,0);
  ctx.shown='5';
  gate.resolve();
  await first;
  assert.equal(seen.length,0);
  ctx.shown='3';
  await ctx.collectMetrics(r);
  assert.equal(seen[0].fps,30);
  assert.equal(seen[0].voiceLoss,1);
});

test('failed screen constraints do not change either selector or the saved preference',async()=>{
  const v=video();
  v._track.applyConstraints=async()=>{throw Error('unsupported');};
  const ctx={room:{screen:{video:v},engine:'p2p'},canShare:true,shareQuality:'720p60',shareProfiles:{'1080p60':cfg},
    shareQualitySelect:{},settingsShareQualitySelect:{},prefs:{},t:String,measure:noop};
  vm.runInNewContext(section(room,'function shareEncoding(', 'let activeLoopbackCtx'),ctx);
  await assert.rejects(ctx.changeShareQuality('1080p60'), /noteQualityFailed/);
  for(const value of [ctx.shareQuality,ctx.shareQualitySelect.value,ctx.settingsShareQualitySelect.value])
    assert.equal(value,'720p60');
});

test('repeat foreground events coalesce and delayed audio heal cannot cross room boundaries',async()=>{
  let timer,plays=0,heals=0;
  const ctx={room:{joined:true},resumeRemoteAudio:()=>plays++,scheduleLocalMicRecovery:noop,
    resumeAudioEngine:async()=>{},remoteHealTimer:null,clearTimeout:noop,setTimeout:fn=>{timer=fn;},
    recoverRemoteMediaPlayback:()=>heals++};
  vm.runInNewContext(section(room,'function triggerForegroundAudioHeal(', 'function updateMediaSession('),ctx);
  for(let i=0;i<100;i++)ctx.triggerForegroundAudioHeal();
  assert.equal(plays,1);
  ctx.room={joined:true};
  await timer();
  assert.equal(heals,0);
});

function networkHarness() {
  let clock = 20000;
  const probes = [];
  const ctx = { navigator:{onLine:true}, WebSocket:{OPEN:1},
    Date:{now:()=>clock}, performance:{now:()=>clock} };
  const r = {engineEpoch:3,client:{connectionState:'CONNECTED'},
    chatWs:{readyState:1,send:raw=>probes.push(JSON.parse(raw))}};
  vm.runInNewContext(section(room,'function networkSnapshot(', 'function renderNetwork('),ctx);
  return {ctx,r,probes,advance:ms=>clock+=ms,read:()=>ctx.networkSnapshot(r,clock)};
}

test('signal shows measured quality, skips stale samples and distinguishes network loss from media failure',()=>{
  const {ctx,r,read,advance}=networkHarness();
  assert.equal(read().level,'waiting');
  Object.assign(r,{netAt:20000,netMs:33});
  assert.equal(read().level,'good');
  for (const [key,fair,bad] of [['rtt',120,250],['jitter',30,60],['loss',2,5]]) {
    r.netMedia={at:20000,epoch:3,[key]:fair};
    assert.equal(read().level,'fair');
    r.netMedia[key]=bad;
    assert.equal(read().level,'bad');
    assert.equal(read().service,33);
  }
  r.engineEpoch++;
  assert.equal(read().level,'good');
  r.client.connectionState='RECONNECTING';
  assert.equal(read().level,'down');
  ctx.navigator.onLine=false;
  assert.equal(read().level,'offline');
  assert.equal(read().service,null);
  ctx.navigator.onLine=true;
  r.client.connectionState='CONNECTED';
  r.chatWs.readyState=3;
  assert.equal(read().level,'offline');
  r.chatWs.readyState=1;
  advance(25000);
  assert.equal(read().level,'waiting');
});

test('room probes coalesce, flag timeouts and ignore delayed or pre-reconnect pongs',()=>{
  const {ctx,r,probes,advance,read}=networkHarness();
  for(let i=0;i<100;i++)ctx.probeRoom(r);
  assert.equal(probes.length,1);
  advance(4000);
  assert.equal(read().level,'bad');
  advance(2000);
  ctx.probeRoom(r);
  assert.equal(probes.length,2);
  assert.equal(read().level,'bad');
  assert.equal(ctx.acceptProbe(r,probes[0]),false);
  advance(128);
  assert.equal(ctx.acceptProbe(r,probes[1]),true);
  assert.equal(read().level,'fair');
  assert.equal(read().service,128);
  ctx.resetNetwork(r);
  ctx.probeRoom(r);
  assert.equal(ctx.acceptProbe(r,probes[1]),false);
  assert.equal(ctx.acceptProbe(r,{}),false);
  advance(21);
  assert.equal(ctx.acceptProbe(r,probes[2]),true);
  assert.equal(read().service,21);
  assert.equal(read().level,'good');
});


test('voice-only checks reuse the room timer and keep HTTP reporting throttled',async()=>{
  let time=1000, samples=0, posts=0;
  const client={refreshStats:async()=>{samples++},getRTCStats:()=>({RTT:35}),
    getRemoteAudioStats:()=>({}),getRemoteVideoStats:()=>({})};
  const r={client,joined:true,engine:'p2p'};
  const ctx={room:r,shown:null,prefs:{},document:{hidden:false,hasFocus:()=>true},
    Date:{now:()=>time},$:()=>({open:false}),finite:v=>v??null,kbps:noop,
    saveActiveRoomSnapshot:noop,api:async()=>{posts++;},metrics:noop};
  vm.runInNewContext(section(room,'async function collectMetrics(', 'async function closeRoom('),ctx);
  for(let i=0;i<10;i++){
    await ctx.collectMetrics(r);
    await new Promise(resolve=>setImmediate(resolve));
    time+=2000;
  }
  assert.equal(samples,4);
  assert.equal(posts,2);
  assert.equal(r.netMedia.rtt,35);
  ctx.document.hidden=true;
  for(let i=0;i<10;i++){await ctx.collectMetrics(r);time+=2000;}
  assert.equal(samples,4);
});


function captureSource() {
  const applied=[];
  let live={width:{ideal:1920,max:1920},height:{ideal:1080,max:1080},frameRate:{ideal:60,max:60}};
  const raw={readyState:'live',enabled:true,addEventListener:noop,removeEventListener:noop,
    getConstraints:()=>structuredClone(live),stop(){this.readyState='ended';},
    async applyConstraints(next){applied.push(next.frameRate.max);live=structuredClone(next);}};
  return {video:new Video(raw,true,cfg),raw,applied};
}

test('P2P capture sleeps only after a grace period with zero senders and wakes for the first viewer',async()=>{
  const {video:v,raw,applied}=captureSource();
  const a=sender(),b=sender();
  v.setIdleCapture(true,0);
  v.setIdleCapture(true,4999);
  assert.deepEqual(applied,[]);
  await v.setIdleCapture(true,5000);
  assert.deepEqual(applied,[5]);
  assert.equal(raw.getConstraints().height.max,1080);
  assert.ok(raw.enabled);
  v._bindSender(a);
  await v._captureChange;
  v._bindSender(b);
  v._unbindSender(a);
  await v.setIdleCapture(true,20000);
  await v.setIdleCapture(true,30000);
  assert.deepEqual(applied,[5,60]);
  v._unbindSender(b);
  await v.setIdleCapture(true,31000);
  await v.setIdleCapture(true,37000);
  await v.setIdleCapture(false,37001);
  assert.deepEqual(applied,[5,60,5,60]);
  assert.equal(v._encoderConfig,cfg);
  v.close();
  v.setIdleCapture(true,40000);
  v.setIdleCapture(true,50000);
  assert.equal(applied.length,4);
});

test('a subscriber arriving during a pending cap restores full capture before settling',async()=>{
  const {video:v,raw,applied}=captureSource();
  const gate=Promise.withResolvers(),apply=raw.applyConstraints;
  raw.applyConstraints=async c=>{if(c.frameRate.max===5)await gate.promise;return apply(c);};
  v.setIdleCapture(true,0);
  const pending=v.setIdleCapture(true,6000);
  v._bindSender(sender());
  gate.resolve();
  await pending;
  assert.deepEqual(applied,[5,60]);
  assert.equal(v._captureRestore,null);
});

test('quality set while idle supersedes old settings, and unsupported idle caps never retry in a loop',async()=>{
  const {video:v,raw,applied}=captureSource();
  v.setIdleCapture(true,0);
  await v.setIdleCapture(true,6000);
  await v.setEncoderConfiguration({...cfg,frameRate:{ideal:30,max:30}});
  await v.setIdleCapture(false);
  assert.deepEqual(applied,[5,30]);
  const apply=raw.applyConstraints;
  let attempts=0;
  raw.applyConstraints=async c=>{attempts++;if(c.frameRate.max===5)throw Error('unsupported');return apply(c);};
  for(let i=0;i<20;i++)await v.setIdleCapture(true,8000+i*2000);
  assert.equal(attempts,1);
  assert.equal(raw.getConstraints().frameRate.max,30);
});

test('foreground, visible preview, picture in picture, recording, control and relay routes are exempt',()=>{
  let focused=false;
  const calls=[];
  const r={engine:'p2p',screen:{video:{setIdleCapture:v=>calls.push(v)},published:true}};
  const ctx={shown:'mine',prefs:{gameMode:true},document:{hidden:false,hasFocus:()=>focused},$:()=>null};
  vm.runInNewContext(section(room,'function roomInBackground()', '// Keep the selected stream'),ctx);
  const check=expected=>{ctx.syncIdleCapture(r);assert.equal(calls.pop(),expected);};
  check(false);
  ctx.document.hidden=true;check(true);
  ctx.document.pictureInPictureElement={};check(false);
  ctx.document.pictureInPictureElement=null;
  ctx.$=()=>({getAttribute:()=> 'true'});check(false);
  r.joined=true;
  ctx.prefs.backgroundAudio=true;
  assert.equal(ctx.canParkVideo(r),false);
  ctx.$=()=>null;
  assert.equal(ctx.canParkVideo(r),true);
  r.rcState={role:'host'};check(false);
  r.rcState=null;
  ctx.document.hidden=false;ctx.shown='5';check(true);
  focused=true;check(false);focused=false;
  ctx.prefs.gameMode=false;check(false);
  ctx.prefs.gameMode=true;r.engine='cf';check(undefined);
  r.engine='agora';check(undefined);
});


test('if restoring original constraints fails, capture retries with the current quality preset',async()=>{
  const {video:v,raw,applied}=captureSource();
  await v.setIdleCapture(true,0);
  await v.setIdleCapture(true,6000);
  const apply=raw.applyConstraints;
  let failed=false;
  raw.applyConstraints=async c=>{
    if(!failed){failed=true;throw Error('source changed');}
    await apply(c);
  };
  v._bindSender(sender());
  await v._captureChange;
  assert.ok(failed);
  assert.equal(v._captureRestore,null);
  assert.equal(raw.getConstraints().frameRate.ideal,60);
  assert.equal(applied.length,2);
});

test('when a viewer joins as manual quality fails, rollback cannot leave capture at idle speed',async()=>{
  const {video:v,raw}=captureSource();
  await v.setIdleCapture(true,0);
  await v.setIdleCapture(true,6000);
  const gate=Promise.withResolvers(),started=Promise.withResolvers(),apply=raw.applyConstraints;
  raw.applyConstraints=async c=>{
    if(c.frameRate.max===30){started.resolve();await gate.promise;throw Error('refused');}
    await apply(c);
  };
  const change=v.setEncoderConfiguration({...cfg,frameRate:{ideal:30,max:30}});
  await started.promise;
  v._bindSender(sender());
  gate.resolve();
  await assert.rejects(change,/refused/);
  await v._captureChange;
  assert.equal(raw.getConstraints().frameRate.max,60);
  assert.equal(v._encoderConfig,cfg);
});

test('background adaptation avoids RTC samples without viewers, then resumes when subscribed',async()=>{
  let calls=0;
  const video={hasVideoSenders:false};
  const r={screen:{video},engine:'p2p',joined:true,sending:true,
    client:{refreshStats:async()=>{calls++;}}};
  const ctx={room:r,prefs:{adaptiveVideo:true},document:{hidden:true},$:()=>null,saveActiveRoomSnapshot:noop};
  vm.runInNewContext(section(room,'async function collectMetrics(', 'async function closeRoom('),ctx);
  for(let i=0;i<10;i++)await ctx.collectMetrics(r);
  assert.equal(calls,0);
  video.hasVideoSenders=true;
  await ctx.collectMetrics(r);
  assert.equal(calls,1);
  r.engine='cf';
  video.hasVideoSenders=false;
  await ctx.collectMetrics(r);
  assert.equal(calls,2);
});


test('reconfiguring an existing 60 FPS share preserves the motion capture hint',async()=>{
  const {video:v,raw}=captureSource();
  raw.contentHint='motion';
  await v.setEncoderConfiguration(cfg);
  await v.setOptimizationMode('detail');
  assert.equal(raw.contentHint,'motion');
  await v.setEncoderConfiguration({...cfg,frameRate:{ideal:30,max:30}});
  await v.setOptimizationMode('detail');
  assert.equal(raw.contentHint,'detail');
  await v.setOptimizationMode('motion');
  assert.equal(raw.contentHint,'motion');
});

test('P2P signal stays on the displayed peer even when other participants have higher loss',async()=>{
  const allPeers=[],reports=[];
  let time=1000, posts=0, details=false;
  const client={
    async refreshStats(_,all){allPeers.push(all);},
    getRTCStats:()=>({RTT:35,peerUid:2}),
    getRemoteAudioStats:()=>({2:{jitterMs:7,lossPercent:0},4:{jitterMs:105,lossPercent:10}}),
  };
  const r={client,joined:true,engine:'p2p',netPeek:true};
  const ctx={room:r,shown:null,prefs:{},document:{hidden:false,hasFocus:()=>true},
    Date:{now:()=>time},$:id=>({open:id==='quality' && details}),finite:v=>v??null,kbps:noop,
    isScreen:()=>false,saveActiveRoomSnapshot:noop,api:async()=>{posts++;},metrics:data=>reports.push(data)};
  vm.runInNewContext(section(room,'async function collectMetrics(', 'async function closeRoom('),ctx);
  for(let i=0;i<10;i++){
    await ctx.collectMetrics(r);
    await new Promise(resolve=>setImmediate(resolve));
    time+=2000;
  }
  assert.deepEqual(allPeers,Array(10).fill(false));
  assert.equal(posts,2);
  details=true;
  await ctx.collectMetrics(r);
  assert.equal(allPeers.at(-1),true);
  assert.equal(reports.at(-1).voiceLoss,10);
  assert.equal(r.netMedia.peerUid,2);
  assert.equal(r.netMedia.loss,0);
  assert.equal(r.netMedia.jitter,7);
  client.getRemoteAudioStats=()=>({4:{jitterMs:105,lossPercent:10}});
  await ctx.collectMetrics(r);
  assert.equal(r.netMedia.loss,null);
  assert.equal(r.netMedia.jitter,null);
});

test('identical live samples do not rewrite text or visibility',()=>{
  let writes=0;
  const elements=new Map();
  function element(id){
    if(!elements.has(id)) elements.set(id,new Proxy({hidden:false,textContent:''},{
      set(obj,key,value){writes++; obj[key]=value; return true;}
    }));
    return elements.get(id);
  }
  const ctx={room:{joined:true,engine:'p2p'},shown:'3',lastMetricsData:null,$:element,t:key=>key};
  vm.runInNewContext(section(room,'function updateLivePill(', 'function controls(')
    + section(room,'const format = (n, unit)', 'let autoRejoining'),ctx);
  const data={watching:1,width:1920,height:1080,fps:60,edgeRttMs:42};
  ctx.metrics(data);
  assert.equal(element('liveSpec').textContent,'1080p · 60 FPS');
  writes=0;
  for(let i=0;i<100;i++)ctx.metrics(data);
  assert.equal(writes,0);
  ctx.metrics({...data,edgeRttMs:43});
  assert.equal(writes,1);
  assert.equal(element('rtt').textContent,'43 ms');
});
