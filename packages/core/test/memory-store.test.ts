import { MemoryStore } from '../src/index.ts';
import { storeContract } from './store-contract.ts';

storeContract('MemoryStore', async () => {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const store = new MemoryStore(() => t);
  return {
    store,
    advance: async (ms) => {
      t += ms;
    },
    cleanup: () => store.close(),
  };
});
