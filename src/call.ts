import type { ActionResult, Snapshot, Status } from "./status.ts";
import type { PressTiming } from "./timing.ts";

type Listener = (snapshot: Snapshot) => void;

type PressOptions = { busy: Status; errorReason: string; successMs: number; failureMs?: number };

/** One command per press and executable; never polls or retries the action. */
export class PressController {
  private listeners = new Set<Listener>();
  private current: Snapshot = { status: "ready" };
  private busy = false;
  private generation = 0;
  private reset?: ReturnType<typeof setTimeout>;
  private readonly options: PressOptions;

  /** Without failureMs, a failure stays visible until the next press. */
  constructor(options: PressOptions) { this.options = options; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.reset);
        this.generation++;
        this.current = { status: this.busy ? this.options.busy : "ready" };
      }
    };
  }

  async execute(command: () => Promise<ActionResult>, isCurrent = () => true, timing?: PressTiming): Promise<ActionResult | undefined> {
    if (this.busy) { timing?.ignore("busy"); return; }
    if (!this.listeners.size || !isCurrent()) { timing?.ignore("unavailable"); return; }
    this.busy = true;
    timing?.mark("accepted");
    const generation = this.generation;
    clearTimeout(this.reset);
    this.publish({ status: this.options.busy });
    let result: ActionResult;
    timing?.mark("command_started");
    try { result = await command(); }
    catch { result = { success: false, snapshot: { status: "unknown", reason: this.options.errorReason } }; }
    timing?.mark("command_completed");
    this.busy = false;
    timing?.ready(result);
    if (generation === this.generation && this.listeners.size) {
      this.publish(result.snapshot);
      const { successMs, failureMs } = this.options;
      const idle: Snapshot = result.success ? { status: "ready" } : { status: "ready", last: result.snapshot };
      const displayMs = result.success ? successMs : failureMs;
      if (displayMs !== undefined) this.reset = setTimeout(() => this.publish(idle), displayMs);
    } else {
      this.publish({ status: "ready" });
    }
    return result;
  }

  private publish(snapshot: Snapshot): void {
    this.current = snapshot;
    for (const listener of this.listeners) listener(snapshot);
  }
}

export class CallEndController extends PressController {
  constructor() { super({ busy: "ending", errorReason: "call_end_failed", successMs: 2000 }); }
}

export class ReactionController extends PressController {
  constructor() { super({ busy: "sending", errorReason: "reaction_failed", successMs: 2000, failureMs: 4000 }); }
}
