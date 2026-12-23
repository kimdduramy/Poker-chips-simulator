import type { Stored } from './room';

/** 저장소에 넣는 방 하나. 저장은 항상 통째로 해요. */
export interface RoomData {
  room: Stored;
  undo: unknown[];
  redo: unknown[];
}

/** 다른 서버가 이 방을 넘겨받았거나 방이 지워졌어요. 메모리의 상태는 더 이상 믿으면 안 돼요. */
export class LostRoom extends Error {}

/**
 * 방을 맡은 서버의 손잡이. 방 하나는 한 번에 서버 하나만 맡아요.
 * 배포 중에는 옛 서버와 새 서버가 잠깐 같이 떠 있어서, 새 서버가 방을 맡으면
 * 옛 서버의 save는 LostRoom으로 실패하고 onLost가 불려요.
 */
export interface Lease {
  data: RoomData;
  save(data: RoomData): Promise<void>;
  remove(): Promise<void>;
  /** 더 이상 맡지 않아요 (저장된 내용은 그대로) */
  release(): void;
}

export interface RoomStore {
  /** 이미 있는 코드면 false */
  create(code: string, data: RoomData): Promise<boolean>;
  /** 맡지 않고 읽기만 해요. 없거나 만료됐으면 null */
  read(code: string): Promise<RoomData | null>;
  /** 이 서버가 방을 맡아요. 없거나 만료됐으면 null */
  claim(code: string, onLost: () => void): Promise<Lease | null>;
}

export const IDLE_TTL_MS = 12 * 60 * 60 * 1000;
export const expired = (d: RoomData, now = Date.now()) => now >= d.room.lastActivity + IDLE_TTL_MS;

/** 개발·테스트용: 서버를 끄면 사라져요 */
export class MemoryStore implements RoomStore {
  private docs = new Map<string, { json: string; owner: object | null; onLost: (() => void) | null }>();

  async create(code: string, data: RoomData) {
    if (await this.read(code)) return false;
    this.docs.set(code, { json: JSON.stringify(data), owner: null, onLost: null });
    return true;
  }

  async read(code: string) {
    const doc = this.docs.get(code);
    if (!doc) return null;
    const data = JSON.parse(doc.json) as RoomData;
    return expired(data) ? null : data;
  }

  async claim(code: string, onLost: () => void): Promise<Lease | null> {
    const data = await this.read(code);
    const doc = this.docs.get(code);
    if (!data || !doc) return null;
    const owner = {};
    const previous = doc.onLost;
    doc.owner = owner;
    doc.onLost = onLost;
    previous?.();
    const check = () => {
      if (this.docs.get(code) !== doc || doc.owner !== owner) throw new LostRoom(code);
    };
    return {
      data,
      save: async (next) => {
        check();
        doc.json = JSON.stringify(next);
      },
      remove: async () => {
        check();
        this.docs.delete(code);
      },
      release: () => {
        if (doc.owner === owner) doc.owner = doc.onLost = null;
      },
    };
  }
}
