/**
 * Tells whether an element is still what a snapshot called it. Pages use elements again, for example
 * for another row of a list, and numbers in a name may be a count or say what it is about.
 */

/** Numbers that only count: those alone in brackets, and durations such as `59s`. */
const COUNTS =
  /[([（]\s*\d[\d.,:\s]*[kKmMsS+%]?\s*[)\]）]|\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|秒钟?|分钟?)(?![\p{L}\p{N}])/giu;

/** A time of day, or what is left of a countdown: `10:30` can be both. */
const CLOCK = /\d{1,2}:\d{2}/g;

/** How far a countdown may be off. Timers of pages are late, and they show whole seconds. */
const DRIFT_S = 2;

/** The first part of a clock in units of the second one, which are 60 to one of the first. */
function unitsOf(clock: string): number {
  const [large, small] = clock.split(':').map(Number);
  return large * 60 + small;
}

/**
 * Whether a clock has gone from one time to another by itself. "Resend 0:59" is the same button some
 * seconds later, but "Book 10:30" is not the same as "Book 17:45".
 * @param before Time in the snapshot.
 * @param now Time that is shown now.
 * @param elapsedS Seconds between the two.
 * @returns True when the time is the same, or when it has moved as far as real time has: by seconds
 *   in either direction, as countdowns and stopwatches do, or forward by minutes.
 */
function hasRun(before: string, now: string, elapsedS: number): boolean {
  if (before === now) return true;
  const moved = unitsOf(now) - unitsOf(before);
  if (Math.abs(Math.abs(moved) - elapsedS) <= DRIFT_S) return true;
  return moved > 0 && Math.abs(moved * 60 - elapsedS) < 60;
}

/**
 * Whether two names stand for the same thing. "Delete (3)" is the same button as "Delete (2)", but
 * "Delete order 3" is not the same as "Delete order 2".
 * @param before Name in the snapshot.
 * @param now Name now.
 * @param elapsedMs Milliseconds since the snapshot. Decides whether a time in the name has only gone
 *   on, see `hasRun`.
 * @returns True when nothing differs but numbers that count and clocks that run.
 */
export function isSameName(before: string, now: string, elapsedMs: number): boolean {
  if (before === now) return true;
  const [old, present] = [before, now].map((name) => name.replace(COUNTS, ''));
  if (old.replace(CLOCK, '') !== present.replace(CLOCK, '')) return false;
  const times = present.match(CLOCK) ?? [];
  const oldTimes = old.match(CLOCK) ?? [];
  return (
    times.length === oldTimes.length &&
    times.every((time, i) => hasRun(oldTimes[i], time, elapsedMs / 1000))
  );
}
