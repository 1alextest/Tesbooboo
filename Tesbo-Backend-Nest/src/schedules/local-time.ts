/**
 * The next instant a local wall-clock rule fires.
 *
 * "Daily at 09:00 in America/New_York" is not a fixed interval: the UTC instant follows DST. The
 * rule is evaluated against the zone's own calendar, and the resulting instant is verified by
 * formatting it back in that zone:
 *
 *  - a local time that does not exist that day (spring forward) is skipped to the next allowed day;
 *  - an ambiguous local time (fall back) resolves to the first matching instant — it fires once.
 *
 * Pure and timezone-driven through Intl only; no fixed-offset assumptions.
 */
export type LocalRule = {
  timezone: string;
  /** HH:MM, already validated by the caller. */
  localTime: string;
  /** 0=Sunday .. 6=Saturday. null means every day (daily). */
  daysOfWeek: number[] | null;
};

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function createZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function partsInZone(instant: Date, formatter: Intl.DateTimeFormat): Parts {
  const parts = formatter.formatToParts(instant);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second")
  };
}

/** Milliseconds the zone is ahead of UTC at that instant (positive east of Greenwich). */
function offsetMs(instant: Date, formatter: Intl.DateTimeFormat): number {
  const parts = partsInZone(instant, formatter);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

export function nextLocalRunAt(rule: LocalRule, from: Date = new Date()): Date {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(rule.localTime);
  if (!match) throw new Error("localTime must be HH:MM");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const days = rule.daysOfWeek ? new Set(rule.daysOfWeek) : null;
  const formatter = createZoneFormatter(rule.timezone);
  const start = partsInZone(from, formatter);

  // The next allowed weekday may itself be skipped. Search two full weekly
  // cycles, inclusive, so a skipped weekly occurrence does not end the rule.
  const searchDays = 14;
  for (let offset = 0; offset <= searchDays; offset++) {
    const localDay = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const year = localDay.getUTCFullYear();
    const month = localDay.getUTCMonth() + 1;
    const day = localDay.getUTCDate();
    if (days && !days.has(localDay.getUTCDay())) continue;

    const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    // Probe both sides of nearby offset changes, including non-hour shifts.
    // The probe window surrounds any modern IANA-zone UTC offset; the
    // six-hour sampling assumes adjacent offset regimes persist at least that long.
    // Validate every candidate against the requested local calendar and time.
    const offsets = new Set<number>();
    const hourMs = 60 * 60 * 1000;
    for (let probe = -36; probe <= 36; probe += 6) {
      offsets.add(offsetMs(new Date(guess + probe * hourMs), formatter));
    }
    const matches: number[] = [];
    for (const zoneOffset of offsets) {
      const candidate = guess - zoneOffset;
      const actual = partsInZone(new Date(candidate), formatter);
      if (actual.year === year && actual.month === month && actual.day === day &&
          actual.hour === hour && actual.minute === minute && actual.second === 0) {
        matches.push(candidate);
      }
    }
    if (!matches.length) continue; // nonexistent local time: skip the day
    // Choose the first occurrence of the day BEFORE comparing with from.
    // If it already passed, a later matching instant is not another run.
    const earliest = Math.min(...matches);
    if (earliest > from.getTime()) return new Date(earliest);
  }
  throw new Error(`No valid local occurrence in the next ${searchDays} days`);
}
