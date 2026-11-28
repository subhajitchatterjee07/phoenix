import { hostname } from "node:os";
import pino from "pino";

/**
 * L5 (LLD §12): one JSON object per line on stdout, every line with `workerId`. Child loggers
 * add `taskId` and `fencingToken` (and `stepId` where there is one), so a takeover reads as the
 * same taskId with a higher fencingToken. Written synchronously: a process that may be
 * `kill -9`'d at any moment must not lose its last lines in a buffer.
 */
export function createLog(destination: pino.DestinationStream = pino.destination({ sync: true })) {
  return pino({ base: { workerId: hostname() }, timestamp: pino.stdTimeFunctions.isoTime }, destination);
}

export const log = createLog();
