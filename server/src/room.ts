import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  act,
  addPlayer,
  award,
  repay,
  createGame,
  dealLockMs,
  findPlayer,
  handInProgress,
  legalActions,
  rebuy,
  removePlayer,
  RuleError,
  setSeatOrder,
  setSittingOut,
  setStack,
  startHand,
  updateSettings,
  type Game,
  type Settings,
  bySeat,
} from '../../shared/engine';
import { cryptoRandInt, newDeck, shuffle } from '../../shared/cards';
import { cleanName, sameName } from '../../shared/names';
import { isDebugCode } from '../../shared/debugCode';
import { autoAward, handValue, visibleBoard, type Deal } from '../../shared/showdown';
import {
  AWAY_AFTER_MS,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  PING,
  PONG,
  type ClaimView,
  type Envelope,
  type ErrorCode,
  type HandRecord,
  type LogEntry,
  type LogKind,
  type MemberView,
  type RoomView,
  type ServerMessage,
  type ShownHand,
} from '../../shared/protocol';
import { IDLE_TTL_MS, LostRoom, type Lease, type RoomData } from './store';

export const DEFAULT_SETTINGS: Settings = { sb: 5, bb: 10, startingStack: 1000, buyInPrice: 0 };
/** 폰 시계 차이로 버튼이 막 풀린 순간 누른 게 거절되지 않게 조금 봐줘요 */
const DEAL_GRACE_MS = 400;
const UNDO_DEPTH = 30;
const LOG_KEEP = 100;
const LOG_SEND = 100;
const HANDS_KEEP = 50;
export const MAX_SOCKETS = 40;
const MAX_MEMBERS = 10;
const RATE_PER_SEC = 8;
const RATE_BURST = 20;
const STREETS = ['프리플랍', '플랍', '턴', '리버'];

interface Member {
  id: string;
  name: string;
  tokenHash: string | null;
  manual: boolean;
  joinedAt: number;
}

interface Claim extends ClaimView {
  tokenHash: string;
  connId: string;
}

interface Snapshot {
  label: string;
  game: Game;
}

export interface Stored {
  code: string;
  createdAt: number;
  lastActivity: number;
  hostId: string | null;
  members: Member[];
  game: Game;
  v: number;
  log: LogEntry[];
  logSeq: number;
  claims: Claim[];
  turnStartedAt: number | null;
  turnId: string | null;
  /** 딜러가 카드를 까는 동안 베팅을 막는 시각과, 그게 어느 핸드·스트리트였는지 */
  dealUntil?: number | null;
  dealKey?: string | null;
  /** 카드 모드: 앱이 카드를 나눠주고 족보로 승자를 정해요 (테이블을 만들 때 정해요) */
  cardMode?: boolean;
  /** 카드 모드: 이번 핸드에 나눠준 카드. 절대 그대로 내보내지 않아요. */
  deal?: Deal | null;
  /** 끝난 핸드 기록 (최근 HANDS_KEEP판) */
  hands?: HandRecord[];
  /** 이번 핸드가 시작된 기록 줄 번호 */
  handLogFrom?: number;
}

export interface RoomOptions {
  /** 테스트용: 딜러 대기 시간을 두지 않아요 */
  dealLockOff?: boolean;
}

/** 폰 하나와의 연결. 보내기와 닫기는 상태가 저장된 뒤에 차례대로 나가요. */
interface Conn {
  ws: WebSocket;
  connId: string;
  memberId: string | null;
  tokenHash: string | null;
  lastSeen: number;
  /** 서버가 닫기로 한 연결 */
  closing: boolean;
  bucket: { tokens: number; at: number; strikes: number };
}

class Reject extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const deny = (code: ErrorCode, message: string): never => {
  throw new Reject(code, message);
};

export const randomId = (bytes = 8) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');

/** 새 테이블의 첫 상태 */
export function newRoom(code: string, cardMode: boolean): RoomData {
  const now = Date.now();
  return {
    room: {
      code,
      createdAt: now,
      lastActivity: now,
      hostId: null,
      members: [],
      game: createGame(DEFAULT_SETTINGS),
      v: 1,
      log: [],
      logSeq: 0,
      claims: [],
      turnStartedAt: null,
      turnId: null,
      dealUntil: null,
      dealKey: null,
      cardMode,
      deal: null,
    },
    undo: [],
    redo: [],
  };
}

export const roomInfo = (s: Stored) => ({
  code: s.code,
  phase: s.game.phase,
  cardMode: !!s.cardMode,
  players: s.members.map((m) => m.name),
});

/**
 * 핸드 기록: 이 테이블에 앉은 사람만 (기기 토큰으로 확인). 공개된 정보만 보내요.
 * 디버그 코드가 맞으면 모두의 시작 패(holes)까지 보내요. 틀리면 거절.
 */
