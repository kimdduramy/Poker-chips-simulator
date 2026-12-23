import { describe, expect, it } from 'vitest';
import { originAllowed, randomCode } from '../src/http';
import { newRoom } from '../src/room';
import { LostRoom } from '../src/store';
import { api, Client, createRoom, main, open, SITE, startServer, store, table, tokenFor } from './client';

describe('http api', () => {
  it('reports health and creates rooms with valid codes', async () => {
    expect((await api('/api/health')).status).toBe(200);
    const code = await createRoom();
    expect(code).toMatch(/^[A-HJKMNP-Z]{4}$/);
    const info = await api(`/api/rooms/${code}`);
    expect(await info.json()).toEqual({ code, phase: 'lobby', cardMode: false, players: [] });
  });

  it('returns 404 for unknown or malformed rooms without creating them', async () => {
    expect((await api('/api/rooms/ZZZZ')).status).toBe(404);
    expect((await api('/api/rooms/zz1')).status).toBe(404);
    expect(await open('/api/rooms/ZZZZ/ws')).toBe(404);
    expect(await store.read('ZZZZ')).toBeNull();
  });

  it('rejects foreign origins and non websocket upgrades', async () => {
    const code = await createRoom();
    expect(await open(`/api/rooms/${code}/ws`, { Origin: 'https://evil.example' })).toBe(403);
    // Hosting과 Cloud Run은 주소가 달라서, 허용한 사이트에서 바로 연결할 수 있어야 해요
    const ws = await open(`/api/rooms/${code}/ws`, { Origin: SITE });
    expect(ws).not.toBeTypeOf('number');
    (ws as Exclude<typeof ws, number>).close();
    expect((await api(`/api/rooms/${code}/ws`)).status).toBe(426);
    const allowed = [SITE];
    expect(originAllowed(undefined, allowed)).toBe(true);
    expect(originAllowed(SITE, allowed)).toBe(true);
    expect(originAllowed('http://localhost:5173', allowed)).toBe(true);
    expect(originAllowed(`${SITE}.evil.com`, allowed)).toBe(false);
    expect(originAllowed('http://my-poker.web.app', allowed)).toBe(false);
    expect(originAllowed('https://evil.example', allowed)).toBe(false);
    expect(originAllowed('null', allowed)).toBe(false);
  });

  it('rate limits table creation per address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) {
      const res = await api('/api/rooms', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' } });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it('generates codes from the unambiguous alphabet', () => {
    for (let i = 0; i < 200; i++) expect(randomCode()).toMatch(/^[A-HJKMNP-Z]{4}$/);
  });
});

