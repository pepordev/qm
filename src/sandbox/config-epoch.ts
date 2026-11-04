import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";

export interface StoredConfigEpoch {
  generation: number;
}

export function createConfigEpochResolver(
  store: DurableMap<StoredConfigEpoch>,
  generationKey: string,
  lock: AdvisoryLock,
  lockKey = "superserve-config-epoch",
): () => Promise<number> {
  let pending: Promise<number> | undefined;
  const claim = (): Promise<number> =>
    lock.withLock(lockKey, async () => {
      const stored = await store.get(generationKey);
      if (stored) return stored.generation;
      const generation = (await store.entries()).reduce((high, [, seen]) => Math.max(high, seen.generation), 0) + 1;
      await store.put(generationKey, { generation });
      return (await store.get(generationKey))?.generation ?? generation;
    });
  return () => {
    pending ??= claim().catch((err: unknown) => {
      pending = undefined;
      throw err;
    });
    return pending;
  };
}
