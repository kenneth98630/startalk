import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
function section(start, end) {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + 1);
  assert.ok(i >= 0 && j > i);
  return src.slice(i,j);
}
const code = section('function probeRoom(', 'function renderNetwork(')
  + section('function disconnectChat(', 'async function sendChatText(');
const noop = () => {};
function harness() {
  let now = 10000;
  const timers = new Set(), sockets = [], calls = [], events = [];
  const r = {joined:true, engine:'agora', chatWs:null, session:'local', wsQueue:[]};
  class Socket {
    static CONNECTING=0; static OPEN=1;
    readyState=0;
    constructor() { sockets.push(this); }
    open() {this.readyState=1; this.onopen();}
    send(msg) {this.sent=JSON.parse(msg);}
    close(code,reason) {this.readyState=2; this.reason=reason;}
    drop(code=1006,reason='') {this.readyState=3; this.onclose({code,reason});}
  }
  const timer = (fn,ms) => { const t={fn,ms}; timers.add(t); return t; };
  const cancel = t => timers.delete(t);
  const ctx = {
    room:r, WebSocket:Socket, location:{protocol:'https:',host:'local.invalid'},
    navigator:{onLine:true}, performance:{now:()=>now}, Date:{now:()=>now},
    setTimeout:timer, clearTimeout:cancel, setInterval:timer, clearInterval:cancel,
    resetChatUI:noop, renderNetwork:noop, reportWatching:noop, flushRoomWs:noop,
    presencePrefOn:false, leave:async()=>events.push('left'), noteKey:noop,
    stopRemoteControl:()=>events.push('stop'), handleSessionExpired:()=>events.push('expired'),
    api:async path=>{calls.push(path);return {messages:[]};},
  };
  vm.runInNewContext(code,ctx);
  return {ctx,r,sockets,calls,timers,events,advance:ms=>now+=ms, fire:t=>{
    assert.ok(timers.delete(t)); now+=t.ms; t.fn();
  }};
}

test('Agora retries its first failed socket, clears transient messages and ignores old events', () => {
  const {ctx,r,sockets,timers,fire,events}=harness();
  ctx.connectChat(r);
  r.wsQueue=[{type:'rtc-signal'},{type:'rc-input'},{type:'watching'}];
  r.rcState={};
  sockets[0].drop();
  assert.deepEqual(events,['stop']);
  assert.deepEqual(r.wsQueue,[{type:'watching'}]);
  assert.equal(timers.size,1);
  fire(r.chatRetry);
  sockets[1].open();
  sockets[0].drop(4003,'kicked');
  assert.deepEqual(events,['stop']);
  assert.equal(r.chatWs,sockets[1]);
  assert.equal(r.wsConsecClose,0);
  assert.equal(timers.size,1);
  ctx.disconnectChat(r);
  assert.equal(timers.size,0);
});

test('stuck handshakes detach without waiting for a browser close event and offline retries stop', () => {
  const {ctx,r,sockets,fire,timers}=harness();
  ctx.connectChat(r);
  assert.equal(r.chatOpenTimer.ms,12000);
  fire(r.chatOpenTimer);
  assert.equal(sockets[0].reason,'open-timeout');
  fire(r.chatRetry);
  sockets[0].open();
  assert.equal(r.chatWs,sockets[1]);
  ctx.navigator.onLine=false;
  sockets[1].drop();
  assert.equal(timers.size,0);
  ctx.navigator.onLine=true;
  ctx.connectChat(r,true);
  sockets[2].open();
  sockets[2].drop(4001,'session-expired');
  assert.equal(timers.size,0);
});

test('foreground probes require repeated silence and allow a fresh response after sleep', () => {
  const {ctx,r,sockets,advance,timers}=harness();
  ctx.connectChat(r);
  const ws=sockets[0];
  ws.open();
  advance(90000);
  assert.equal(ctx.chatSocketStalled(r),false);
  r.chatPing.fn();
  assert.equal(ws.readyState,1);
  ws.onmessage({data:JSON.stringify({type:'pong',probe:ws.sent.probe})});
  assert.equal(r.netTimeout,false);
  for(let i=0;i<3;i++){
    advance(6000);
    assert.equal(ctx.chatSocketStalled(r),false);
    ctx.probeRoom(r);
  }
  advance(6000);
  assert.equal(ctx.chatSocketStalled(r),true);
  ctx.expireChatSocket(r,ws,'ping-timeout');
  ws.drop();
  assert.equal(timers.size,1);
  ctx.disconnectChat(r);
  assert.equal(timers.size,0);
});

test('local HTTP-only chat, removed members and constructor failures follow separate paths', () => {
  const {ctx,r,sockets,calls,timers,events}=harness();
  r.chatWebSocket=false;
  ctx.connectChat(r);
  assert.deepEqual(calls,['chat/history']);
  assert.equal(sockets.length,0);
  assert.equal(timers.size,0);
  delete r.chatWebSocket;
  ctx.connectChat(r);
  sockets[0].open();
  sockets[0].drop(4003,'kicked');
  assert.deepEqual(events,['left']);
  assert.equal(timers.size,0);
  ctx.WebSocket=class {constructor(){throw Error('unavailable');}};
  ctx.connectChat(r);
  assert.equal(timers.size,1);
  ctx.disconnectChat(r);
  assert.equal(timers.size,0);
});
