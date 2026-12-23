// 房间服务器的测试：用假的存储和假的连接代替 Cloudflare 的运行环境
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MajiangRoom } from '../server/room.js';
import worker from '../server/worker.js';

const FAST = { turn: 5000, claim: 5000, setup: 5000, disconnected: 0, away: 60, restore: 5000, pauseHuman: 0, pauseBot: 0, pauseOther: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what) {
  for (let i = 0; i < 1000; i++) {
    const v = check();
    if (v) return v;
    await sleep(2);
  }
  throw new Error(`等不到：${what}`);
}

function fakeState(data = new Map()) {
  const state = {
    data,
    alarm: null,
    ready: null,
    storage: {
      get: async (k) => data.get(k),
      put: async (k, v) => { data.set(k, v); },
      deleteAll: async () => data.clear(),
      setAlarm: async (t) => { state.alarm = t; },
    },
    blockConcurrencyWhile: (fn) => { state.ready = fn(); return state.ready; },
  };
  return state;
}

async function openRoom(data, timing = {}) {
  const state = fakeState(data);
  const room = new MajiangRoom(state, {}, { ...FAST, ...timing });
  await state.ready;
  return { room, state };
}

async function createRoom(variant = 'simple', timing) {
  const r = await openRoom(new Map(), timing);
  const res = await r.room.fetch(new Request('https://room/claim', { method: 'POST', body: JSON.stringify({ variant }) }));
  assert.equal(res.status, 200);
  return r;
}

class Client {
  constructor(room, name, token, role = 'player') {
    this.msgs = [];
    this.on = {};
    room.attach(this);
    this.say({ t: 'join', role, name, token });
  }
  addEventListener(type, fn) { this.on[type] = fn; }
  send(text) { this.msgs.push(JSON.parse(text)); }
  close() { this.drop(); }
  say(msg) { this.on.message({ data: JSON.stringify(msg) }); }
  drop() { this.on.close(); }
  last(t) { return this.msgs.filter((m) => m.t === t).at(-1); }
  get state() { return this.last('state'); }
  get token() { return this.last('welcome').token; }
  get seat() { return this.last('welcome').seat; }
}

const discard = (c) => c.say({ t: 'act', id: c.state.pending.id, choice: answer(c.state.pending) });
function answer(req) {
  if (req.kind === 'claim') return { type: 'pass' };
  return { type: 'discard', tile: req.discards[0] };
}

test('房间：房主暂时掉线，座位和房主身份都保留', async () => {
  const { room } = await createRoom();
  const host = new Client(room, '房主');
  const guest = new Client(room, '客人');
  host.drop();
  assert.equal(guest.state.lobby.host, 0);
  assert.equal(guest.state.lobby.seats[0].connected, false);
  const back = new Client(room, '房主', host.token);
  assert.equal(back.seat, 0);
  await sleep(FAST.away + 30); // 回来以后，之前的计时不能再把他踢掉
  assert.equal(guest.state.lobby.seats[0].name, '房主');
  assert.equal(guest.state.lobby.host, 0);
});

test('房间：掉线太久才让出座位和房主', async () => {
  const { room } = await createRoom();
  const host = new Client(room, '房主');
  const guest = new Client(room, '客人');
  host.drop();
  await until(() => guest.state.lobby.seats[0] === null, '座位空出来');
  assert.equal(guest.state.lobby.host, 1);
});

test('房间：自己离开马上让出座位', async () => {
  const { room } = await createRoom();
  const host = new Client(room, '房主');
  const guest = new Client(room, '客人');
  host.say({ t: 'leave' });
  assert.equal(guest.state.lobby.seats[0], null);
  assert.equal(guest.state.lobby.host, 1);
});

test('房间：过期编号的操作不算到下一步头上', async () => {
  const { room } = await createRoom();
  const c = new Client(room, '甲');
  c.say({ t: 'start' });
  const first = await until(() => c.state.pending?.kind === 'turn' && c.state.pending, '轮到自己');
  c.say({ t: 'act', id: first.id - 1, choice: answer(first) });
  assert.match(c.last('error').msg, /慢了一步/);
  assert.equal(c.state.pending.id, first.id);
  // 不合法的操作带回编号，让页面重新显示按钮
  c.say({ t: 'act', id: first.id, choice: { type: 'discard', tile: 99 } });
  assert.equal(c.last('error').id, first.id);
  discard(c);
  assert.notEqual(c.state.pending?.id, first.id);
  room.reset('simple');
});

