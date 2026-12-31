/**
 * Run `sweep` now and then on an interval. Returns a stop function. A failed sweep is
 * logged by class only and retried next tick; it never takes the process down.
 */
export function startSweep(name: string, sweep: () => Promise<unknown>, intervalMs: number): () => void {
  const run = () =>
    sweep().catch((err) => {
      console.error(`[signal-notifier] ${name} sweep failed:`, err instanceof Error ? err.name : 'error')
    })
  void run()
  const timer = setInterval(run, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
