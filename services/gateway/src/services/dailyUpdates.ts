import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { expireDuePermits } from "./immigration.js";
import { refreshMembers } from "./nib.js";
import { pushToNhip } from "./nhip.js";
import { refreshCards } from "./nid.js";
import { todayInTci } from "./uinAllocator.js";

const CHECK_INTERVAL_MS = 5 * 60_000;

export interface DailyStep {
  name: string;
  /** Returns the records it changed. Must be safe to repeat. */
  run: () => Promise<string[]>;
}

export interface DailyLog {
  info(details: object, message: string): void;
  error(details: object, message: string): void;
}

export const dailySteps = (pools: AgencyPools): DailyStep[] => [
  { name: "expire permits", run: async () => (await expireDuePermits(pools)).expired },
  { name: "refresh NID cards", run: async () => (await refreshCards(pools)).closed },
  { name: "refresh NIB members", run: async () => (await refreshMembers(pools)).updated },
  { name: "push NPR changes to NHIP", run: async () => (await pushToNhip(pools)).updated },
];

/**
 * Returns a function to call regularly: it runs, in order, each step that has not yet
 * succeeded today. A failed step is retried at the next call and doesn't stop the others.
 */
export function dailyRunner(steps: DailyStep[], log: DailyLog, today: () => string = todayInTci) {
  const lastDone = new Map<string, string>();
  return async (): Promise<void> => {
    const day = today();
    for (const { name, run } of steps) {
      if (lastDone.get(name) === day) continue;
      try {
        const changed = await run();
        lastDone.set(name, day);
        log.info({ day, changed }, `Daily update done: ${name}`);
      } catch (err) {
        log.error({ day, err }, `Daily update failed, will retry: ${name}`);
      }
    }
  };
}

/**
 * Runs the daily updates when the gateway starts, so a missed day is caught up, and
 * then within minutes of each midnight in the TCI.
 */
export function scheduleDailyUpdates(app: FastifyInstance, pools: AgencyPools): void {
  const runDue = dailyRunner(dailySteps(pools), app.log);
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const check = async () => {
    await runDue();
    if (!closed) timer = setTimeout(check, CHECK_INTERVAL_MS);
  };
  app.addHook("onListen", async () => {
    void check();
  });
  app.addHook("onClose", async () => {
    closed = true;
    clearTimeout(timer);
  });
}
