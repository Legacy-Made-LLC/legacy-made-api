/**
 * Wait without blocking the event loop.
 *
 * @param milliseconds how long to wait
 * @returns a promise that resolves after the wait
 */
export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