// 每种玩法都打到一半"重启服务器"，局面必须一模一样，而且能打完
for (const variant of ['simple', 'wuhan', 'koukou', 'kawuxing', 'huanghuang', 'hongzhong', 'xuezhan']) {
  test(`房间：重启后接着打（${variant}）`, async () => {
    const { room, state } = await createRoom(variant);
    const a = new Client(room, '甲');
    const b = new Client(room, '乙');
    a.say({ t: 'start' });

    const step = (c) => {
      const p = c.state?.pending;
      if (!p) return false;
      const choice = p.kind === 'swap' || p.kind === 'dingque'
        ? null
        : p.actions.find((x) => x.type === 'hu') ?? answer(p);
      if (choice) c.say({ t: 'act', id: p.id, choice });
      else p.kind === 'dingque' ? c.say({ t: 'act', id: p.id, choice: { suit: 1 } }) : c.say({ t: 'act', id: p.id, choice: { tiles: sameSuit(c.state.view.players[c.seat].hand) } });
      return true;
    };
    let acted = 0;
    await until(() => {
      for (const c of [a, b]) if (acted < 8 && step(c)) acted++;
      return acted >= 8 || room.phase === 'ended';
    }, '打几步');
    if (room.phase === 'playing') await until(() => room.pending.some(Boolean) || room.phase === 'ended', '等人操作');
    if (room.phase === 'ended') return; // 很快就有人胡了

    const pick = (v) => ({ ...v, players: v.players.map(({ connected, ...p }) => p) });
    const before = [0, 1].map((s) => pick(room.stateFor(s).view));
    const saved = new Map(state.data); // 此刻的存档
    const tokens = [a.token, b.token];
    const logs = [...room.logs];
    room.reset('simple'); // 旧服务器停掉

    const { room: room2 } = await openRoom(saved);
    await until(() => room2.pending.some(Boolean), '重启后等人操作');
    const a2 = new Client(room2, '甲', tokens[0]);
    const b2 = new Client(room2, '乙', tokens[1]);
    assert.deepEqual([a2.seat, b2.seat], [0, 1]);
    assert.deepEqual(pick(a2.state.view), before[0]);
    assert.deepEqual(pick(b2.state.view), before[1]);
    // 对局记录不重复（后面多出来的只有"回来了"）
    assert.deepEqual(room2.logs.filter((l) => !/回来了/.test(l)), logs);

    await until(() => {
      step(a2);
      step(b2);
      return room2.phase === 'ended';
    }, '打完这局');
    assert.equal(room2.totals.reduce((x, y) => x + y, 0), 0);
  });
}

function sameSuit(hand) {
  return [0, 1, 2].map((s) => hand.filter((t) => Math.floor(t / 9) === s)).find((g) => g.length >= 3).slice(0, 3);
}

test('房间：存档和规则对不上时作废这局，积分保留', async () => {
  const { room, state } = await createRoom();
  const a = new Client(room, '甲');
  a.say({ t: 'start' });
  await until(() => a.state.pending, '轮到自己');
  discard(a);
  await until(() => a.state.pending, '再轮到自己');
  const data = JSON.parse(state.data.get('room'));
  data.record.answers[0][0] = { type: 'discard', tile: 99 };
  data.totals = [5, -5, 0, 0];
  room.reset('simple');
  const { room: room2 } = await openRoom(new Map([['room', JSON.stringify(data)], ['claimed', Date.now()]]));
  await until(() => room2.phase === 'lobby', '回到等候室');
  assert.deepEqual(room2.totals, [5, -5, 0, 0]);
  assert.equal(new Client(room2, '甲', a.token).seat, 0);
});

test('房间：没人用时到期清空，有人在就不清', async () => {
  const { room, state } = await createRoom();
  const a = new Client(room, '甲');
  assert.ok(state.alarm > Date.now());
  await room.alarm();
  assert.ok(state.data.has('room'));
  a.say({ t: 'leave' });
  await room.alarm();
  assert.equal(state.data.size, 0);
});

test('创建房间太频繁会被拒绝', async () => {
  const keys = [];
  const env = {
    CREATE_LIMIT: { limit: async ({ key }) => ({ success: keys.push(key) <= 1 }) },
    ROOMS: { idFromName: (x) => x, get: () => ({ fetch: async () => new Response('ok') }) },
  };
  const create = () => worker.fetch(new Request('https://x/majiang/api/create', {
    method: 'POST', body: '{}', headers: { 'CF-Connecting-IP': '203.0.113.1' },
  }), env);
  assert.equal((await create()).status, 200);
  const res = await create();
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /太频繁/);
  assert.deepEqual(keys, ['203.0.113.1', '203.0.113.1']);
});
