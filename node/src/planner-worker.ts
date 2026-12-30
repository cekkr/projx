// Worker thread entry for planning.ts.

import { parentPort, workerData } from 'node:worker_threads';
import { Planners, type PlannerCommand } from './planning.ts';

const planners = new Planners(workerData);
parentPort!.on('message', ([session, through, command]: [string, number, PlannerCommand]) => {
  const update = planners.handle(session, through, command);
  if (update) parentPort!.postMessage(update);
});
