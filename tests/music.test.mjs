import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src=readFileSync(new URL('../public/music.js',import.meta.url),'utf8');
const track={id:'a',provider:'bilibili',url:'mock',bvid:'mock',duration:60};
function setup(master=1){
  const r={joined:true,session:'local'};
  const resolve=Promise.withResolvers();
  const elements=[], sent=[];
  let tick,quiet;
  const ctx={
    document:{getElementById:()=>null,body:{appendChild(){}},createElement(tag){
      const el={tag,style:{},setAttribute(){},appendChild(){},querySelector:()=>null,
        addEventListener(){},remove(){this.removed=true;},play(){this.played=true;return Promise.resolve();},
        pause(){},removeAttribute(){},load(){}};
      elements.push(el);
      return el;
    }},
    setInterval:fn=>{tick=fn;return 1;},clearInterval(){tick=null;},
    setTimeout:(fn,ms)=>{if(ms===1400)quiet=fn;return 2;},clearTimeout(){},
    location:{origin:'http://localhost'},window:{YT:{Player:class {destroy(){this.destroyed=true;elements.push(this);}}}},
  };
  vm.runInNewContext(src.replace('export function','function'),ctx);
  const bot=ctx.initMusicBot({getRoom:()=>r,getMasterGain:()=>master,sendWs:msg=>sent.push(msg),apiFn:()=>resolve.promise});
  function play(trk,extra={}){
    bot.handleWsMessage({type:'music-state',state:{queue:[trk],currentIndex:0,playing:true,...extra}});
  }
  return {r,bot,play,resolve,elements,sent,document:ctx.document,running:()=>Boolean(tick),tick:()=>tick(),quiet:()=>quiet?.()};
}
const flush=()=>new Promise(setImmediate);

test('late Bilibili resolve cannot replace another track, even after A-B-A',async()=>{
  const {play,resolve,elements}=setup();
  play(track);
  play({...track,id:'b',streamUrl:'/b'});
  play({...track,streamUrl:'/a'});
  resolve.resolve({track:{streamUrl:'/stale'}});
  await flush();
  assert.equal(elements.filter(el=>el.tag==='audio').length,2);
  assert.match(elements.at(-1).src,/^\/a\?/);
});

test('pause during resolve is honored, stale fallback after switching to YouTube is ignored',async()=>{
  const {play,resolve,elements}=setup();
  play(track);
  play(track,{playing:false});
  resolve.resolve({track:{streamUrl:'/a'}});
  await flush();
  assert.ok(!elements.at(-1).played);
  const other=setup();
  other.play({...track,streamUrl:'/a'});
  const failed=other.elements.at(-1).onerror();
  other.play({provider:'youtube',videoId:'mock',id:'b'});
  await flush();
  other.resolve.reject(Error('offline'));
  await failed;
  assert.ok(!other.elements.some(el=>el.tag==='iframe'||el.destroyed));
});

test('leave invalidates pending fallback',async()=>{
  const {play,bot,resolve,elements}=setup();
  play(track);
  bot.onLeaveRoom();
  resolve.reject(Error('offline'));
  await flush();
  assert.equal(elements.length,0);
});

test('speech never reloads the Bilibili iframe, even near the mute threshold',()=>{
  for (const gain of [1, 0.005]) {
    const {play,bot,elements,quiet}=setup(gain);
    const embed={...track,embedFallback:true};
    play(embed);
    const host=elements[0];
    for (let i=0;i<4;i++) {
      bot.onSpeakingChanged(true);
      play(embed);
      bot.onSpeakingChanged(false);
      quiet();
    }
    assert.ok(!host.removed);
    assert.equal(elements.filter(el=>el.tag==='iframe').length,1);
  }
});

test('fallback can start during speech, pause, seek, deafen and resume',async()=>{
  const {r,play,bot,elements,resolve}=setup();
  play(track);
  bot.onSpeakingChanged(true);
  resolve.reject(Error('offline'));
  await flush();
  assert.equal(elements.at(-1)?.tag,'iframe');
  play(track,{playing:false});
  assert.ok(elements[0].removed);
  play(track,{position:18});
  assert.match(elements.at(-1).src,/&t=18$/);
  r.deafened=true;
  bot.onVolumeOrDeafenChanged();
  assert.ok(elements.at(-2).removed);
  r.deafened=false;
  bot.onVolumeOrDeafenChanged();
  assert.equal(elements.filter(el=>el.tag==='iframe').length,3);
});

test('direct audio still ducks on speech and recovers after silence',()=>{
  const {play,bot,elements,quiet}=setup();
  play({...track,streamUrl:'/local'});
  const audio=elements.at(-1);
  const original=audio.volume;
  bot.onSpeakingChanged(true);
  assert.equal(audio.volume,original*0.42);
  bot.onSpeakingChanged(false);
  quiet();
  assert.equal(audio.volume,original);
});

test('iframe fallback reports end beyond duration',()=>{
  const {play,tick,sent}=setup();
  play({...track,embedFallback:true},{updatedAt:Date.now()-63000});
  tick();
  assert.equal(sent.at(-1).action,'track-ended');
});

test('paused and uncontrollable music need no fast voice sampling, progress wakes on resume',()=>{
  const {play,bot,r,running}=setup();
  const direct={...track,streamUrl:'/local'};
  play(direct);
  assert.ok(running() && bot.needsSpeechLevels());
  r.deafened=true;
  assert.equal(bot.needsSpeechLevels(),false);
  r.deafened=false;
  play(direct,{playing:false});
  assert.equal(bot.needsSpeechLevels(),false);
  assert.equal(running(),false);
  play(direct);
  assert.ok(running() && bot.needsSpeechLevels());
  play({...track,id:'embed',embedFallback:true});
  assert.equal(bot.needsSpeechLevels(),false);
  assert.ok(running());
  bot.onLeaveRoom();
  assert.equal(running(),false);
});

test('closing music UI skips progress redraw without interrupting playback checks',()=>{
  const {play,document,tick,sent}=setup();
  play({...track,embedFallback:true},{updatedAt:Date.now()-63000});
  let reads=0;
  const panel={hidden:true};
  document.getElementById=id=>{
    if(id==='musicSeekRange')reads++;
    return id==='topVibePopover'?panel:null;
  };
  tick();
  assert.equal(reads,0);
  assert.equal(sent.at(-1).action,'track-ended');
  panel.hidden=false;
  tick();
  assert.equal(reads,1);
});


test('direct audio displays zero after rewind and skips unchanged progress writes',()=>{
  const {play,document,elements,tick}=setup();
  play({...track,streamUrl:'/local'},{position:12,updatedAt:Date.now()});
  Object.assign(elements.at(-1),{readyState:1,currentTime:0});
  let writes=0;
  const nodes={};
  for(const id of ['musicSeekRange','musicTimeCur','musicTimeDur']){
    nodes[id]=new Proxy({},{set(obj,key,v){writes++;obj[key]=v;return true;}});
  }
  document.getElementById=id=>nodes[id]||null;
  tick();
  assert.equal(nodes.musicTimeCur.textContent,'0:00');
  assert.equal(nodes.musicSeekRange.value,'0');
  writes=0;
  tick();
  assert.equal(writes,0);
});
