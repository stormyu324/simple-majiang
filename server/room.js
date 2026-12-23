// 一个房间 = 一个 Durable Object。保存座位、观战者、玩法、累计积分和正在进行的对局，
// 所有牌局判定都在这里做；每个连接只收到它有权看到的内容：
//   - 玩家：自己的手牌 + 所有明牌（打出的、碰出的、亮倒的、每家张数）
//   - 观战者：只有明牌，局结束后才能看到所有人的手牌
//
// 存档：座位、积分和正在打的局都写进 storage。局面本身不存，只存随机数和每一步的选择，
// 服务器重启（例如重新部署）后重放一遍，就回到断掉的那一步。
import { Engine } from '../src/engine.js';
import { DEFAULT_VARIANT, VARIANTS, getVariant } from '../src/variants.js';

const WINDS = ['东', '南', '西', '北'];
const TURN_TIMEOUT = 30_000; // 出牌限时，超时由电脑替他打
const CLAIM_TIMEOUT = 15_000; // 胡/碰/杠/吃 限时
const SETUP_TIMEOUT = 30_000; // 换三张、定缺 限时
const DISCONNECTED_DELAY = 600; // 掉线的玩家由电脑代打，稍等一下让大家看清
const AWAY_GRACE = 90_000; // 掉线后座位和房主身份保留多久（比如切到微信发邀请）
const RESTORE_GRACE = 30_000; // 服务器重启后，等大家重新连上的时间，这段时间电脑不代打
const ROOM_TTL = 6 * 60 * 60 * 1000; // 房间空闲 6 小时后删除，房间号可以重新分配
const ALARM_EVERY = 10 * 60 * 1000; // 最多每 10 分钟推迟一次删除时间
const TIMING = {
  turn: TURN_TIMEOUT,
  claim: CLAIM_TIMEOUT,
  setup: SETUP_TIMEOUT,
  disconnected: DISCONNECTED_DELAY,
  away: AWAY_GRACE,
  restore: RESTORE_GRACE,
  pauseHuman: 300,
  pauseBot: 800,
  pauseOther: 500,
};
const MAX_NAME = 12;
const MAX_LOG = 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const forever = () => new Promise(() => {});
// 洗牌用加密级随机数，玩家没法从牌局里推算出后面的牌
const randomFloat = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
const cleanName = (name) => String(name ?? '').trim().slice(0, MAX_NAME) || '玩家';

export class MajiangRoom {
  // timing 只有测试会传，用来缩短各种等待时间
  constructor(state, env, timing) {
    this.state = state;
    this.timing = { ...TIMING, ...timing };
    this.seats = [null, null, null, null]; // { name, token, ws, connected, joinOrder, awayUntil, awayTimer }
    this.conns = new Map(); // ws -> { seat: number|null, role: 'player'|'spectator'|null }
    this.phase = 'lobby'; // lobby | playing | ended
    this.variant = DEFAULT_VARIANT;
    this.totals = [0, 0, 0, 0];
    this.dealer = 0;
    this.game = null;
    this.pending = [null, null, null, null]; // 正在等某个座位的玩家操作
    this.record = null; // 正在打的这局的存档 { names, humans, dealer, randoms, answers, logCount }
    this.restoreUntil = 0;
    // 请求编号从当前时间开始，服务器重启后也不会和之前的重复
    this.askCounter = Date.now();
    this.logs = [];
    this.joinCounter = 0;
    this.alarmAt = 0;
    state.blockConcurrencyWhile(() => this.load());
  }

  // ---------- 存档 ----------

  save() {
    const seats = this.seats.map((s) => s && { name: s.name, token: s.token, joinOrder: s.joinOrder });
    const { phase, variant, totals, dealer, logs, joinCounter, record } = this;
    this.state.storage.put('room', JSON.stringify({ seats, phase, variant, totals, dealer, logs, joinCounter, record }));
    this.touch();
  }

