import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const spacesSrc = readFileSync(new URL('../public/spaces.js', import.meta.url), 'utf8');

function setupSpacesHarness({ myUid = 4, members = [] } = {}) {
  let curMembers = members.slice();
  const sent = [];
  const notes = [];
  let clickHandler = null;
  const gcv = {
    width: 300,
    height: 300,
    dataset: {},
    parentElement: { clientWidth: 320 },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 300 }),
    getContext: () => ({
      clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {},
    }),
    set onclick(fn) { clickHandler = fn; },
    get onclick() { return clickHandler; },
  };
  const statusEl = { textContent: '' };
  const elements = {
    spacesGomokuCanvas: gcv,
    spacesGomokuStatus: statusEl,
    spacesBoardCanvas: {
      width: 1,
      height: 1,
      dataset: {},
      addEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 300 }),
      getContext: () => ({ clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
    },
  };
  const sandbox = {
    window: { innerHeight: 800, addEventListener() {} },
    document: {
      documentElement: { dataset: { theme: 'light' } },
      getElementById: id => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fn => fn(),
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Boolean,
    String,
  };
  const initFn = vm.runInNewContext(`${spacesSrc.replace('export function initSpacesModule', 'function initSpacesModule')}\ninitSpacesModule`, sandbox);
  const mod = initFn({
    getRoom: () => ({ joined: true, uid: myUid }),
    sendWs: msg => sent.push(msg),
    isHost: () => false,
    getMembers: () => curMembers,
    uploadChatFile: async () => {},
    applySpatialGain: () => {},
    noteText: txt => notes.push(txt),
    gomokuSeatGraceMs: 12000,
  });
  mod.setActiveMode('board', false);

  const clickCell = (row, col) => {
    const pad = 18;
    const step = (300 - pad * 2) / 14;
    clickHandler({ clientX: pad + col * step, clientY: pad + row * step });
  };

  return {
    mod,
    sent,
    notes,
    clickCell,
    setMembers(next) { curMembers = next.slice(); mod.onRosterChanged(); },
  };
}

test('Gomoku: brief disconnect (<12s) keeps seat locked; permanent leave (>=12s) unlocks seat without soft-lock', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setupSpacesHarness({
    myUid: 6, // spectator uid=6
    members: [{ uid: 2 }, { uid: 4 }, { uid: 6 }],
  });

  // uid=2 plays black (0,0), uid=4 plays white (0,1) -> now black's turn (uid=2)
  h.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 2, row: 0, col: 0, color: 1 });
  h.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 4, row: 0, col: 1, color: 2 });

  // Spectator uid=6 cannot steal black seat while uid=2 is present
  h.clickCell(1, 1);
  assert.equal(h.sent.length, 0);

  // uid=2 briefly disconnects for 5s and reconnects -> seat MUST stay locked to uid=2
  h.setMembers([{ uid: 4 }, { uid: 6 }]);
  t.mock.timers.tick(5000);
  h.clickCell(1, 1);
  assert.equal(h.sent.length, 0);
  h.setMembers([{ uid: 2 }, { uid: 4 }, { uid: 6 }]);
  t.mock.timers.tick(10000); // timer was cancelled when uid=2 returned!
  h.clickCell(1, 1);
  assert.equal(h.sent.length, 0);

  // Now uid=2 leaves permanently -> after 12s grace, black seat unlocks and uid=6 can take over!
  h.setMembers([{ uid: 4 }, { uid: 6 }]);
  t.mock.timers.tick(11999);
  h.clickCell(1, 1);
  assert.equal(h.sent.length, 0);
  t.mock.timers.tick(1);
  h.clickCell(1, 1);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].kind, 'stone');
  assert.equal(h.sent[0].color, 1);
  assert.equal(h.sent[0].row, 1);
  assert.equal(h.sent[0].col, 1);

  // Clean up on leave
  h.mod.onLeaveRoom();
});

test('Gomoku: dual-client 2s skew syncs seat rebind on handoff stone, cancels stale timer, and never overwrites present owner', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Client A (uid=6 spectator taking over) & Client B (uid=4 white) see black uid=2 leave 2s apart
  const clientA = setupSpacesHarness({ myUid: 6, members: [{ uid: 2 }, { uid: 4 }, { uid: 6 }] });
  const clientB = setupSpacesHarness({ myUid: 4, members: [{ uid: 2 }, { uid: 4 }, { uid: 6 }] });

  const broadcastStone = (fromUid, row, col, color) => {
    const msg = { type: 'board-event', kind: 'stone', fromUid, row, col, color };
    clientA.mod.handleWsMessage(msg);
    clientB.mod.handleWsMessage(msg);
  };
  broadcastStone(2, 0, 0, 1); // uid=2 black
  broadcastStone(4, 0, 1, 2); // uid=4 white

  // While original black uid=2 is still PRESENT on B, a stray black stone from uid=6 must NOT overwrite uid=2 on B
  const clientPresent = setupSpacesHarness({ myUid: 8, members: [{ uid: 2 }, { uid: 4 }, { uid: 6 }, { uid: 8 }] });
  clientPresent.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 2, row: 0, col: 0, color: 1 });
  clientPresent.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 4, row: 0, col: 1, color: 2 });
  clientPresent.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 6, row: 1, col: 1, color: 1 });
  clientPresent.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 4, row: 1, col: 2, color: 2 });
  // Back to black's turn; uid=8 still blocked because uid=2 is present and seat was NOT overwritten by uid=6
  clientPresent.clickCell(2, 2);
  assert.equal(clientPresent.sent.length, 0);

  // T=0s: Client A sees uid=2 leave; T=2s: Client B sees uid=2 leave
  clientA.setMembers([{ uid: 4 }, { uid: 6 }]);
  t.mock.timers.tick(2000);
  clientB.setMembers([{ uid: 4 }, { uid: 6 }]);

  // T=12s: Client A's grace expires -> uid=6 claims black and plays (1,1); B receives it at T=12s (2s BEFORE B's own timer expires!)
  t.mock.timers.tick(10000);
  clientA.clickCell(1, 1);
  assert.equal(clientA.sent.length, 1);
  clientB.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 6, row: 1, col: 1, color: 1 });

  // T=14s: B's old timer would have fired here, MUST have been cancelled so black stays bound to uid=6 on B!
  t.mock.timers.tick(2500);
  // White (uid=4 on B) plays (1,2) -> next turn is black (uid=6)
  clientB.clickCell(1, 2);
  assert.equal(clientB.sent.length, 1);
  clientA.mod.handleWsMessage({ type: 'board-event', kind: 'stone', fromUid: 4, row: 1, col: 2, color: 2 });
  // Client B (uid=4 white) tries to play black's turn -> must be rejected (proves B kept black bound to uid=6, NOT cleared to 0!)
  const beforeB = clientB.sent.length;
  clientB.clickCell(2, 2);
  assert.equal(clientB.sent.length, beforeB);
  // Client A (uid=6 new black owner) plays (2,2) cleanly!
  clientA.clickCell(2, 2);
  assert.equal(clientA.sent.length, 2);

  clientA.mod.onLeaveRoom();
  clientB.mod.onLeaveRoom();
  clientPresent.mod.onLeaveRoom();
});
