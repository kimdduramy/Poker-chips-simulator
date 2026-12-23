import { FirestoreStore } from './firestoreStore';
import { createServer } from './http';
import { MemoryStore } from './store';

const { env } = process;

// STORE=memory는 로컬 개발용이에요. 배포할 때는 Firestore에 저장해요.
const { server, shutdown } = createServer({
  store: env.STORE === 'memory' ? new MemoryStore() : new FirestoreStore(),
  allowedOrigins: (env.ALLOWED_ORIGINS ?? '').split(/[\s,]+/).filter(Boolean),
  dealLockOff: env.DEAL_LOCK_OFF === '1',
  createLimitOff: env.CREATE_LIMIT_OFF === '1',
});

const port = Number(env.PORT ?? 8787);
server.listen(port, () => console.log(`listening on :${port}`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void shutdown().finally(() => process.exit(0)));
}
