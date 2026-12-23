import { createServer as createHttpServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { CODE_ALPHABET, CODE_LENGTH, isRoomCode, MAX_MESSAGE_BYTES } from '../../shared/protocol';
import { newRoom, Room, roomHistory, roomInfo, type RoomOptions } from './room';
import type { RoomStore } from './store';

export interface ServerOptions extends RoomOptions {
  store: RoomStore;
  /** 허용할 사이트 주소들 (예: https://my-poker.web.app). localhost는 항상 허용해요. */
  allowedOrigins?: string[];
  /** 테스트용: 테이블 만들기 횟수 제한을 두지 않아요 (e2e는 1분에 20개 넘게 만들어요) */
  createLimitOff?: boolean;
}

const CREATE_PER_MINUTE = 20;
/** 주소를 속여서 우회하더라도 넘을 수 없는 전체 한도 (Firestore 비용 보호) */
const CREATE_PER_MINUTE_TOTAL = 200;
const MAX_BODY_BYTES = 4096;
const SOCKET_CHECK_MS = 30_000;

export function randomCode() {
  const out: string[] = [];
  const bytes = new Uint8Array(16);
  while (out.length < CODE_LENGTH) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      // rejection sampling keeps every letter equally likely
      if (b < 256 - (256 % CODE_ALPHABET.length) && out.length < CODE_LENGTH) {
        out.push(CODE_ALPHABET[b % CODE_ALPHABET.length]);
      }
    }
  }
  return out.join('');
}

export function originAllowed(origin: string | undefined, allowed: string[] = []) {
  if (!origin) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return true;
  return url.protocol === 'https:' && allowed.includes(url.origin);
}

/** 1분마다 비우는 간단한 횟수 제한 */
class MinuteLimiter {
  private counts = new Map<string, number>();
  private minute = 0;

  take(key: string, limit: number) {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.counts.clear();
    }
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n <= limit;
  }
}

const header = (req: IncomingMessage, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** Firebase Hosting을 거치면 fastly-client-ip, 직접 오면 구글이 x-forwarded-for 맨 뒤에 붙여줘요 */
const clientIp = (req: IncomingMessage) =>
  header(req, 'fastly-client-ip') ?? header(req, 'x-forwarded-for')?.split(',').at(-1)?.trim() ?? 'local';

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return null;
  }
}

const pathParts = (req: IncomingMessage) => (req.url ?? '/').split('?')[0].split('/').filter(Boolean);

export function createServer(opts: ServerOptions) {
  const { store, allowedOrigins } = opts;
  const rooms = new Map<string, Promise<Room | null>>();
  const limiter = new MinuteLimiter();

  /** 이 서버가 맡고 있는 방. 없으면 저장소에서 넘겨받아요. */
  function liveRoom(code: string): Promise<Room | null> {
    const existing = rooms.get(code);
    if (existing) return existing;
    const loading: Promise<Room | null> = (async () => {
      const forget = () => {
        if (rooms.get(code) === loading) rooms.delete(code);
      };
      let room: Room | null = null;
      let lost = false;
      try {
        const lease = await store.claim(code, () => {
          lost = true;
          room?.abandon();
        });
        if (lease) {
          room = new Room(lease, opts, forget);
          if (lost) room.abandon();
        }
      } finally {
        if (!room) forget();
      }
      return room;
    })();
    rooms.set(code, loading);
    return loading;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const parts = pathParts(req);
    if (parts[0] !== 'api') return json(res, { error: 'Not found' }, 404);
    if (parts[1] === 'health') return json(res, { ok: true });
    if (!originAllowed(req.headers.origin, allowedOrigins)) return json(res, { error: 'Forbidden' }, 403);

    if (parts[1] === 'rooms' && parts.length === 2 && req.method === 'POST') {
      if (
        !opts.createLimitOff &&
        !(limiter.take(clientIp(req), CREATE_PER_MINUTE) && limiter.take('*', CREATE_PER_MINUTE_TOTAL))
      ) {
        return json(res, { error: '테이블을 너무 많이 만들었어요. 1분 뒤에 다시 시도해 주세요.' }, 429);
      }
      // 본문은 없어도 돼요. { cardMode: true }면 카드 모드 테이블이에요.
      const body = (await readJson(req)) as { cardMode?: unknown } | null;
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = randomCode();
        if (await store.create(code, newRoom(code, body?.cardMode === true))) return json(res, { code }, 201);
      }
      return json(res, { error: '테이블을 만들지 못했어요' }, 503);
    }

    if (parts[1] === 'rooms' && parts.length >= 3) {
      const code = parts[2].toUpperCase();
      if (!isRoomCode(code)) return json(res, { error: 'Not found' }, 404);
      const info = parts.length === 3;
      if (req.method === 'GET' && (info || (parts.length === 4 && parts[3] === 'history'))) {
        const data = await store.read(code);
        if (!data) return json(res, { error: '그 코드의 테이블이 없어요' }, 404);
        if (info) return json(res, roomInfo(data.room));
        const debug = header(req, 'x-debug-code');
        const history = roomHistory(data.room, header(req, 'x-token') ?? '', debug?.slice(0, 16) ?? null);
        if (history === 'forbidden') return json(res, { error: '이 테이블에 앉은 사람만 볼 수 있어요' }, 403);
        if (history === 'bad-code') return json(res, { error: '디버그 코드가 맞지 않아요' }, 401);
        return json(res, history);
      }
      if (parts.length === 4 && parts[3] === 'ws') return json(res, { error: 'Expected WebSocket' }, 426);
    }
    return json(res, { error: 'Not found' }, 404);
  }

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('request error', e);
      if (!res.headersSent) json(res, { error: '문제가 생겼어요' }, 500);
      else res.destroy();
    });
  });

  // ---------- WebSocket ----------

  // 큰 메시지는 방에서 1009로 닫아요. 여기 한도는 그보다 훨씬 큰 걸 메모리에 담지 않으려는 거예요.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES * 8 });
  const alive = new WeakSet<WebSocket>();

  const refuse = (socket: Duplex, status: number) => {
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const parts = pathParts(req);
    const code = parts[2]?.toUpperCase() ?? '';
    const isWs = parts.length === 4 && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'ws';
    if (!isWs || !isRoomCode(code)) return refuse(socket, 404);
    if (!originAllowed(req.headers.origin, allowedOrigins)) return refuse(socket, 403);
    let room = await liveRoom(code);
    // 마침 비워지던 방이면 한 번 더 불러와요
    if (room?.disposed) room = await liveRoom(code);
    if (!room) return refuse(socket, 404);
    if (room.disposed || room.full) return refuse(socket, 503);
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.add(ws);
      ws.on('pong', () => alive.add(ws));
      room.accept(ws);
    });
    room.releaseIfEmpty();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    upgrade(req, socket, head).catch((e) => {
      console.error('upgrade error', e);
      refuse(socket, 500);
    });
  });

  // 인사 없이 사라진 폰의 연결을 정리해요. 남겨두면 Cloud Run이 계속 켜져 있어서 요금이 나가요.
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, SOCKET_CHECK_MS);
  sweep.unref();

  return {
    server,
    liveRoom,
    async shutdown() {
      clearInterval(sweep);
      server.close();
      const live = await Promise.allSettled(rooms.values());
      await Promise.all(live.map((r) => (r.status === 'fulfilled' ? r.value?.shutdown() : undefined)));
    },
  };
}
