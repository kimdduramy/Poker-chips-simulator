import type { AddressInfo } from 'node:net';
import { afterAll } from 'vitest';
import { WebSocket } from 'ws';
import type { ClientMessage, ServerMessage } from '../../shared/protocol';
import { FirestoreStore } from '../src/firestoreStore';
import { createServer } from '../src/http';
import { MemoryStore, type RoomStore } from '../src/store';

type StateMsg = Extract<ServerMessage, { type: 'state' }>;

export const SITE = 'https://my-poker.web.app';

/** 보통은 메모리 저장소로, `npm run test:firestore`에서는 Firestore 에뮬레이터로 같은 테스트를 돌려요 */
export const store: RoomStore = process.env.FIRESTORE_EMULATOR_HOST ? new FirestoreStore() : new MemoryStore();

/** 진짜 서버를 빈 포트에 띄워요. 테스트는 바로바로 행동해야 해서 딜러 대기 시간은 꺼요 (잠금 자체는 따로 테스트). */
export async function startServer() {
  const app = createServer({ store, allowedOrigins: [SITE], dealLockOff: true });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  afterAll(() => app.shutdown());
  return { ...app, base };
}

export const main = await startServer();

export const api = (path: string, init?: RequestInit) => fetch(`${main.base}${path}`, init);

/** WebSocket 연결. 서버가 거절하면 HTTP 상태 코드를 돌려줘요. */
export function open(path: string, headers: Record<string, string> = {}, base = main.base) {
  return new Promise<WebSocket | number>((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}${path}`, { headers });
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.on('error', reject);
  });
}

let ipCounter = 0;

export async function createRoom(ip = `10.0.0.${++ipCounter}`, opts: { cardMode?: boolean } = {}): Promise<string> {
  const res = await api('/api/rooms', {
    method: 'POST',
    headers: { 'fastly-client-ip': ip },
    body: opts.cardMode ? JSON.stringify({ cardMode: true }) : undefined,
  });
  if (res.status !== 201) throw new Error(`create failed ${res.status}`);
  return ((await res.json()) as { code: string }).code;
}

export const tokenFor = (n: number) => n.toString(16).padStart(64, '0');

/** 같은 서버, 같은 테이블에 연결된 클라이언트들 */
const tables = new Map<string, Set<Client>>();
const peersOf = (key: string) => {
  if (!tables.has(key)) tables.set(key, new Set());
  return tables.get(key)!;
};

export class Client {
  messages: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private waiters: (() => void)[] = [];
  private seq = 0;

  private constructor(
    public ws: WebSocket,
    private peers: Set<Client>,
  ) {
    peers.add(this);
    ws.addEventListener('message', (e) => {
      if (e.data !== 'pong') this.messages.push(JSON.parse(e.data as string));
      this.flush();
    });
    ws.addEventListener('close', (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.peers.delete(this);
      this.flush();
    });
  }

  static async connect(code: string, token?: string, base?: string) {
    const ws = await open(`/api/rooms/${code}/ws`, {}, base);
    if (typeof ws === 'number') throw new Error(`upgrade failed ${ws}`);
    const client = new Client(ws, peersOf(`${base} ${code}`));
    if (token) {
      client.send({ type: 'hello', token });
      await client.waitFor((m) => m.type === 'state');
    }
    return client;
  }

  private flush() {
    const ws = this.waiters;
    this.waiters = [];
    ws.forEach((w) => w());
  }

  send(msg: ClientMessage | Record<string, unknown>) {
    this.seq += 1;
    this.ws.send(JSON.stringify({ ...msg, seq: this.seq }));
    return this.seq;
  }

  raw(data: string) {
    this.ws.send(data);
  }

  /** Waits for a message after `from` (index) matching the predicate. */
  async waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => m is T, from?: number): Promise<T>;
  async waitFor(pred: (m: ServerMessage) => boolean, from?: number): Promise<ServerMessage>;
  async waitFor(pred: (m: ServerMessage) => boolean, from = 0): Promise<ServerMessage> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const hit = this.messages.slice(from).find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.messages.slice(from).map((m) => m.type))}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  /** Sends a message and resolves with its ok or err reply. */
  async request(msg: ClientMessage | Record<string, unknown>) {
    const from = this.messages.length;
    const seq = this.send(msg);
    const reply = await this.waitFor((m) => (m.type === 'ok' || m.type === 'err') && m.seq === seq, from);
    return reply as Extract<ServerMessage, { type: 'ok' | 'err' }>;
  }

  async ok(msg: ClientMessage | Record<string, unknown>) {
    const reply = await this.request(msg);
    if (reply.type !== 'ok') throw new Error(`expected ok for ${JSON.stringify(msg)}, got ${JSON.stringify(reply)}`);
    // 진짜 네트워크라 다른 폰에는 조금 늦게 도착해요. 모두 같은 상태를 볼 때까지 기다려요.
    const { v } = this.state;
    await Promise.all(
      [...this.peers]
        .filter((c) => c.messages.some((m) => m.type === 'state'))
        .map((c) => c.waitFor(() => c.closed !== null || c.messages.some((m) => m.type === 'state' && m.v >= v))),
    );
    return this.state;
  }

  get state(): StateMsg {
    const s = [...this.messages].reverse().find((m): m is StateMsg => m.type === 'state');
    if (!s) throw new Error('no state yet');
    return s;
  }

  async settle() {
    await new Promise((r) => setTimeout(r, 30));
    return this.state;
  }
}

export async function table(names: string[], opts: { cardMode?: boolean } = {}) {
  const code = await createRoom(undefined, opts);
  const clients: Client[] = [];
  for (let i = 0; i < names.length; i++) {
    const c = await Client.connect(code, tokenFor(i + 1));
    await c.ok({ type: 'join', name: names[i] });
    clients.push(c);
  }
  await clients[0].settle();
  const idOf = (c: Client) => c.state.you.id as string;
  return { code, clients, idOf };
}
