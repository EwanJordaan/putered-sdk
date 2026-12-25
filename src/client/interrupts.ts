import { PuteredError } from "../errors.js";

export const CANCEL_REQUEST_TIMEOUT_MS = 5_000;

interface TrackedRun { controller: AbortController; done: Promise<void> }

const interruptRuns = new Set<TrackedRun>();
let hooksInstalled = false;
let handlingSignal = false;

export function cancelSignalFromReason(reason: unknown): "SIGINT" | "SIGTERM" {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "");
  return msg.includes("(SIGINT)") ? "SIGINT" : "SIGTERM";
}

function boundedAll(promises: readonly Promise<void>[], ms: number): Promise<void> {
  if (!promises.length) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.allSettled(promises).then(() => undefined),
    new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref?.(); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function setHooks(attach: boolean): void {
  if (attach === hooksInstalled || typeof process === "undefined" || typeof process.on !== "function") return;
  hooksInstalled = attach;
  const op = attach ? "on" : "off";
  process[op]("SIGINT", onSigint);
  process[op]("SIGTERM", onSigterm);
}

function forceExit(sig: "SIGINT" | "SIGTERM"): void {
  setHooks(false);
  try { process.kill(process.pid, sig); } catch { process.exit(sig === "SIGINT" ? 130 : 143); }
}

function handleSignal(sig: "SIGINT" | "SIGTERM"): void {
  const hasOthers = process.listenerCount(sig) > 1;
  if (handlingSignal) { if (!hasOthers) forceExit(sig); return; }
  handlingSignal = true;
  const active = [...interruptRuns];
  const reason = new PuteredError(`Command interrupted (${sig}).`, "CANCELLED");
  for (const run of active) if (!run.controller.signal.aborted) run.controller.abort(reason);
  void boundedAll(active.map((r) => r.done), CANCEL_REQUEST_TIMEOUT_MS + 500).finally(() => {
    handlingSignal = false;
    if (!hasOthers) forceExit(sig);
    else if (interruptRuns.size === 0) setHooks(false);
  });
}
const onSigint = () => handleSignal("SIGINT");
const onSigterm = () => handleSignal("SIGTERM");

export class ForegroundRunTracker {
  private readonly active = new Set<TrackedRun>();
  constructor(private readonly cancelOnInterrupt: boolean) {}

  async run<T>(userSignal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let resolveDone!: () => void;
    const entry: TrackedRun = { controller, done: new Promise<void>((r) => { resolveDone = r; }) };
    this.active.add(entry);
    if (this.cancelOnInterrupt) { interruptRuns.add(entry); setHooks(true); }
    try {
      const signal = userSignal ? AbortSignal.any([userSignal, controller.signal]) : controller.signal;
      return await work(signal);
    } finally {
      this.active.delete(entry);
      if (this.cancelOnInterrupt) {
        interruptRuns.delete(entry);
        if (interruptRuns.size === 0 && !handlingSignal) setHooks(false);
      }
      resolveDone();
    }
  }

  async cancelAll(reason = "Active runs cancelled."): Promise<void> {
    const active = [...this.active];
    const err = new PuteredError(reason, "CANCELLED");
    for (const run of active) if (!run.controller.signal.aborted) run.controller.abort(err);
    await boundedAll(active.map((r) => r.done), CANCEL_REQUEST_TIMEOUT_MS + 500);
  }
}