describe('joining', () => {
  it('first player hosts, names must be unique, and reconnecting keeps the seat', async () => {
    const { code, clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    expect(ana.state.room.hostId).toBe(idOf(ana));
    expect(ana.state.you.isHost).toBe(true);
    expect(ben.state.you.isHost).toBe(false);
    expect(ana.state.room.members.map((m) => m.name)).toEqual(['Ana', 'Ben']);

    const dup = await Client.connect(code, tokenFor(99));
    const reply = await dup.request({ type: 'join', name: ' ana ' });
    expect(reply).toMatchObject({ type: 'err', code: 'INVALID' });

    const again = await Client.connect(code, tokenFor(2));
    expect(again.state.you.id).toBe(idOf(ben));
    const info = await (await api(`/api/rooms/${code}`)).json();
    expect(info).toMatchObject({ players: ['Ana', 'Ben'] });
  });

  it('requires hello before anything else and rejects malformed or oversized messages', async () => {
    const code = await createRoom();
    const c = await Client.connect(code);
    expect(await c.request({ type: 'join', name: 'X' })).toMatchObject({ code: 'FORBIDDEN' });
    c.raw('{nope');
    await c.waitFor((m) => m.type === 'err' && m.code === 'INVALID');
    c.raw(JSON.stringify({ type: 'join', name: 'x'.repeat(3000) }));
    await c.waitFor(() => c.closed !== null);
    expect(c.closed?.code).toBe(1009);
  });

  it('rate limits floods', async () => {
    const code = await createRoom();
    const c = await Client.connect(code, tokenFor(7));
    for (let i = 0; i < 60; i++) c.send({ type: 'cancelClaim' });
    await c.waitFor((m) => m.type === 'err' && m.code === 'RATE');
  });
});

describe('playing a hand', () => {
  it('runs a full hand with turn enforcement, stale protection and awards', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben', 'Cat']);
    const [ana, ben, cat] = clients;
    const v0 = ana.state.v;

    expect(await ben.request({ type: 'start', v: v0 })).toMatchObject({ code: 'FORBIDDEN' });
    await ana.ok({ type: 'start', v: v0 });
    let s = await cat.settle();
    expect(s.room.game.phase).toBe('betting');
    expect(s.room.game.toActId).toBe(idOf(ana));
    expect(ana.state.you.legal).toMatchObject({ toCall: 10, canRaise: true, minRaiseTo: 20 });
    expect(ben.state.you.legal).toBeNull();

    expect(await ben.request({ type: 'act', v: s.v, kind: 'call' })).toMatchObject({ code: 'NOT_TURN' });
    const stale = await ana.request({ type: 'act', v: s.v - 1, kind: 'call' });
    expect(stale).toMatchObject({ code: 'STALE' });

    await ana.ok({ type: 'act', v: ana.state.v, kind: 'raise', amount: 40 });
    await ben.ok({ type: 'act', v: ben.state.v, kind: 'call' });
    await cat.ok({ type: 'act', v: cat.state.v, kind: 'call' });
    s = await ana.settle();
    expect(s.room.game.street).toBe(1);
    expect(s.room.log.map((l) => l.text)).toEqual(
      expect.arrayContaining(['Ana 레이즈 40', 'Ben 콜 35', 'Cat 콜 30', '플랍']),
    );

    for (let street = 1; street <= 3; street++) {
      for (let i = 0; i < 3; i++) {
        const turn = ana.state.room.game.toActId;
        const c = clients.find((x) => idOf(x) === turn)!;
        await c.ok({ type: 'act', v: c.state.v, kind: 'check' });
      }
    }
    s = await ana.settle();
    expect(s.room.game.phase).toBe('showdown');
    const pot = s.room.game.pots.find((p) => !p.paid)!;
    expect(pot.amount).toBe(120);

    // 승자 지급은 방장만
    expect(await ben.request({ type: 'award', v: s.v, winners: { [pot.id]: [idOf(cat)] } })).toMatchObject({ code: 'FORBIDDEN' });
    const bad = await ana.request({ type: 'award', v: s.v, winners: { [pot.id]: ['0000000000000000'] } });
    expect(bad).toMatchObject({ code: 'INVALID' });
    await ana.ok({ type: 'award', v: s.v, winners: { [pot.id]: [idOf(cat)] } });
    s = await ana.settle();
    expect(s.room.game.phase).toBe('done');
    expect(s.room.game.players.find((p) => p.id === idOf(cat))?.stack).toBe(1080);
    expect(s.room.log.at(-1)?.text).toBe('Cat 120 획득');

    const vDone = s.v;
    expect(await ben.request({ type: 'next', v: vDone })).toMatchObject({ code: 'FORBIDDEN' });
    const [first, second] = await Promise.all([
      ana.request({ type: 'next', v: vDone }),
      ana.request({ type: 'next', v: vDone }),
    ]);
    expect([first.type, second.type].sort()).toEqual(['err', 'ok']);
    s = await ana.settle();
    expect(s.room.game.handNo).toBe(2);
  });

  it('undo restores the previous game state, and a double undo only steps back once', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    await ana.ok({ type: 'act', v: ana.state.v, kind: 'raise', amount: 100 });
    let s = await ben.settle();
    expect(s.room.undoLabel).toBe('Ana 레이즈 100');
    const v = s.v;
    expect(await ben.request({ type: 'undo', v })).toMatchObject({ code: 'FORBIDDEN' });
    const [a, b] = await Promise.all([ana.request({ type: 'undo', v }), ana.request({ type: 'undo', v })]);
    expect([a.type, b.type].sort()).toEqual(['err', 'ok']);
    s = await ana.settle();
    expect(s.room.game.toActId).toBe(idOf(ana));
    expect(s.room.game.currentBet).toBe(10);
    expect(s.room.log.at(-1)?.text).toMatch(/되돌림: Ana 레이즈 100/);
  });

  it('redo replays an undone change, only for the host, and a new change clears it', async () => {
    const { clients } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    await ana.ok({ type: 'act', v: ana.state.v, kind: 'raise', amount: 100 });
    let s = await ana.ok({ type: 'undo', v: ana.state.v });
    s = await ana.settle();
    expect(s.room.game.currentBet).toBe(10);
    expect(s.room.redoLabel).toBe('Ana 레이즈 100');
    expect(await ben.request({ type: 'redo', v: s.v })).toMatchObject({ code: 'FORBIDDEN' });
    await ana.ok({ type: 'redo', v: s.v });
    s = await ana.settle();
    expect(s.room.game.currentBet).toBe(100);
    expect(s.room.redoLabel).toBeNull();
    expect(s.room.undoLabel).toBe('Ana 레이즈 100');

    // 되돌린 뒤 새 행동을 하면 다시 하기는 사라져요
    await ana.ok({ type: 'undo', v: s.v });
    s = await ana.settle();
    expect(s.room.redoLabel).not.toBeNull();
    await ana.ok({ type: 'act', v: s.v, kind: 'call' });
    s = await ana.settle();
    expect(s.room.redoLabel).toBeNull();
    expect(await ana.request({ type: 'redo', v: s.v })).toMatchObject({ code: 'INVALID' });
  });

  it('undo never removes someone who joined afterwards', async () => {
    const { code, clients } = await table(['Ana', 'Ben']);
    const [ana] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    const late = await Client.connect(code, tokenFor(50));
    await late.ok({ type: 'join', name: 'Late' });
    await ana.ok({ type: 'undo', v: ana.state.v });
    const s = await late.settle();
    expect(s.room.game.phase).toBe('lobby');
    expect(s.room.game.players.map((p) => p.name)).toEqual(['Ana', 'Ben', 'Late']);
    expect(s.you.id).not.toBeNull();
  });

  it('host settings and stack edits are host only and queue during a hand', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    const settings = { sb: 25, bb: 50, startingStack: 5000, buyInPrice: 2000 };
    expect(await ben.request({ type: 'settings', v: ben.state.v, settings })).toMatchObject({ code: 'FORBIDDEN' });
    await ana.ok({ type: 'start', v: ana.state.v });
    await ana.ok({ type: 'settings', v: ana.state.v, settings });
    let s = await ben.settle();
    expect(s.room.game.pendingSettings).toEqual(settings);
    expect(await ana.request({ type: 'setStack', v: s.v, playerId: idOf(ben), stack: 1 })).toMatchObject({
      code: 'PHASE',
    });
    await ana.ok({ type: 'act', v: ana.state.v, kind: 'fold' });
    await ana.ok({ type: 'setStack', v: ana.state.v, playerId: idOf(ben), stack: 3000 });
    await ana.ok({ type: 'next', v: ana.state.v });
    s = await ana.settle();
    expect(s.room.game.settings).toEqual(settings);
    expect(s.room.game.currentBet).toBe(50);
  });
});

