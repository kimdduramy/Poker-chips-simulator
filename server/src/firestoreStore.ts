import { randomUUID } from 'node:crypto';
import { Firestore, Timestamp, type DocumentReference } from '@google-cloud/firestore';
import { expired, IDLE_TTL_MS, LostRoom, type Lease, type RoomData, type RoomStore } from './store';

const NOT_FOUND = 5;
const ALREADY_EXISTS = 6;
const FAILED_PRECONDITION = 9;
const codeOf = (e: unknown) => (e as { code?: number }).code;

/** Firestore는 배열 속 배열을 못 넣어서 상태는 JSON 글자로 넣어요. expiresAt은 TTL(자동 삭제)용이에요. */
const fields = (data: RoomData) => ({
  json: JSON.stringify(data),
  expiresAt: Timestamp.fromMillis(data.room.lastActivity + IDLE_TTL_MS),
});

/**
 * rooms/{코드} 문서 하나가 방 하나예요.
 * 저장할 때마다 "내가 마지막으로 쓴 그대로일 때만" 조건을 걸어서,
 * 서버 두 대가 같은 방을 동시에 고쳐 상태가 갈라지는 일을 막아요.
 */
export class FirestoreStore implements RoomStore {
  constructor(private db: Firestore = new Firestore()) {}

  private ref(code: string): DocumentReference {
    return this.db.collection('rooms').doc(code);
  }

  async create(code: string, data: RoomData) {
    const ref = this.ref(code);
    const doc = { ...fields(data), owner: null };
    try {
      await ref.create(doc);
      return true;
    } catch (e) {
      if (codeOf(e) !== ALREADY_EXISTS) throw e;
    }
    // TTL 삭제는 하루쯤 늦을 수 있어서, 만료된 방의 코드는 바로 다시 써요
    const snap = await ref.get();
    if (!snap.exists || !expired(JSON.parse(snap.get('json')) as RoomData)) return false;
    try {
      await ref.update(doc, { lastUpdateTime: snap.updateTime });
      return true;
    } catch (e) {
      if (codeOf(e) === FAILED_PRECONDITION || codeOf(e) === NOT_FOUND) return false;
      throw e;
    }
  }

  async read(code: string) {
    const snap = await this.ref(code).get();
    if (!snap.exists) return null;
    const data = JSON.parse(snap.get('json')) as RoomData;
    return expired(data) ? null : data;
  }

  async claim(code: string, onLost: () => void): Promise<Lease | null> {
    const ref = this.ref(code);
    const owner = randomUUID();
    for (let attempt = 0; attempt < 5; attempt++) {
      const snap = await ref.get();
      if (!snap.exists) return null;
      const data = JSON.parse(snap.get('json')) as RoomData;
      if (expired(data)) return null;
      let version: Timestamp;
      try {
        version = (await ref.update({ owner }, { lastUpdateTime: snap.updateTime })).writeTime;
      } catch (e) {
        // 읽고 쓰는 사이에 다른 서버가 저장했어요. 다시 읽어요.
        if (codeOf(e) === FAILED_PRECONDITION || codeOf(e) === NOT_FOUND) continue;
        throw e;
      }
      // 다른 서버가 넘겨받으면 바로 알아채요 (안 그러면 이 서버의 폰들은 멈춘 화면을 봐요)
      const stop = ref.onSnapshot(
        (s) => {
          if (s.get('owner') !== owner) onLost();
        },
        (e) => {
          console.error('room watch error', e);
          onLost();
        },
      );
      const guard = async <T>(write: Promise<T>) => {
        try {
          return await write;
        } catch (e) {
          if (codeOf(e) === FAILED_PRECONDITION || codeOf(e) === NOT_FOUND) throw new LostRoom(code);
          throw e;
        }
      };
      return {
        data,
        save: async (next) => {
          version = (await guard(ref.update(fields(next), { lastUpdateTime: version }))).writeTime;
        },
        remove: async () => {
          stop();
          await guard(ref.delete({ lastUpdateTime: version }));
        },
        release: stop,
      };
    }
    throw new Error(`could not claim room ${code}`);
  }
}