  // 有人在用就推迟删除时间
  touch() {
    const now = Date.now();
    if (now - this.alarmAt < ALARM_EVERY) return;
    this.alarmAt = now;
    this.state.storage.put('claimed', now);
    this.state.storage.setAlarm(now + ROOM_TTL);
  }

  // 太久没人用：清空存档，房间号可以重新分配
  async alarm() {
    if (this.conns.size > 0) {
      this.alarmAt = 0;
      this.touch();
      return;
    }
    this.reset(DEFAULT_VARIANT);
    this.alarmAt = 0;
    await this.state.storage.deleteAll();
  }

  async load() {
    const text = await this.state.storage.get('room');
    if (!text) return;
    const data = JSON.parse(text);
    this.variant = data.variant;
    this.totals = data.totals;
    this.dealer = data.dealer;
    this.logs = data.logs;
    this.joinCounter = data.joinCounter;
    this.seats = data.seats.map((s) => s && { ...s, ws: null, connected: false });
    for (const s of this.seats) if (s) this.startAway(s);
    if (data.phase === 'playing' && data.record) {
      this.phase = 'playing';
      this.restoreUntil = Date.now() + this.timing.restore;
      this.runGame(data.record, true);
    }
    // 上一局已经打完的话回到等候室，积分和座位都还在
  }

