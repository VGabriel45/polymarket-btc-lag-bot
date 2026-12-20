/** A promise that rejects after `ms` when `p` has not settled by then. Nothing in a loop that must keep running (settling,
 * the live desk's checks) may wait on the network without one: a request hung by a network blip would stop it for good. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
