// Each Browser.getWindowForTarget opens its own browser WebSocket. A window
// scan touches every Dia page (~250 on a busy day): one at a time takes
// seconds, all at once is a socket burst.
export const LOOKUP_CONCURRENCY = 8;

// Results keep input order. After the first rejection (including an abort
// thrown by fn) no further item starts; the rejection propagates.
export async function mapLimit(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0, failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await fn(items[index], index); }
      catch (error) { failed = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}