  get n() {
    return getVariant(this.variant).players;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/claim') {
      // 创建房间：没人在用、并且很久没被创建过的房间号才能分配出去
      const claimed = await this.state.storage.get('claimed');
      if (this.conns.size > 0 || (claimed && Date.now() - claimed < ROOM_TTL)) {
        return new Response('taken', { status: 409 });
      }
      const body = await request.json().catch(() => ({}));
      this.reset(VARIANTS[body.variant] ? body.variant : DEFAULT_VARIANT);
      this.alarmAt = 0;
      this.save();
      return new Response('ok');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('需要 WebSocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const claimed = await this.state.storage.get('claimed');
    if (!claimed) {
      server.send(JSON.stringify({ t: 'error', fatal: true, msg: '房间不存在，请检查房间号' }));
      server.close(4004, 'no such room');
    } else {
      this.attach(server);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  reset(variant) {
    for (const s of this.seats) clearTimeout(s?.awayTimer);
    for (const p of this.pending) clearTimeout(p?.timer);
    this.record = null;
    this.seats = [null, null, null, null];
    this.phase = 'lobby';
    this.variant = variant;
    this.totals = [0, 0, 0, 0];
    this.dealer = 0;
    this.game = null;
    this.pending = [null, null, null, null];
    this.logs = [];
  }

  attach(ws) {
    this.conns.set(ws, { seat: null, role: null });
    ws.addEventListener('message', (e) => {
      try {
        this.onMessage(ws, JSON.parse(e.data));
      } catch {
        this.send(ws, { t: 'error', msg: '消息格式不对' });
      }
    });
    const close = () => this.onClose(ws);
    ws.addEventListener('close', close);
    ws.addEventListener('error', close);
  }

  // ---------- 消息处理 ----------

  onMessage(ws, msg) {
    const conn = this.conns.get(ws);
    if (!conn) return;

    switch (msg.t) {
      case 'join':
        return this.join(ws, conn, msg);
      case 'sit':
        return this.sit(ws, conn, msg);
      case 'start':
        if (conn.seat !== this.hostSeat() || this.phase === 'playing') return;
        return this.startGame();
      case 'variant':
        if (conn.seat !== this.hostSeat()) return;
        return this.setVariant(ws, msg.id);
      case 'act': {
        if (conn.seat === null) return;
        const p = this.pending[conn.seat];
        // 回答的是已经超时的那一步：不能算到现在这一步头上（没带编号的是还没刷新的旧页面）
        if (msg.id !== undefined && msg.id !== p?.id) {
          return this.send(ws, { t: 'error', msg: '慢了一步，刚才那步已经超时自动处理了' });
        }
        if (!p) return;
        const choice = this.game.validate(conn.seat, p.req, msg.choice);
        if (!choice) return this.send(ws, { t: 'error', msg: '这一步不能这样走', id: p.id });
        return p.done(choice);
      }
      case 'leave':
        return this.leave(ws, conn);
      case 'ping':
        return this.send(ws, { t: 'pong' });
    }
  }

  freeSeat() {
    return this.seats.slice(0, this.n).findIndex((s) => s === null);
  }

  join(ws, conn, msg) {
    if (conn.role) return; // 每个连接只能 join 一次
    const name = cleanName(msg.name);

    let seat = null;
    let notice = null;
    if (msg.role === 'player') {
      // 断线重连：凭 token 回到原来的座位
      const back = this.seats.findIndex((s) => s && msg.token && s.token === msg.token);
      if (back !== -1) {
        seat = back;
        const s = this.seats[seat];
        if (s.ws && s.ws !== ws) {
          this.conns.delete(s.ws);
          try { s.ws.close(4000, 'replaced'); } catch {}
        }
        clearTimeout(s.awayTimer);
        s.awayUntil = 0;
        s.ws = ws;
        s.connected = true;
      } else if (this.phase !== 'playing') {
        // 开局前、或者一局打完等下一局时，可以坐空位
        seat = this.freeSeat();
        if (seat !== -1) {
          this.seats[seat] = { name, token: crypto.randomUUID(), ws, connected: true, joinOrder: ++this.joinCounter };
        } else {
          seat = null;
          notice = '房间已满，你正在观战';
        }
      } else {
        notice = '对局已经开始，你正在观战，下一局开始前可以入座';
      }
    }

    conn.seat = seat;
    conn.role = seat === null ? 'spectator' : 'player';
    this.send(ws, {
      t: 'welcome',
      role: conn.role,
      seat,
      token: seat === null ? null : this.seats[seat].token,
      notice,
      logs: this.logs,
    });
    if (seat !== null) this.log(`${this.seats[seat].name} ${this.phase === 'playing' ? '回来了' : '进入了房间'}`);
    if (seat !== null) this.save();
    this.broadcast();
  }

  // 观战者在开局前、或两局之间坐到空位上
  sit(ws, conn, msg) {
    if (conn.role !== 'spectator') return;
    if (this.phase === 'playing') return this.send(ws, { t: 'error', msg: '对局进行中，这局结束后才能入座' });
    const seat = this.freeSeat();
    if (seat === -1) return this.send(ws, { t: 'error', msg: '没有空座位了' });
    const name = cleanName(msg.name);
    this.seats[seat] = { name, token: crypto.randomUUID(), ws, connected: true, joinOrder: ++this.joinCounter };
    conn.seat = seat;
    conn.role = 'player';
    this.send(ws, { t: 'welcome', role: 'player', seat, token: this.seats[seat].token, notice: '已入座', logs: this.logs });
    this.log(`${name} 入座了`);
    this.save();
    this.broadcast();
  }

  // 房主换玩法：积分清零；换成 3 人玩法时，北家的玩家挪到空位上
  setVariant(ws, id) {
    if (this.phase === 'playing' || !VARIANTS[id] || id === this.variant) return;
    const n = VARIANTS[id].players;
    const extra = this.seats.slice(n).filter(Boolean);
    const free = this.seats.slice(0, n).map((s, i) => (s ? -1 : i)).filter((i) => i !== -1);
    if (extra.length > free.length) {
      return this.send(ws, { t: 'error', msg: `${VARIANTS[id].name}只有 ${n} 个座位，人太多了` });
    }
    for (let i = n; i < 4; i++) {
      const s = this.seats[i];
      if (!s) continue;
      const to = free.shift();
      this.seats[to] = s;
      this.seats[i] = null;
      for (const c of this.conns.values()) if (c.seat === i) c.seat = to;
    }
    this.variant = id;
    this.totals = [0, 0, 0, 0];
    this.dealer = 0;
    this.phase = 'lobby';
    this.game = null;
    this.log(`玩法换成了 ${VARIANTS[id].name}，积分清零`);
    this.save();
    this.broadcast();
  }

  onClose(ws) {
    const conn = this.conns.get(ws);
    if (!conn) return;
    this.conns.delete(ws);
    const seat = conn.seat;
    if (seat !== null && this.seats[seat]?.ws === ws) {
      const s = this.seats[seat];
      s.connected = false;
      s.ws = null;
      this.startAway(s);
      if (this.phase === 'playing') {
        this.log(`${s.name} 掉线了，电脑先替他打`);
        // 正在等他操作的话，马上交给电脑
        this.pending[seat]?.done(null);
      } else {
        this.log(`${s.name} 暂时离开了，座位先留着`);
      }
    }
    this.broadcast();
  }

  // 掉线的人保留一会儿座位和房主身份，到时间还没回来再让出来
  startAway(s) {
    clearTimeout(s.awayTimer);
    s.awayUntil = Date.now() + this.timing.away;
    s.awayTimer = setTimeout(() => {
      s.awayUntil = 0;
      const seat = this.seats.indexOf(s);
      if (seat === -1 || s.connected) return;
      if (this.phase === 'lobby') {
        this.seats[seat] = null;
        this.log(`${s.name} 离开了房间`);
        this.save();
      }
      this.broadcast();
    }, this.timing.away);
  }

  // 自己点了"离开房间"：马上让出座位；对局中还是由电脑代打
  leave(ws, conn) {
    const { seat } = conn;
    const s = seat === null ? null : this.seats[seat];
    this.conns.delete(ws);
    if (s?.ws === ws) {
      clearTimeout(s.awayTimer);
      s.awayUntil = 0;
      s.connected = false;
      s.ws = null;
      if (this.phase === 'playing') {
        this.log(`${s.name} 离开了，电脑替他打`);
        this.pending[seat]?.done(null);
      } else {
        this.seats[seat] = null;
        this.log(`${s.name} 离开了房间`);
      }
      this.save();
    }
    try { ws.close(1000, 'left'); } catch {}
    this.broadcast();
  }

  // 在线，或者刚掉线、座位还保留着
  present(s) {
    return Boolean(s && (s.connected || s.awayUntil > Date.now()));
  }

  // 等某个座位的真人回答；掉线或超时返回 null，由电脑代替
  ask(seat, req) {
    const s = this.seats[seat];
    // 服务器刚重启时大家都还没连上，照常等，不急着让电脑代打
    const waiting = s && (s.connected || (this.present(s) && Date.now() < this.restoreUntil));
    if (!waiting) return sleep(this.timing.disconnected).then(() => null);
    const timeout = req.kind === 'turn' ? this.timing.turn : req.kind === 'claim' ? this.timing.claim : this.timing.setup;
    return new Promise((resolve) => {
      const p = {
        id: ++this.askCounter,
        req,
        deadline: Date.now() + timeout,
        done: (value) => {
          if (this.pending[seat] !== p) return;
          clearTimeout(p.timer);
          this.pending[seat] = null;
          resolve(value);
          this.broadcast();
        },
      };
      p.timer = setTimeout(() => p.done(null), timeout);
      this.pending[seat] = p;
      this.broadcast();
    });
  }

  hostSeat() {
    let host = null;
    this.seats.forEach((s, i) => {
      if (this.present(s) && (host === null || s.joinOrder < this.seats[host].joinOrder)) host = i;
    });
    return host;
  }

  startGame() {
    // 上一局掉线没回来的玩家让出座位，空座位都由电脑来打
    this.seats = this.seats.map((s) => (this.present(s) ? s : null));
    this.pending.forEach((p) => p && clearTimeout(p.timer));
    this.pending = [null, null, null, null];
    const n = this.n;
    const names = this.seats.slice(0, n).map((s, i) => s?.name ?? `电脑·${WINDS[i]}`);
    const humans = this.seats.slice(0, n).map((s) => s !== null);

    this.logs = [];
    this.phase = 'playing';
    this.restoreUntil = 0;
    this.runGame({ names, humans, dealer: this.dealer, randoms: [], answers: names.map(() => []), logCount: 0 });
    this.save();
  }

  // 开始一局；restore 为 true 时先按存档重放到断掉的那一步，再接着打
  runGame(record, restore = false) {
    const { names, humans, dealer } = record;
    const { timing } = this;
    const oldRandoms = restore ? [...record.randoms] : [];
    const oldLogs = restore ? record.logCount : 0;
    let logged = 0;
    this.record = record;
    const game = new Engine(getVariant(this.variant), {
      names,
      humans,
      dealer,
      random: () => {
        if (oldRandoms.length) return oldRandoms.shift();
        const x = randomFloat();
        record.randoms.push(x);
        return x;
      },
      replay: restore ? record.answers : null,
      onAnswer: (seat, choice) => {
        if (this.game !== game) return;
        record.answers[seat].push(choice);
        this.save();
      },
      decide: (seat, req) => this.ask(seat, req),
      log: (msg) => {
        if (this.game !== game || ++logged <= oldLogs) return; // 重放时不重复记录
        record.logCount = logged;
        this.log(msg);
      },
      onChange: () => this.game === game && !game.replaying && this.broadcast(),
      pause: async (kind, seat) => {
        if (game.replaying) return;
        await sleep(kind === 'discard' ? (humans[seat] ? timing.pauseHuman : timing.pauseBot) : timing.pauseOther);
        if (this.game !== game) await forever();
      },
    });
    this.game = game;
    game.play().then((result) => {
      if (this.game !== game) return;
      result.deltas.forEach((d, i) => { this.totals[i] += d; });
      this.dealer = result.nextDealer;
      this.phase = 'ended';
      this.record = null;
      this.save();
      this.broadcast();
    }).catch((err) => {
      // 不能让房间卡在"对局中"：这局作废，回到等候室，积分保留
      if (this.game !== game) return;
      this.pending.forEach((p) => clearTimeout(p?.timer));
      this.pending = [null, null, null, null];
      this.game = null;
      this.record = null;
      this.phase = 'lobby';
      this.log(`这局没法继续了（${err.message}），作废重开，积分不变`);
      this.save();
      this.broadcast();
    });
  }

  // ---------- 发送 ----------

  log(msg) {
    const text = String(msg).trim();
    if (!text || /^[-=]+$/.test(text)) return;
    this.logs.push(text);
    if (this.logs.length > MAX_LOG) this.logs.shift();
    for (const ws of this.conns.keys()) this.send(ws, { t: 'log', msg: text });
  }

  send(ws, data) {
    try {
      ws.send(JSON.stringify(data));
    } catch {}
  }

  broadcast() {
    for (const [ws, conn] of this.conns) {
      if (conn.role) this.send(ws, this.stateFor(conn.seat));
    }
  }

  // seat 为 null 表示观战者
  stateFor(seat) {
    const n = this.n;
    const lobby = {
      phase: this.phase,
      host: this.hostSeat(),
      variant: this.variant,
      n,
      spectators: [...this.conns.values()].filter((c) => c.role === 'spectator').length,
      seats: this.seats.map((s) => (s ? { name: s.name, connected: s.connected } : null)),
    };
    const totals = this.totals.slice(0, n);
    const g = this.game;
    if (!g) return { t: 'state', me: seat, lobby, view: null, pending: null, totals };

    const view = g.view(seat);
    view.players.forEach((p, i) => {
      p.connected = p.bot ? true : Boolean(this.seats[i]?.connected);
    });
    const mine = seat !== null ? this.pending[seat] : null;
    const pending = mine ? { id: mine.id, ...mine.req, remainingMs: Math.max(0, mine.deadline - Date.now()) } : null;
    return { t: 'state', me: seat, lobby, view, pending, totals };
  }
}