describe('seats and devices', () => {
  it('nobody can act while the dealer is still dealing', async () => {
    const { code, clients } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    await ben.settle();
    // 테스트에선 대기 시간이 꺼져 있어서, 딜러가 까는 중인 상태를 직접 만들어요
    const room = (await main.liveRoom(code)) as unknown as { s: { dealUntil: number | null } };
    room.s.dealUntil = Date.now() + 5000;
    const t = ana.state.room.game.toActId!;
    const c = clients.find((x) => x.state.you.id === t)!;
    const legal = c.state.you.legal!;
    expect(await c.request({ type: 'act', v: c.state.v, kind: legal.canCheck ? 'check' : 'call' })).toMatchObject({
      code: 'PHASE',
    });
    room.s.dealUntil = Date.now() - 1000;
    await c.ok({ type: 'act', v: c.state.v, kind: legal.canCheck ? 'check' : 'call' });
  });

  it('acting for someone is only allowed when they are away or have no phone', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    await ana.ok({ type: 'addSeat', name: 'Dee' });
    let s = await ben.settle();
    const dee = s.room.members.find((m) => m.name === 'Dee')!;
    expect(dee.manual).toBe(true);

    await ana.ok({ type: 'start', v: ana.state.v });
    s = await ben.settle();
    const turn = s.room.game.toActId!;
    if (turn === idOf(ana)) {
      expect(await ben.request({ type: 'act', v: s.v, kind: 'call', playerId: idOf(ana) })).toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    // Play until it is Dee's turn, then anyone may act for Dee.
    for (let i = 0; i < 6 && ben.state.room.game.toActId !== dee.id; i++) {
      const t = ben.state.room.game.toActId!;
      const c = clients.find((x) => idOf(x) === t)!;
      const legal = c.state.you.legal!;
      await c.ok({ type: 'act', v: c.state.v, kind: legal.canCheck ? 'check' : 'call' });
    }
    expect(ben.state.room.game.toActId).toBe(dee.id);
    const game = ben.state.room.game;
    const deeSeat = game.players.find((p) => p.id === dee.id)!;
    const kind = game.currentBet > deeSeat.bet ? 'call' : 'check';
    await ben.ok({ type: 'act', v: ben.state.v, kind, playerId: dee.id });
    s = await ana.settle();
    expect(s.room.log.some((l) => l.text.startsWith('Dee ') && l.text.endsWith('(Ben 대신)'))).toBe(true);
  });

  it('a new device must be approved to take over a seat, and the old device is signed out', async () => {
    const { code, clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    const benId = idOf(ben);
    const phone2 = await Client.connect(code, tokenFor(77));
    await phone2.ok({ type: 'claim', playerId: benId });
    let s = await ana.settle();
    expect(s.room.claims).toHaveLength(1);
    expect(phone2.state.you.claimId).toBe(s.room.claims[0].id);
    await ana.ok({ type: 'resolveClaim', claimId: s.room.claims[0].id, allow: true });
    s = await phone2.settle();
    expect(s.you.id).toBe(benId);
    await ben.waitFor((m) => m.type === 'closed' && m.reason === 'replaced');
    expect(ana.state.room.log.at(-1)?.text).toBe('Ana님이 Ben의 자리를 새 기기로 옮김');
  });

  it('declined claims tell the requester', async () => {
    const { code, clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    const phone2 = await Client.connect(code, tokenFor(78));
    await phone2.ok({ type: 'claim', playerId: idOf(ben) });
    const claimId = (await ana.settle()).room.claims[0].id;
    await ana.ok({ type: 'resolveClaim', claimId, allow: false });
    await phone2.waitFor((m) => m.type === 'err' && m.code === 'FORBIDDEN');
    expect(phone2.state.you.id).toBeNull();
  });

  it('claims are approved automatically when nobody else is at the table', async () => {
    const { code, clients, idOf } = await table(['Ana']);
    const anaId = idOf(clients[0]);
    clients[0].ws.close(1000, 'bye');
    await new Promise((r) => setTimeout(r, 50));
    const phone2 = await Client.connect(code, tokenFor(79));
    await phone2.ok({ type: 'claim', playerId: anaId });
    expect((await phone2.settle()).you.id).toBe(anaId);
  });

  it('kicking folds the player, closes their socket and passes nothing else', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben', 'Cat']);
    const [ana, ben, cat] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    expect(await ben.request({ type: 'kick', playerId: idOf(cat) })).toMatchObject({ code: 'FORBIDDEN' });
    await ana.ok({ type: 'kick', playerId: idOf(cat) });
    await cat.waitFor((m) => m.type === 'closed' && m.reason === 'kicked');
    const s = await ben.settle();
    const catSeat = s.room.game.players.find((p) => p.name === 'Cat');
    expect(catSeat?.folded).toBe(true);
    expect(s.room.members.map((m) => m.name)).toEqual(['Ana', 'Ben']);
  });

  it('when the host leaves, the table closes for everyone instead of living on', async () => {
    const { clients, code } = await table(['Ana', 'Ben', 'Cat']);
    const [ana, ben, cat] = clients;
    await ana.ok({ type: 'leave' });
    await ben.waitFor((m) => m.type === 'closed' && m.reason === 'ended');
    await cat.waitFor((m) => m.type === 'closed' && m.reason === 'ended');
    const info = await api(`/api/rooms/${code}`);
    expect(info.status).toBe(404);
  });

  it('when someone else leaves, the table carries on with the same host', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben', 'Cat']);
    const [ana, ben] = clients;
    await ben.ok({ type: 'leave' });
    const s = await ana.settle();
    expect(s.room.hostId).toBe(idOf(ana));
    expect(s.room.members.map((m) => m.name)).toEqual(['Ana', 'Cat']);
  });

  it('host can be taken over only when the host is away', async () => {
    const { clients } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    expect(await ben.request({ type: 'takeHost' })).toMatchObject({ code: 'FORBIDDEN' });
    ana.ws.close(1000, 'bye');
    await new Promise((r) => setTimeout(r, 50));
    await ben.ok({ type: 'takeHost' });
    expect(ben.state.you.isHost).toBe(true);
  });
});

