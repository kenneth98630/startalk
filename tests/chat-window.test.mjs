import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src=readFileSync(new URL('../public/room.js',import.meta.url),'utf8');
function part(from,to){
  const i=src.indexOf(from), j=src.indexOf(to,i+1);
  assert.ok(i>=0 && j>i,from);
  return src.slice(i,j);
}

function setup(){
  const callbacks=new Map();
  let serial=0;
  const feed={children:[],addEventListener(){},scrollTop:0,clientHeight:200,
    get scrollHeight(){return this.children.length*40;},
    get firstElementChild(){return this.children[0];},
    get lastElementChild(){return this.children.at(-1);}};
  const r={uid:2,names:new Map([[2,'Tester']]),joined:true};
  const sounds=[];
  const ctx={room:r,drawerOpen:false,drawerTab:'chat',document:{hidden:false,addEventListener(){}},
    $:()=>feed,requestAnimationFrame:fn=>{callbacks.set(++serial,fn);return serial;},
    cancelAnimationFrame:id=>callbacks.delete(id),prefs:{},sfx:{mentionPing:()=>sounds.push('mention'),chatMsg:()=>sounds.push('chat')},
    syncChildNodes:(_,nodes)=>{feed.children=nodes;},prefersReducedMotion:()=>false,setTimeout(){},
    buildChatRow:(_,msg)=>({dataset:{uid:'4',msgId:msg.id,day:'now',at:msg.createdAt},
      classList:{toggle(){},remove(){},add(){}},scrollIntoView(){ctx.jumped=msg.id;},
      getBoundingClientRect(){return {top:feed.children.indexOf(this)*40-feed.scrollTop}}})};
  vm.runInNewContext(part('function appendRichChatText(', 'let mentionCandidates')+
    part('const CHAT_WINDOW =', 'function buildChatRow('),ctx);
  r.chat=ctx.newChatHistory();
  function batch(from,count) {
    for(let i=from;i<from+count;i++)ctx.renderChatMessage(r,{uid:4,id:String(i),nickname:'Friend',text:'Hi',createdAt:i});
  }
  function flush(){for(const fn of callbacks.values())fn();callbacks.clear();}
  return {ctx,r,feed,batch,flush,callbacks,sounds};
}

test('hidden chat skips row creation, keeps mentions and coalesces bursts into one paint',()=>{
  const {ctx,r,feed,batch,flush,callbacks,sounds}=setup();
  batch(0,2000);
  batch(1800,200);
  assert.equal(r.chat.index.size,1000);
  assert.equal(feed.children.length,0);
  assert.equal(callbacks.size,0);
  for(const text of ['@Tester','@ALL','@someone','https://example.invalid/@Tester']){
    ctx.renderChatMessage(r,{id:text,nickname:'Friend',uid:4,text},true);
  }
  assert.deepEqual(sounds,['mention','mention','chat','chat']);
  ctx.drawerOpen=true;
  batch(2000,500);
  assert.equal(callbacks.size,1);
  flush();
  assert.equal(feed.children.length,120);
  assert.equal(feed.lastElementChild.dataset.msgId,'2499');
  assert.equal(feed.firstElementChild.dataset.msgId,'2380');
});

test('reading older messages preserves the anchor, new messages wait and a quote reopens its own window',()=>{
  const {ctx,r,feed,batch,flush,callbacks}=setup();
  ctx.drawerOpen=true;
  batch(0,500);
  flush();
  const anchor=feed.firstElementChild;
  feed.scrollTop=0;
  ctx.onChatScroll();
  assert.equal(feed.firstElementChild.dataset.msgId,'320');
  assert.equal(anchor.getBoundingClientRect().top,0);
  batch(500,50);
  assert.equal(callbacks.size,0);
  ctx.jumpToChatMessage(r,'3');
  assert.equal(ctx.jumped,'3');
  assert.equal(feed.children.length,120);
  assert.equal(feed.firstElementChild.dataset.msgId,'0');
});

test('leaving cancels queued chat rendering and all outstanding uploads for that room',()=>{
  const {ctx,r,feed,batch,callbacks}=setup();
  ctx.drawerOpen=true;
  batch(0,100);
  const a=new AbortController(), b=new AbortController();
  r.chatUploads=new Set([a,b]);
  r.leaving=true;
  ctx.clearRoomChat(r);
  batch(100,10);
  assert.ok(a.signal.aborted && b.signal.aborted);
  assert.equal(callbacks.size,0);
  assert.equal(r.chat.index.size,0);
  assert.equal(feed.children.length,0);
});
