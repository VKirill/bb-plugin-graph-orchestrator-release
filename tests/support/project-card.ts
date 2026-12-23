/** The real card on a store in memory, for tests of the room around it. */
import { createProjectCardService, type ProjectCardService, type StoredCardItem } from "@/src/modules/pm-room/server";
import type { OwnerWords } from "@/src/modules/core-bridge/server";

export function cardInMemory({ said = null, nowFn = () => 1_700_000_000_000 }: { said?: OwnerWords[] | null; nowFn?: () => number } = {}): ProjectCardService {
  const cards = new Map<string, Map<string, StoredCardItem>>();
  return createProjectCardService({
    repo: {
      list: (key) => [...cards.get(key)?.values() ?? []],
      save: (key, item) => { cards.set(key, (cards.get(key) ?? new Map()).set(item.id, item)); },
      drop: (key, id) => { cards.get(key)?.delete(id); },
    },
    readOwnerWords: async () => said,
    nowFn,
  });
}