describe('lifecycle', () => {
  it('persists state and expires idle rooms', async () => {
    const { code, clients } = await table(['Ana', 'Ben']);
    expect((await store.read(code))?.room.v).toBe(clients[0].state.v);

    const room = (await main.liveRoom(code)) as unknown as {
      s: { lastActivity: number };
      run(job: () => Promise<void>): Promise<void>;
      expire(): Promise<void>;
    };
    room.s.lastActivity = 0;
    await room.run(() => room.expire());
    await clients[0].waitFor((m) => m.type === 'closed' && m.reason === 'expired');
    expect((await api(`/api/rooms/${code}`)).status).toBe(404);
    expect(await store.read(code)).toBeNull();
  });

  it('an expired room that was never deleted is gone, and its code can be used again', async () => {
    const code = await createRoom();
    const old = newRoom(code, false);
    expect(await store.create(code, old)).toBe(false);
    const lease = (await store.claim(code, () => undefined))!;
    old.room.lastActivity = 0;
    await lease.save(old);
    lease.release();
    expect((await api(`/api/rooms/${code}`)).status).toBe(404);
    expect(await open(`/api/rooms/${code}/ws`)).toBe(404);
    expect(await store.create(code, newRoom(code, true))).toBe(true);
    expect((await store.read(code))?.room.cardMode).toBe(true);
  });

  it('a table survives everyone disconnecting', async () => {
    const { code, clients } = await table(['Ana', 'Ben'], { cardMode: true });
    await clients[0].ok({ type: 'start', v: clients[0].state.v });
    const before = await clients[0].settle();
    for (const c of clients) c.ws.close();
    await new Promise((r) => setTimeout(r, 200));
    const back = await Client.connect(code, tokenFor(1));
    expect(back.state.you.hole).toEqual(before.you.hole);
    expect(back.state.room.game).toEqual(before.room.game);
  });

  it('when a deploy starts a new server, the table moves there without splitting in two', async () => {
    const { code, clients } = await table(['Ana', 'Ben', 'Cat']);
    const [ana, ben, cat] = clients;
    await ana.ok({ type: 'start', v: ana.state.v });
    const before = await ana.settle();

    // 새 서버에 Ben만 다시 연결하면, 옛 서버는 손을 떼고 남은 폰을 끊어요 (폰은 알아서 다시 연결해요)
    const next = await startServer();
    ben.ws.close();
    const ben2 = await Client.connect(code, tokenFor(2), next.base);
    expect(ben2.state.room.game).toEqual(before.room.game);
    await ana.waitFor(() => ana.closed !== null);
    await cat.waitFor(() => cat.closed !== null);
    expect(ana.closed?.code).toBe(1012);

    const ana2 = await Client.connect(code, tokenFor(1), next.base);
    await ana2.ok({ type: 'act', v: ana2.state.v, kind: 'call' });
    expect((await ben2.settle()).room.game).toEqual(ana2.state.room.game);
  });

  it('a server that lost the room cannot overwrite it', async () => {
    const code = await createRoom();
    const old = (await store.claim(code, () => undefined))!;
    const current = (await store.claim(code, () => undefined))!;
    await expect(old.save(old.data)).rejects.toThrow(LostRoom);
    await expect(old.remove()).rejects.toThrow(LostRoom);
    await current.save(current.data);
    await current.save(current.data);
    old.release();
    current.release();
  });

  it('bank: rebuy is a loan only the borrower can pay back, between hands', async () => {
    const { clients, idOf } = await table(['Ana', 'Ben']);
    const [ana, ben] = clients;
    expect(await ben.request({ type: 'repay', amount: 100 })).toMatchObject({ type: 'err', code: 'INVALID' });
    await ana.ok({ type: 'setStack', v: ana.state.v, playerId: idOf(ben), stack: 0 });
    await ben.ok({ type: 'rebuy' });
    let me = (await ben.settle()).room.game.players.find((p) => p.id === idOf(ben))!;
    expect(me).toMatchObject({ stack: 1000, loan: 1000 });
    await ben.ok({ type: 'repay', amount: 400 });
    me = (await ben.settle()).room.game.players.find((p) => p.id === idOf(ben))!;
    expect(me).toMatchObject({ stack: 600, loan: 600 });
    expect((await ana.settle()).room.log.at(-1)?.text).toBe('Ben 은행에 400 갚음');
  });
});
