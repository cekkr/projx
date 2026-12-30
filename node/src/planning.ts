// Runs the sessions' alignment planners (docs/PROTOCOL.md §9), here or on a worker thread. A solve takes
// 0.4 s for 130 speakers and seconds for 400; on the event loop it would hold back every program frame and
// clock reply for as long, so a helper that carries the program plans on a worker (`HelperConfig.plannerWorker`).

import { Worker } from 'node:worker_threads';
import { AcousticPlanner, type AcousticAck, type AcousticReport, type AcousticStatus, type PlannerOptions, type SpeakerPlan } from './spatial/index.ts';

/** `at` is the helper clock when the command was given. */
export type PlannerCommand =
  | { kind: 'open' | 'close' }
  | { kind: 'add'; peerId: string; role: 'host' | 'speaker' }
  | { kind: 'remove'; peerId: string; at: number }
  | { kind: 'report'; peerId: string; report: AcousticReport; at: number }
  | { kind: 'ack'; peerId: string; ack: AcousticAck }
  | { kind: 'solve'; at: number };

/** A session's planner after the `through`-th command. */
export interface PlannerUpdate {
  session: string;
  through: number;
  plans: Array<[string, SpeakerPlan]>;
  /** Null when the command cannot have changed it. */
  status: AcousticStatus | null;
  /** When to solve next, on the helper clock. */
  due: number | null;
}

/** Every session's planner. */
export class Planners {
  readonly #options: Partial<PlannerOptions> | undefined;
  readonly #sessions = new Map<string, AcousticPlanner>();

  constructor(options: Partial<PlannerOptions> | undefined) {
    this.#options = options;
  }

  handle(session: string, through: number, command: PlannerCommand): PlannerUpdate | undefined {
    if (command.kind === 'open') {
      this.#sessions.set(session, new AcousticPlanner(this.#options));
      return undefined;
    }
    const planner = this.#sessions.get(session);
    if (!planner || command.kind === 'close') {
      this.#sessions.delete(session);
      return undefined;
    }
    let plans: PlannerUpdate['plans'] = [];
    switch (command.kind) {
      case 'add': planner.addMember(command.peerId, command.role); break;
      case 'remove': planner.removeMember(command.peerId, command.at); break;
      case 'report': planner.report(command.peerId, command.report, command.at); break;
      case 'ack': planner.ack(command.peerId, command.ack); break;
      case 'solve': plans = [...planner.solve(command.at)]; break;
    }
    return { session, through, plans, status: command.kind === 'report' ? null : planner.status(), due: planner.dueAt() ?? null };
  }
}

export interface PlannerRunner {
  /** Commands of all sessions run in order. */
  run(session: string, through: number, command: PlannerCommand): void;
  close(): Promise<void>;
}

/** Plans in the caller's turn. */
export function inlinePlanners(options: Partial<PlannerOptions> | undefined, onUpdate: (update: PlannerUpdate) => void): PlannerRunner {
  const planners = new Planners(options);
  return {
    run(session, through, command) {
      const update = planners.handle(session, through, command);
      if (update) onUpdate(update);
    },
    close: async () => {},
  };
}

/** Plans on a thread. `onFailure` means every planner's state is gone and the runner takes no more commands. */
export function workerPlanners(
  script: URL | string, options: Partial<PlannerOptions> | undefined, onUpdate: (update: PlannerUpdate) => void, onFailure: (error: Error) => void,
): PlannerRunner {
  const worker = new Worker(script, { workerData: options });
  let closed = false;
  worker.on('message', (update: PlannerUpdate) => {
    if (!closed) onUpdate(update);
  });
  worker.on('error', (error: Error) => {
    if (closed) return;
    closed = true;
    onFailure(error);
  });
  // The helper's sockets decide how long the process lives.
  worker.unref();
  return {
    run(session, through, command) {
      if (!closed) worker.postMessage([session, through, command]);
    },
    async close() {
      closed = true;
      await worker.terminate();
    },
  };
}