export function roomHistory(s: Stored, token: string, asked: string | null) {
  if (!/^[a-f0-9]{64}$/.test(token)) return 'forbidden' as const;
  const hash = sha256(`${s.code}:${token}`);
  if (!s.members.some((m) => m.tokenHash === hash)) return 'forbidden' as const;
  if (asked !== null && !isDebugCode(s.code, asked)) return 'bad-code' as const;
  const debug = asked !== null;
  const hands = (s.hands ?? []).map((h) => (debug ? h : { ...h, holes: undefined }));
  return { code: s.code, cardMode: !!s.cardMode, debug, hands };
}

const fmt = (n: number) => n.toLocaleString('en-US');

const isOpen = (c: Conn) => !c.closing && c.ws.readyState === WebSocket.OPEN;

export class Room {
  private s: Stored | null;
  private undo: Snapshot[];
  /** 되돌린 상태들: 다시 하기(redo)로 앞으로 갈 수 있어요. 새 변경이 생기면 비워요. */
  private redo: Snapshot[];
  private conns = new Set<Conn>();
  /** 한 번에 하나씩 처리해요: 상태 바꾸기 → 저장 → 보내기 */
  private queue: Promise<void> = Promise.resolve();
  private outbox: (() => void)[] = [];
  private dirty = false;
  private expiry: NodeJS.Timeout | undefined;
  /** Set when the host leaves: the table closes for everyone once the reply is sent. */
  private closeAfterReply = false;
  /** 이 서버가 더 이상 맡지 않는 방 */
  disposed = false;

  constructor(
    private lease: Lease,
    private opts: RoomOptions,
    private onDispose: () => void,
  ) {
    this.s = lease.data.room;
    this.undo = lease.data.undo as Snapshot[];
    this.redo = lease.data.redo as Snapshot[];
    this.scheduleExpiry();
  }

  get full() {
    return this.conns.size >= MAX_SOCKETS;
  }

  // ---------- 저장과 순서 ----------

