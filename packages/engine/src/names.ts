/**
 * Tells whether an element is still what a snapshot called it. Pages use elements again, for example
 * for another row of a list, and numbers in a name may be a count or say what it is about.
 */

/**
 * Numbers that only count: durations such as `59s`, and what is alone in round brackets, such as `(12)`,
 * `(1,234)` and `(1.2k)`. Times are none, and neither are amounts: whoever wants to pay `(99.00)` does
 * not want to pay `(129.00)`. In square brackets there are mostly numbers of things, such as `[42]`.
 */
const COUNTS =
  /[(（]\s*\d[\d,\s]*(?:(?:\.\d{3})+|\.\d+(?=\s*[kKmMsS%]))?\s*[kKmMsS+%]?\s*[)）]|\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|秒钟?|分钟?)(?![\p{L}\p{N}])/giu;

/** A time of day, or what is left of a countdown: `10:30` can be both, `01:10:30` as well. */
const CLOCK = /\d{1,2}(?::\d{2}){1,2}/g;

/** How far a countdown may be off. Timers of pages are late, and they show whole seconds. */
const DRIFT_S = 2;

/** A clock in units of its last part, which are 60 to one of the part before. */
const unitsOf = (clock: string): number =>
  clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);

/**
 * Whether a clock may have gone from one time to another by itself. "Resend 0:59" is the same button
 * some seconds later, but "Book 10:30" is not the same as "Book 17:45". A time that has moved by as
 * many minutes as have passed is no clock here: the next time of a list can be as far away.
 * @param before Time in the snapshot.
 * @param now Time that is shown now.
 * @param elapsedMs Milliseconds between the two.
 * @returns True when the time has moved as many seconds as have passed, in either direction, as
 *   countdowns and stopwatches do. That may still be chance.
 */
function mayHaveRun(before: string, now: string, elapsedMs: number): boolean {
  const moved = Math.abs(unitsOf(now) - unitsOf(before));
  return Math.abs(moved - elapsedMs / 1000) <= DRIFT_S;
}

/** The times in a name, in their order. Numbers that only count are none. */
const timesIn = (name: string): string[] => name.replace(COUNTS, '').match(CLOCK) ?? [];

/**
 * How a name compares with an earlier one. `clock`: only times differ, and they may have run by
 * themselves. Whether they do can only be seen by watching them.
 */
export type Likeness = 'same' | 'clock' | 'other';

/**
 * Compare two names of an element. "Delete (3)" is the same button as "Delete (2)", but "Delete order
 * 3" is not the same as "Delete order 2".
 * @param before Name in the snapshot.
 * @param now Name now.
 * @param elapsedMs Milliseconds between the two. Decides whether a time in the name may have only gone
 *   on, see `mayHaveRun`.
 * @returns `same` when nothing differs but numbers that count.
 */
export function compareNames(before: string, now: string, elapsedMs: number): Likeness {
  const [old, present] = [before, now].map((name) => name.replace(COUNTS, ''));
  if (old === present) return 'same';
  if (old.replace(CLOCK, '') !== present.replace(CLOCK, '')) return 'other';
  const times = timesIn(now);
  const oldTimes = timesIn(before);
  const mayRun =
    times.length === oldTimes.length &&
    times.every((time, i) => time === oldTimes[i] || mayHaveRun(oldTimes[i], time, elapsedMs));
  return mayRun ? 'clock' : 'other';
}

/**
 * How long a time is watched for whether it runs. Clocks go on every second, and pages in the
 * background may do so up to a second late.
 */
export const TICK_MS = 2500;

/** A time in a name that is being watched. */
export interface WatchedTime {
  time: string;
  /** When it was seen first. */
  since: number;
  /** Whether it was seen to go on. */
  runs: boolean;
}

/**
 * Watch the times in a name. Each one is watched for itself: a countdown says nothing about the time
 * of an appointment beside it.
 * @param last What this returned for the name before; undefined at first.
 * @param name Name now, with as many times as before.
 * @param now Present time in milliseconds, by the same clock as in `last`.
 * @returns The times as they are now.
 */
export function watchTimes(
  last: WatchedTime[] | undefined,
  name: string,
  now: number,
): WatchedTime[] {
  return timesIn(name).map((time, i) => {
    const seen = last?.[i];
    if (!seen) return { time, since: now, runs: false };
    if (seen.runs || seen.time === time) return seen;
    const passed = now - seen.since;
    return { time, since: now, runs: passed < TICK_MS && mayHaveRun(seen.time, time, passed) };
  });
}

/**
 * Decide whether an earlier name has become the present one because its times run.
 * @param before The earlier name.
 * @param watched Its times now, from `watchTimes`.
 * @param now Present time in milliseconds, by the same clock.
 * @returns True when every time that differs was seen to go on, false when one of them has stood still
 *   for `TICK_MS`, and undefined while that is not known.
 */
export function haveRun(before: string, watched: WatchedTime[], now: number): boolean | undefined {
  const times = timesIn(before);
  const open = watched.filter(({ time, runs }, i) => !runs && time !== times[i]);
  if (!open.length) return true;
  return open.some(({ since }) => now - since >= TICK_MS) ? false : undefined;
}