  /**
   * 저장이 끝난 뒤에만 답장과 새 상태를 내보내요. 그래서 폰이 본 상태는 서버가 꺼져도 남아 있어요.
   * 저장하지 못하면 메모리 상태를 버리고 모두 다시 연결하게 해요.
   */
  private run(job: () => void | Promise<void>): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (this.disposed) return;
      try {
        await job();
        if (this.dirty && this.s) {
          this.dirty = false;
          await this.lease.save({ room: this.s, undo: this.undo, redo: this.redo });
        }
      } catch (e) {
        if (!(e instanceof LostRoom)) console.error('room save error', e);
        this.abandon();
        return;
      }
      if (this.disposed) return;
      for (const send of this.outbox.splice(0)) send();
      if (!this.s || this.conns.size === 0) this.dispose();
    });
    return this.queue;
  }

  private dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.expiry);
    this.lease.release();
    this.onDispose();
  }

  /** 이 서버는 손을 떼요. 폰들은 자동으로 다시 연결해서 저장된 상태를 이어받아요. */
  abandon() {
    if (this.disposed) return;
    this.outbox = [];
    this.dispose();
    for (const c of this.conns) c.ws.close(1012, 'Reconnect');
  }

  /** 연결이 붙기도 전에 끊겼으면 방을 붙잡고 있지 않아요 */
  releaseIfEmpty() {
    void this.run(() => undefined);
  }

  /** 서버가 꺼질 때: 하던 저장을 끝내고 손을 떼요 */
  async shutdown() {
    await this.queue;
    this.abandon();
  }

  private scheduleExpiry() {
    clearTimeout(this.expiry);
    if (!this.s) return;
    this.expiry = setTimeout(() => void this.run(() => this.expire()), this.s.lastActivity + IDLE_TTL_MS - Date.now());
    this.expiry.unref();
  }

  private async expire() {
    if (!this.s) return;
    if (Date.now() < this.s.lastActivity + IDLE_TTL_MS) {
      this.scheduleExpiry();
      return;
    }
    for (const c of this.conns) {
      this.send(c, { type: 'closed', reason: 'expired' });
      this.close(c, 4004, 'Room expired');
    }
    await this.wipe();
  }

  private async wipe() {
    this.s = null;
    this.undo = [];
    this.redo = [];
    this.dirty = false;
    await this.lease.remove();
  }

  // ---------- WebSocket ----------

  accept(ws: WebSocket) {
    const now = Date.now();
    const c: Conn = {
      ws,
      connId: randomId(),
      memberId: null,
      tokenHash: null,
      lastSeen: now,
      closing: false,
      bucket: { tokens: RATE_BURST, at: now, strikes: 0 },
    };
    this.conns.add(c);
    ws.on('message', (data, isBinary) => this.onMessage(c, isBinary ? null : data.toString()));
    ws.on('close', () => {
      this.conns.delete(c);
      void this.run(() => this.dropConnection(c));
    });
    ws.on('error', () => ws.terminate());
  }

  private onMessage(c: Conn, message: string | null) {
    if (this.disposed || c.closing) return;
    if (message === PING) {
      c.lastSeen = Date.now();
      c.ws.send(PONG);
      return;
    }
    if (message === null || message.length > MAX_MESSAGE_BYTES) {
      c.closing = true;
      c.ws.close(1009, 'Message too large');
      return;
    }
    if (!this.takeToken(c)) {
      if (c.bucket.strikes > 20) {
        c.closing = true;
        c.ws.close(4008, 'Too many messages');
      } else {
        const err: ServerMessage = { type: 'err', code: 'RATE', message: '너무 빨라요. 천천히 눌러 주세요' };
        c.ws.send(JSON.stringify(err));
      }
      return;
    }
    c.lastSeen = Date.now();
    void this.run(() => this.process(c, message));
  }

  private async process(c: Conn, message: string) {
    if (!this.s || c.closing) return;
    const msg = parseClientMessage(message);
    if (!msg) {
      this.send(c, { type: 'err', code: 'INVALID', message: '잘못된 요청이에요' });
      return;
    }
    try {
      this.handle(c, msg);
      if (msg.seq !== undefined) this.send(c, { type: 'ok', seq: msg.seq });
    } catch (e) {
      if (e instanceof Reject || e instanceof RuleError) {
        const code = e.code as ErrorCode;
        this.send(c, { type: 'err', seq: msg.seq, code, message: e.message });
        if (code === 'STALE') this.sendState(c);
      } else {
        console.error('room error', e);
        this.send(c, { type: 'err', seq: msg.seq, code: 'INVALID', message: '문제가 생겼어요' });
      }
    }
    if (this.closeAfterReply) {
      this.closeAfterReply = false;
      await this.closeTable(c);
    }
  }

  /** Ends the table: everyone else is told the host closed it, then the room is wiped. */
  private async closeTable(leaver: Conn) {
    for (const c of this.conns) {
      if (c !== leaver) this.send(c, { type: 'closed', reason: 'ended' });
      this.close(c, 4005, 'Table closed by host');
    }
    await this.wipe();
  }

  // ---------- dispatch ----------

  private handle(c: Conn, msg: Envelope) {
    const s = this.s as Stored;
    if (msg.type === 'hello') {
      c.tokenHash = sha256(`${s.code}:${msg.token}`);
      c.memberId = s.members.find((m) => m.tokenHash === c.tokenHash)?.id ?? null;
      this.broadcast();
      return;
    }
    if (!c.tokenHash) deny('FORBIDDEN', '먼저 연결해 주세요');

    const me = c.memberId ? s.members.find((m) => m.id === c.memberId) : undefined;
    const requireMember = () => me ?? deny('FORBIDDEN', '먼저 테이블에 참가해 주세요');
    const requireHost = () => {
      const m = requireMember();
      if (s.hostId !== m.id) deny('FORBIDDEN', '방장만 할 수 있어요');
      return m;
    };
    const checkV = (v: number) => {
      if (v !== s.v) deny('STALE', '테이블이 바뀌었어요. 다시 시도해 주세요.');
    };
    const nameOf = (id: string) => s.members.find((m) => m.id === id)?.name ?? findPlayer(s.game, id)?.name ?? '누군가';
    /** Self, the host, or anyone acting for a seat without a present player. */
    const requireControl = (targetId: string | undefined) => {
      const m = requireMember();
      const id = targetId ?? m.id;
      if (id === m.id || s.hostId === m.id) return id;
      const target = s.members.find((x) => x.id === id) ?? deny('INVALID', '없는 플레이어예요');
      if (!this.isAway(target)) deny('FORBIDDEN', `${target.name}님이 아직 자리에 있어요`);
      return id;
    };

    switch (msg.type) {
      case 'join': {
        if (me) deny('INVALID', '이미 앉아 있어요');
        const name = this.uniqueName(msg.name);
        if (s.members.length >= MAX_MEMBERS) deny('INVALID', '좌석이 꽉 찼어요');
        const member: Member = { id: randomId(), name, tokenHash: c.tokenHash, manual: false, joinedAt: Date.now() };
        s.game = addPlayer(s.game, member.id, name);
        s.members.push(member);
        s.hostId ??= member.id;
        s.claims = s.claims.filter((k) => k.connId !== c.connId);
        for (const other of this.conns) {
          if (other.tokenHash === c.tokenHash) {
            other.memberId = member.id;
          }
        }
        this.log('table', `${name} 입장`);
        this.commit();
        return;
      }
      case 'addSeat': {
        requireHost();
        const name = this.uniqueName(msg.name);
        if (s.members.length >= MAX_MEMBERS) deny('INVALID', '좌석이 꽉 찼어요');
        const member: Member = { id: randomId(), name, tokenHash: null, manual: true, joinedAt: Date.now() };
        s.game = addPlayer(s.game, member.id, name);
        s.members.push(member);
        this.log('table', `${name} 입장 (폰 없음)`);
        this.commit();
        return;
      }
      case 'claim': {
        if (me) deny('INVALID', '이미 앉아 있어요');
        const target = s.members.find((m) => m.id === msg.playerId) ?? deny('INVALID', '없는 플레이어예요');
        const othersHere = s.members.some((m) => m.id !== target.id && !this.isAway(m));
        const targetHere = !target.manual && !this.isAway(target);
        if (!othersHere && !targetHere) {
          this.applyClaim(target, c.tokenHash as string);
          this.log('table', `${target.name} 새 기기로 복귀`);
          this.commit();
          return;
        }
        s.claims = s.claims.filter((k) => k.connId !== c.connId);
        s.claims.push({
          id: randomId(),
          playerId: target.id,
          at: Date.now(),
          tokenHash: c.tokenHash as string,
          connId: c.connId,
        });
        this.commit();
        return;
      }
      case 'cancelClaim': {
        s.claims = s.claims.filter((k) => k.connId !== c.connId);
        this.commit();
        return;
      }
      case 'resolveClaim': {
        const m = requireMember();
        const claim = s.claims.find((c) => c.id === msg.claimId) ?? deny('INVALID', '이미 처리된 요청이에요');
        s.claims = s.claims.filter((c) => c.id !== claim.id);
        const target = s.members.find((x) => x.id === claim.playerId);
        if (msg.allow && target) {
          this.applyClaim(target, claim.tokenHash);
          this.log('table', `${m.name}님이 ${target.name}의 자리를 새 기기로 옮김`);
        } else {
          for (const other of this.conns) {
            if (other.connId === claim.connId) {
              this.send(other, { type: 'err', code: 'FORBIDDEN', message: '테이블에서 요청을 거절했어요' });
            }
          }
        }
        this.commit();
        return;
      }
      case 'start': {
        requireHost();
        checkV(msg.v);
        if (s.game.phase !== 'lobby') deny('PHASE', '이미 게임이 시작됐어요');
        this.mutate('게임 시작', (g) => startHand(g));
        return;
      }
      case 'next': {
        // 핸드 진행(다음 핸드·승자 지급·되돌리기)은 방장만. 방장이 자리를 비우면 takeHost로 넘겨받아요.
        requireHost();
        checkV(msg.v);
        if (s.game.phase !== 'done') deny('PHASE', '아직 핸드가 끝나지 않았어요');
        this.mutate('다음 핸드 시작', (g) => startHand(g));
        return;
      }
      case 'act': {
        const m = requireMember();
        checkV(msg.v);
        if (s.dealUntil && Date.now() < s.dealUntil - DEAL_GRACE_MS) {
          deny('PHASE', '딜러가 카드를 까는 중이에요. 잠깐만요!');
        }
        const actorId = msg.playerId ?? m.id;
        if (actorId !== m.id) {
          const target = s.members.find((x) => x.id === actorId) ?? deny('INVALID', '없는 플레이어예요');
          if (!this.isAway(target)) deny('FORBIDDEN', `${target.name}님이 아직 자리에 있어요`);
        }
        const before = s.game;
        const after = act(before, actorId, { kind: msg.kind, amount: msg.amount });
        const text = this.describeAction(before, after, actorId);
        const suffix = actorId !== m.id ? ` (${m.name} 대신)` : '';
        this.mutate(text + suffix, () => after, 'action');
        return;
      }
      case 'award': {
        requireHost();
        checkV(msg.v);
        this.mutate('팟 지급', (g) => award(g, msg.winners));
        return;
      }
      case 'undo': {
        const m = requireHost();
        checkV(msg.v);
        const peek = this.undo.at(-1) ?? deny('INVALID', '되돌릴 게 없어요');
        this.guardCardUndo(peek.game);
        const snap = this.undo.pop() as Snapshot;
        this.redo.push({ label: snap.label, game: s.game });
        if (this.redo.length > UNDO_DEPTH) this.redo.shift();
        s.game = this.withCards(this.reconcile(snap.game));
        s.v += 1;
        this.log('undo', `${m.name} 되돌림: ${snap.label}`);
        this.commit();
        return;
      }
      case 'redo': {
        const m = requireHost();
        checkV(msg.v);
        const peek = this.redo.at(-1) ?? deny('INVALID', '다시 할 게 없어요');
        this.guardCardUndo(peek.game);
        const snap = this.redo.pop() as Snapshot;
        this.undo.push({ label: snap.label, game: s.game });
        if (this.undo.length > UNDO_DEPTH) this.undo.shift();
        s.game = this.withCards(this.reconcile(snap.game));
        s.v += 1;
        this.log('undo', `${m.name} 다시 하기: ${snap.label}`);
        this.commit();
        return;
      }
      case 'sit': {
        const id = requireControl(msg.playerId);
        this.mutate(`${nameOf(id)} ${msg.out ? '싯아웃' : '싯인'}`, (g) => setSittingOut(g, id, msg.out), 'table');
        return;
      }
      case 'rebuy': {
        const id = requireControl(msg.playerId);
        this.mutate(
          `${nameOf(id)} 리바이 ${fmt(s.game.settings.startingStack)}`,
          (g) => rebuy(g, id),
          'table',
        );
        return;
      }
      case 'repay': {
        // 빚은 본인만 갚을 수 있어요
        const m = requireMember();
        this.mutate(`${m.name} 은행에 ${fmt(msg.amount)} 갚음`, (g) => repay(g, m.id, msg.amount), 'table');
        return;
      }
      case 'leave': {
        const m = requireMember();
        // 방장이 직접 나가면 옛 방이 남지 않도록 테이블을 모두에게 닫아요.
        // (방장이 그냥 끊긴 경우에는 takeHost로 다른 사람이 넘겨받을 수 있어요.)
        if (s.hostId === m.id) {
          this.closeAfterReply = true;
          return;
        }
        this.removeMember(m, 'left');
        return;
      }
      case 'kick': {
        const host = requireHost();
        if (msg.playerId === host.id) deny('INVALID', '나가기를 이용해 주세요');
        const target = s.members.find((x) => x.id === msg.playerId) ?? deny('INVALID', '없는 플레이어예요');
        this.removeMember(target, 'kicked');
        return;
      }
      case 'settings': {
        requireHost();
        checkV(msg.v);
        const pending = s.game.phase === 'betting' || s.game.phase === 'showdown';
        const { sb, bb, startingStack } = msg.settings;
        this.mutate(
          `블라인드 ${fmt(sb)}/${fmt(bb)}, 시작 스택 ${fmt(startingStack)}${pending ? ' (다음 핸드부터)' : ''}`,
          (g) => updateSettings(g, msg.settings),
          'table',
        );
        return;
      }
      case 'setStack': {
        requireHost();
        checkV(msg.v);
        this.mutate(
          `${nameOf(msg.playerId)} 스택 ${fmt(msg.stack)}(으)로 수정`,
          (g) => setStack(g, msg.playerId, msg.stack),
          'table',
        );
        return;
      }
      case 'seatOrder': {
        requireHost();
        checkV(msg.v);
        this.mutate('좌석 순서 변경', (g) => setSeatOrder(g, msg.ids), 'table');
        return;
      }
      case 'transferHost': {
        const host = requireHost();
        const target = s.members.find((x) => x.id === msg.playerId) ?? deny('INVALID', '없는 플레이어예요');
        if (target.manual) deny('INVALID', '폰 없는 자리예요');
        s.hostId = target.id;
        this.log('table', `${host.name} → ${target.name} 방장 넘김`);
        this.commit();
        return;
      }
      case 'takeHost': {
        const m = requireMember();
        if (m.manual) deny('FORBIDDEN', '할 수 없어요');
        const host = s.members.find((x) => x.id === s.hostId);
        if (host && !this.isAway(host)) deny('FORBIDDEN', `${host.name}님이 아직 방장이에요`);
        s.hostId = m.id;
        this.log('table', `${m.name} 새 방장`);
        this.commit();
        return;
      }
    }
  }

  // ---------- state changes ----------

  private mutate(label: string, fn: (g: Game) => Game, kind: LogKind = 'hand') {
    const s = this.s as Stored;
    const before = s.game;
    const after = this.withCards(fn(before));
    this.undo.push({ label, game: before });
    this.redo = [];
    if (this.undo.length > UNDO_DEPTH) this.undo.shift();
    s.game = after;
    s.v += 1;
    this.logTransition(before, after, label, kind);
    this.commit();
  }

  private logTransition(before: Game, after: Game, label: string, kind: LogKind) {
    const s = this.s as Stored;
    const name = (id: string | null) => findPlayer(after, id)?.name ?? s.members.find((m) => m.id === id)?.name ?? '';
    if (after.handNo !== before.handNo) {
      this.log('hand', `핸드 #${after.handNo} · 버튼 ${name(after.buttonId)}`);
      s.handLogFrom = s.logSeq;
    } else if (kind !== 'hand') {
      this.log(kind, label);
    }
    if (after.phase === 'betting' && after.handNo === before.handNo && after.street !== before.street) {
      this.log('hand', STREETS[after.street]);
    }
    if (after.phase === 'showdown' && before.phase !== 'showdown') {
      this.log('hand', after.runout ? '올인 런아웃' : '쇼다운');
    }
    if (after.results.length > 0 && after.phase === 'done' && before.phase !== 'done') {
      const totals = new Map<string, number>();
      for (const r of after.results) totals.set(r.id, (totals.get(r.id) ?? 0) + r.amount);
      const deal = s.deal && s.deal.handNo === after.handNo ? s.deal : null;
      if (deal && after.reveal) {
        for (const id of after.reveal) {
          const value = handValue(deal, id);
          if (value) this.log('hand', `${name(id)} ${value.label}`);
        }
      }
      for (const [id, amount] of totals) {
        const p = findPlayer(after, id) ?? after.departed.find((d) => d.id === id);
        this.log('win', `${p?.name ?? '누군가'} ${fmt(amount)} 획득`);
      }
    }
    if (after.phase === 'done' && before.phase !== 'done' && after.handNo > 0) this.recordHand(after);
  }

  /** 핸드가 끝나면 공개된 정보만 모아 기록해요. 되돌렸다가 다시 끝나면 같은 핸드를 덮어써요. */
  private recordHand(g: Game) {
    const s = this.s as Stored;
    const name = (id: string | null) =>
      (id && (findPlayer(g, id)?.name ?? g.departed.find((d) => d.id === id)?.name ?? s.members.find((m) => m.id === id)?.name)) || '누군가';
    const deal = s.cardMode && s.deal && s.deal.handNo === g.handNo ? s.deal : null;
    const totals = new Map<string, number>();
    for (const r of g.results) totals.set(r.id, (totals.get(r.id) ?? 0) + r.amount);
    const start = s.log.find((e) => e.id === s.handLogFrom);
    const record: HandRecord = {
      handNo: g.handNo,
      startedAt: start?.at ?? Date.now(),
      cardMode: !!s.cardMode,
      sb: g.settings.sb,
      bb: g.settings.bb,
      button: name(g.buttonId),
      actions: (g.actions ?? []).map((a) => ({ street: a.street, name: name(a.id), kind: a.kind, to: a.to, allIn: a.allIn })),
      holes: deal
        ? bySeat(g)
            .filter((p) => deal.hole[p.id])
            .map((p) => ({ name: p.name, cards: deal.hole[p.id] }))
            // 핸드가 끝나기 전에 나간 사람도 받은 패는 남겨요
            .concat(
              Object.entries(deal.hole)
                .filter(([id]) => !findPlayer(g, id))
                .map(([id, cards]) => ({ name: name(id), cards })),
            )
        : [],
      board: deal ? visibleBoard(g, deal) : [],
      shown:
        deal && g.reveal
          ? g.reveal.flatMap((id) => {
              const value = handValue(deal, id);
              return value ? [{ name: name(id), cards: deal.hole[id], category: value.category, label: value.label }] : [];
            })
          : [],
      winners: [...totals].map(([id, amount]) => ({ name: name(id), amount })),
    };
    const hands = (s.hands ?? []).filter((h) => h.handNo !== g.handNo);
    hands.push(record);
    s.hands = hands.slice(-HANDS_KEEP);
  }

  private describeAction(before: Game, after: Game, id: string) {
    const p = findPlayer(after, id);
    const la = after.lastAction;
    if (!p || !la) return '행동';
    switch (la.kind) {
      case 'fold':
        return `${p.name} 폴드`;
      case 'check':
        return `${p.name} 체크`;
      case 'call':
        return la.allIn ? `${p.name} 올인 콜 ${fmt(la.amount)}` : `${p.name} 콜 ${fmt(la.amount)}`;
      case 'raise':
        if (la.allIn) return `${p.name} 올인 ${fmt(la.amount)}`;
        return before.currentBet === 0 ? `${p.name} 벳 ${fmt(la.amount)}` : `${p.name} 레이즈 ${fmt(la.amount)}`;
      default:
        return `${p.name} 행동`;
    }
  }

  // ---------- 카드 모드 ----------

  /** 새 핸드가 시작됐으면 카드를 나눠주고, 쇼다운에 왔으면 족보대로 팟을 지급해요. */
  private withCards(g: Game): Game {
    const s = this.s as Stored;
    if (!s.cardMode) return g;
    if (handInProgress(g) && g.handNo > 0 && s.deal?.handNo !== g.handNo) {
      const deck = shuffle(newDeck(), cryptoRandInt);
      const hole: Record<string, string[]> = {};
      for (const p of g.players.filter((q) => q.inHand)) hole[p.id] = [deck.pop()!, deck.pop()!];
      s.deal = { handNo: g.handNo, board: deck.slice(0, 5), hole };
    }
    return s.deal ? autoAward(g, s.deal) : g;
  }

  /** 카드 모드에서는 다른 핸드로 되돌아가지 못하게 해요 (이미 본 카드가 다시 섞이면 안 돼요). */
  private guardCardUndo(target: Game) {
    const s = this.s as Stored;
    if (s.cardMode && target.handNo !== s.game.handNo) {
      deny('INVALID', '카드 모드에서는 이전 핸드로 되돌릴 수 없어요');
    }
  }

  /** 쇼다운에서 공개된 패 */
  private shownHands(): ShownHand[] {
    const s = this.s as Stored;
    const g = s.game;
    const deal = s.deal;
    if (!s.cardMode || !deal || deal.handNo !== g.handNo || !g.reveal) return [];
    return g.reveal.flatMap((id) => {
      const value = handValue(deal, id);
      if (!value) return [];
      const name = findPlayer(g, id)?.name ?? g.departed.find((d) => d.id === id)?.name ?? '누군가';
      return [{ id, name, cards: deal.hole[id], label: value.label, best: value.best, made: value.made }];
    });
  }

  /** Undo restores game state only. Seats follow current membership. */
  private reconcile(game: Game): Game {
    const s = this.s as Stored;
    let g = game;
    for (const p of [...g.players]) {
      if (!s.members.some((m) => m.id === p.id) && !p.leaving) g = removePlayer(g, p.id);
    }
    for (const m of s.members) {
      if (!findPlayer(g, m.id)) {
        try {
          g = addPlayer(g, m.id, m.name);
        } catch {
          // table full of players still finishing a hand; they are seated next undo-free change
        }
      }
    }
    return g;
  }

  private removeMember(target: Member, how: 'left' | 'kicked') {
    const s = this.s as Stored;
    const before = s.game;
    const after = this.withCards(findPlayer(before, target.id) ? removePlayer(before, target.id) : before);
    s.members = s.members.filter((m) => m.id !== target.id);
    s.claims = s.claims.filter((c) => c.playerId !== target.id);
    if (s.hostId === target.id) {
      s.hostId = (s.members.find((m) => !m.manual && !this.isAway(m)) ?? s.members.find((m) => !m.manual))?.id ?? null;
    }
    for (const c of this.conns) {
      if (c.memberId !== target.id) continue;
      c.memberId = null;
      if (how === 'kicked') {
        this.send(c, { type: 'closed', reason: 'kicked' });
        this.close(c, 4002, 'Removed by host');
      }
    }
    this.undo.push({ label: `${target.name} ${how === 'left' ? '나감' : '내보내짐'}`, game: before });
    this.redo = [];
    if (this.undo.length > UNDO_DEPTH) this.undo.shift();
    s.game = after;
    s.v += 1;
    this.log('table', how === 'left' ? `${target.name} 나감` : `${target.name} 내보내짐`);
    this.logTransition(before, after, '', 'hand');
    this.commit();
  }

  private applyClaim(target: Member, tokenHash: string) {
    const s = this.s as Stored;
    target.tokenHash = tokenHash;
    target.manual = false;
    s.claims = s.claims.filter((c) => c.playerId !== target.id);
    for (const c of this.conns) {
      if (c.tokenHash === tokenHash) {
        c.memberId = target.id;
      } else if (c.memberId === target.id) {
        c.memberId = null;
        this.send(c, { type: 'closed', reason: 'replaced' });
        this.close(c, 4001, 'Seat moved to another device');
      }
    }
  }

  private uniqueName(raw: string) {
    const s = this.s as Stored;
    const name = cleanName(raw) ?? deny('INVALID', '이름을 정해 주세요');
    if (s.members.some((m) => sameName(m.name, name))) {
      deny('INVALID', `${name} 이름이 이미 있어요. 본인이라면 아래에서 이름을 누르세요.`);
    }
    return name;
  }

  private log(kind: LogKind, text: string) {
    const s = this.s as Stored;
    s.logSeq += 1;
    s.log.push({ id: s.logSeq, at: Date.now(), kind, text });
    if (s.log.length > LOG_KEEP) s.log.splice(0, s.log.length - LOG_KEEP);
  }

  private commit() {
    const s = this.s as Stored;
    const turn = s.game.toActId;
    if (turn !== s.turnId) {
      s.turnStartedAt = turn ? Date.now() : null;
      s.turnId = turn;
    }
    // 새 핸드나 새 스트리트가 열리면 딜러가 카드를 깔 시간만큼 베팅을 잠가요.
    // 되돌리기로 이미 진행된 스트리트에 돌아온 경우엔 누군가 행동했으니 잠그지 않아요.
    const g = s.game;
    const key = g.phase === 'betting' ? `${g.handNo}:${g.street}` : null;
    if (key !== (s.dealKey ?? null)) {
      // 카드 모드에서는 앱이 바로 카드를 깔아서 기다릴 필요가 없어요
      const ms = this.opts.dealLockOff || s.cardMode ? 0 : dealLockMs(g);
      s.dealUntil = ms > 0 ? Date.now() + ms : null;
      s.dealKey = key;
    }
    s.lastActivity = Date.now();
    this.persist();
    this.broadcast();
  }

  private persist() {
    this.dirty = true;
    this.scheduleExpiry();
  }

  // ---------- presence ----------

  private presence(memberId: string) {
    const now = Date.now();
    let connections = 0;
    let lastSeen = 0;
    for (const c of this.conns) {
      if (!isOpen(c)) continue;
      if (c.memberId !== memberId) continue;
      lastSeen = Math.max(lastSeen, c.lastSeen);
      if (now - c.lastSeen < AWAY_AFTER_MS) connections += 1;
    }
    return { connections, lastSeen };
  }

  private isAway(m: Member) {
    return m.manual || this.presence(m.id).connections === 0;
  }

  private dropConnection(c: Conn) {
    if (!this.s) return;
    const before = this.s.claims.length;
    this.s.claims = this.s.claims.filter((k) => k.connId !== c.connId);
    if (before !== this.s.claims.length) this.persist();
    this.broadcast();
  }

  private takeToken({ bucket: b }: Conn) {
    const now = Date.now();
    b.tokens = Math.min(RATE_BURST, b.tokens + ((now - b.at) / 1000) * RATE_PER_SEC);
    b.at = now;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    else b.strikes += 1;
    return ok;
  }

  // ---------- output ----------

  private view(): RoomView {
    const s = this.s as Stored;
    const members: MemberView[] = s.members.map((m) => ({
      id: m.id,
      name: m.name,
      manual: m.manual,
      ...this.presence(m.id),
    }));
    return {
      code: s.code,
      cardMode: !!s.cardMode,
      board: s.cardMode ? visibleBoard(s.game, s.deal) : [],
      shown: this.shownHands(),
      createdAt: s.createdAt,
      hostId: s.hostId,
      members,
      game: s.game,
      claims: s.claims.map(({ id, playerId, at }) => ({ id, playerId, at })),
      log: s.log.slice(-LOG_SEND),
      undoLabel: this.undo.at(-1)?.label ?? null,
      redoLabel: this.redo.at(-1)?.label ?? null,
      turnStartedAt: s.turnStartedAt,
      dealUntil: s.dealUntil ?? null,
    };
  }

  private stateFor(c: Conn, room: RoomView): ServerMessage {
    const s = this.s as Stored;
    const id = c.memberId;
    return {
      type: 'state',
      v: s.v,
      serverNow: Date.now(),
      room,
      you: {
        id,
        isHost: !!id && s.hostId === id,
        claimId: s.claims.find((k) => k.connId === c.connId)?.id ?? null,
        legal: id ? legalActions(s.game, id) : null,
        hole: this.holeFor(id),
      },
    };
  }

  /** 내 카드만 보내요. 이번 핸드 카드가 아니면 아무것도 안 보내요. */
  private holeFor(id: string | null): string[] | null {
    const s = this.s as Stored;
    const deal = s.deal;
    if (!s.cardMode || !id || !deal || deal.handNo !== s.game.handNo || s.game.handNo === 0) return null;
    return deal.hole[id] ?? null;
  }

  private sendState(c: Conn) {
    if (!this.s) return;
    this.send(c, this.stateFor(c, this.view()));
  }

  private broadcast() {
    if (!this.s) return;
    const room = this.view();
    for (const c of this.conns) {
      if (!isOpen(c) || !c.tokenHash) continue;
      this.send(c, this.stateFor(c, room));
    }
  }

  private send(c: Conn, msg: ServerMessage) {
    this.outbox.push(() => {
      if (c.ws.readyState !== WebSocket.OPEN) return;
      // 저장하는 동안 흐른 시간만큼 폰의 시계 보정이 틀어지지 않게, 보내는 순간의 시각을 넣어요
      c.ws.send(JSON.stringify(msg.type === 'state' ? { ...msg, serverNow: Date.now() } : msg));
    });
  }

  private close(c: Conn, code: number, reason: string) {
    c.closing = true;
    this.outbox.push(() => c.ws.close(code, reason));
  }
}
