import {
  SchedulesService,
  computeNextRunAt,
  parseScheduleRunAt,
  SCHEDULE_INTERVAL_MAX_MINUTES,
  SCHEDULE_NAME_MAX,
  validateDaysOfWeek,
  validateLocalTime,
  validateScheduleInterval,
  validateScheduleName,
  validateScheduleTimezone,
  validateScheduleType
} from "./schedules.service";
import { nextLocalRunAt } from "./local-time";

const NOW = new Date("2026-11-18T12:00:00.000Z");

/** Nest's HttpException.message is the status text; the useful text is in its response body. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    const response = (error as { getResponse?: () => unknown }).getResponse?.();
    return JSON.stringify(response ?? String(error));
  }
  throw new Error("Expected the call to throw");
}

describe("schedule input validation", () => {
  it("requires a bounded, non-blank name", () => {
    expect(validateScheduleName("  Nightly  ")).toBe("Nightly");
    expect(reasonOf(() => validateScheduleName("   "))).toContain("required");
    expect(reasonOf(() => validateScheduleName(undefined))).toContain("required");
    expect(reasonOf(() => validateScheduleName("x".repeat(SCHEDULE_NAME_MAX + 1)))).toContain("at most");
  });

  it("accepts only the four schedule types", () => {
    expect(validateScheduleType("one_time")).toBe("one_time");
    expect(validateScheduleType("recurring")).toBe("recurring");
    expect(validateScheduleType("daily")).toBe("daily");
    expect(validateScheduleType("weekly")).toBe("weekly");
    expect(reasonOf(() => validateScheduleType("cron"))).toContain("one_time, recurring, daily or weekly");
  });

  it("requires a 24-hour local time for daily/weekly rules", () => {
    expect(validateLocalTime("09:00")).toBe("09:00");
    expect(validateLocalTime("00:00")).toBe("00:00");
    expect(validateLocalTime("23:59")).toBe("23:59");
    for (const value of ["24:00", "9:00", "09:60", "", undefined, "09:00:00"]) {
      expect(reasonOf(() => validateLocalTime(value))).toContain("HH:MM");
    }
  });

  it("normalizes weekly days to unique sorted 0..6 values", () => {
    expect(validateDaysOfWeek([5, 1, 5, 0])).toEqual([0, 1, 5]);
    for (const value of [[], [-1], [7], ["x"], 3, undefined]) {
      expect(reasonOf(() => validateDaysOfWeek(value)).toLowerCase()).toContain("week");
    }
  });

  it("validates the timezone as an IANA zone, defaulting to UTC", () => {
    expect(validateScheduleTimezone(undefined)).toBe("UTC");
    expect(validateScheduleTimezone("Europe/London")).toBe("Europe/London");
    expect(reasonOf(() => validateScheduleTimezone("Mars/Olympus"))).toContain("IANA");
    expect(reasonOf(() => validateScheduleTimezone("x".repeat(65)))).toContain("64");
  });

  it("refuses a run time that is past or malformed", () => {
    expect(parseScheduleRunAt("2026-11-19T12:00:00.000Z", NOW).toISOString()).toBe("2026-11-19T12:00:00.000Z");
    expect(reasonOf(() => parseScheduleRunAt("2026-11-17T12:00:00.000Z", NOW))).toContain("future");
    expect(reasonOf(() => parseScheduleRunAt("not a date", NOW))).toContain("valid date");
    expect(reasonOf(() => parseScheduleRunAt("", NOW))).toContain("required");
  });

  it("bounds the recurring interval to whole minutes", () => {
    expect(validateScheduleInterval(1)).toBe(1);
    expect(validateScheduleInterval(SCHEDULE_INTERVAL_MAX_MINUTES)).toBe(SCHEDULE_INTERVAL_MAX_MINUTES);
    // Numeric strings are coerced like the other bounded numeric inputs in this codebase ("60" is a
    // minute count); anything that is not a whole positive number is refused.
    expect(validateScheduleInterval("60")).toBe(60);
    for (const value of [0, -5, 1.5, SCHEDULE_INTERVAL_MAX_MINUTES + 1, "", undefined]) {
      expect(reasonOf(() => validateScheduleInterval(value))).toContain("integer between");
    }
  });
});

describe("computeNextRunAt", () => {
  it("fires a one-time schedule at its run time", () => {
    const runAt = new Date("2026-11-19T00:00:00.000Z");
    expect(computeNextRunAt({ scheduleType: "one_time", runAt, intervalMinutes: null }, NOW)).toEqual(runAt);
    expect(reasonOf(() => computeNextRunAt({ scheduleType: "one_time", runAt: null, intervalMinutes: null }, NOW))).toContain(
      "required"
    );
  });

  it("starts a recurring schedule one interval out unless a start is given", () => {
    expect(computeNextRunAt({ scheduleType: "recurring", runAt: null, intervalMinutes: 60 }, NOW).toISOString()).toBe(
      "2026-11-18T13:00:00.000Z"
    );
    const start = new Date("2026-11-20T00:00:00.000Z");
    expect(computeNextRunAt({ scheduleType: "recurring", runAt: start, intervalMinutes: 60 }, NOW)).toEqual(start);
    expect(reasonOf(() => computeNextRunAt({ scheduleType: "recurring", runAt: null, intervalMinutes: null }, NOW))).toContain(
      "Interval"
    );
  });
});

describe("recurring schedule edit cadence", () => {
  const inheritedStart = "2026-11-16T12:00:00.000Z";
  const existingNext = "2026-11-18T15:00:00.000Z";
  const futureStart = "2026-11-20T00:00:00.000Z";

  // A retained first-start value is historical after it elapses; a
  // recomputed minute interval must not resurrect that occurrence.
  it.each([
    ["elapsed", inheritedStart, 30, "2026-11-18T12:30:00.000Z"],
    ["equal", NOW.toISOString(), 60, "2026-11-18T13:00:00.000Z"],
    ["one millisecond elapsed", "2026-11-18T11:59:59.999Z", 1, "2026-11-18T12:01:00.000Z"],
    ["one millisecond future", "2026-11-18T12:00:00.001Z", 1, "2026-11-18T12:00:00.001Z"],
    ["future", futureStart, 60, futureStart],
  ] as const)("%s first-start", (_name, start, interval, expected) => {
    expect(computeNextRunAt({ scheduleType: "recurring", runAt: new Date(start), intervalMinutes: interval }, NOW)
      .toISOString()).toBe(expected);
  });

  const cases: Array<{
    label: string;
    row: Record<string, unknown>;
    body: Record<string, unknown>;
    expected: string;
    expectedStart?: string | null;
  }> = [
    { label: "interval edit", row: {}, body: { intervalMinutes: 30 }, expected: "2026-11-18T12:30:00.000Z" },
    { label: "resume", row: { enabled: false }, body: { enabled: true }, expected: "2026-11-18T13:00:00.000Z" },
    { label: "one-time conversion", row: { enabled: false, schedule_type: "one_time", interval_minutes: null, next_run_at: null },
      body: { enabled: true, scheduleType: "recurring", intervalMinutes: 30 }, expected: "2026-11-18T12:30:00.000Z" },
    { label: "rename", row: {}, body: { name: "renamed" }, expected: existingNext },
    { label: "timezone edit", row: {}, body: { timezone: "America/Jamaica" }, expected: existingNext },
    { label: "disable", row: {}, body: { enabled: false }, expected: existingNext },
    { label: "already enabled", row: {}, body: { enabled: true }, expected: existingNext },
    { label: "future first-start", row: { run_at: futureStart }, body: { intervalMinutes: 30 },
      expected: futureStart, expectedStart: futureStart },
    { label: "explicit future first-start", row: {}, body: { runAt: futureStart },
      expected: futureStart, expectedStart: futureStart },
    { label: "clear start", row: {}, body: { runAt: null, intervalMinutes: 30 },
      expected: "2026-11-18T12:30:00.000Z", expectedStart: null },
  ];

  it.each(cases)("$label binds the expected cadence at the existing fenced UPDATE", async ({ row: overrides, body, expected, expectedStart }) => {
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      const row = { id: "schedule", cycle_id: "cycle", name: "schedule", timezone: "UTC",
        enabled: true, is_running: false, schedule_type: "recurring", run_at: inheritedStart,
        interval_minutes: 60, local_time: null, days_of_week: null, next_run_at: existingNext,
        schedule_edit_revision: "41", ...overrides };
      const writes: unknown[][] = [];
      const context = {
        requireSchedule: async () => row,
        view: (value: unknown) => value,
        db: { query: async (sql: string, values: unknown[]) => {
          if (sql.includes("UPDATE cycle_run_schedules")) {
            expect(sql).toContain("is_running = false AND xmin::text = $11");
            writes.push(values);
            return { rows: [row] };
          }
          if (sql.includes("SELECT name")) return { rows: [{ name: "cycle" }] };
          throw new Error(sql);
        } }
      };
      await Reflect.get(SchedulesService.prototype, "updateForUser").call(context, "user", row.id, body);
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).toBe(row.id);
      expect(writes[0][3]).toBe("recurring");
      expect(writes[0][4]).toEqual(expectedStart === null ? null : new Date(expectedStart ?? inheritedStart));
      expect(writes[0][9]).toEqual(new Date(expected));
      expect(writes[0][10]).toBe("41");
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("nextLocalRunAt", () => {
  const from = new Date("2026-11-18T12:00:00.000Z"); // 07:00 in America/New_York (EST)

  it("fires later today when the wall-clock time has not passed", () => {
    expect(
      nextLocalRunAt({ timezone: "America/New_York", localTime: "09:00", daysOfWeek: null }, from).toISOString()
    ).toBe("2026-11-18T14:00:00.000Z"); // 09:00 EST
  });

  it("moves to tomorrow when the local time is exactly now", () => {
    expect(
      nextLocalRunAt({ timezone: "America/New_York", localTime: "07:00", daysOfWeek: null }, from).toISOString()
    ).toBe("2026-11-19T12:00:00.000Z");
  });

  it("honours the zone's DST rules instead of a fixed offset", () => {
    // 2026-07-01 is EDT (UTC-4) for the same 09:00 local time that is UTC-5 in November.
    expect(
      nextLocalRunAt(
        { timezone: "America/New_York", localTime: "09:00", daysOfWeek: null },
        new Date("2026-07-01T00:00:00.000Z")
      ).toISOString()
    ).toBe("2026-07-01T13:00:00.000Z");
  });

  it("skips a local time that does not exist on the spring-forward day", () => {
    // 2026-03-08 02:00 America/New_York jumps to 03:00, so 02:30 never happens that day.
    expect(
      nextLocalRunAt(
        { timezone: "America/New_York", localTime: "02:30", daysOfWeek: null },
        new Date("2026-03-08T05:00:00.000Z")
      ).toISOString()
    ).toBe("2026-03-09T06:30:00.000Z"); // 02:30 EDT
  });

  it("picks the first instant when a local time repeats at fall-back", () => {
    // 2026-11-01 01:30 happens twice in New York: 05:30Z (EDT) then 06:30Z (EST).
    expect(
      nextLocalRunAt(
        { timezone: "America/New_York", localTime: "01:30", daysOfWeek: null },
        new Date("2026-11-01T04:00:00.000Z")
      ).toISOString()
    ).toBe("2026-11-01T05:30:00.000Z");
  });

  it("finds the next allowed weekday", () => {
    // Wednesday 2026-11-18; the next Monday is 2026-11-23, 09:00 EST.
    expect(
      nextLocalRunAt({ timezone: "America/New_York", localTime: "09:00", daysOfWeek: [1] }, from).toISOString()
    ).toBe("2026-11-23T14:00:00.000Z");
  });

  it("supports zones east of UTC", () => {
    // 2026-11-19 09:00 Asia/Tokyo (UTC+9) is 00:00Z that day.
    expect(
      nextLocalRunAt(
        { timezone: "Asia/Tokyo", localTime: "09:00", daysOfWeek: null },
        new Date("2026-11-18T12:00:00.000Z")
      ).toISOString()
    ).toBe("2026-11-19T00:00:00.000Z");
  });
  // Independent QA #407 cycles 002 and 018: non-hour overlap, skipped
  // weekly recurrence and strict-future boundaries. UTC expectations are
  // explicit; the production algorithm is not used to derive the oracle.
  it.each< [string, string, string, number[] | null, string, string] >([
    ["New York first", "America/New_York", "01:30", null, "2026-11-01T00:00:00Z", "2026-11-01T05:30:00Z"],
    ["New York after first", "America/New_York", "01:30", null, "2026-11-01T05:45:00Z", "2026-11-02T06:30:00Z"],
    ["Berlin first", "Europe/Berlin", "02:30", null, "2026-10-24T22:00:00Z", "2026-10-25T00:30:00Z"],
    ["Berlin after first", "Europe/Berlin", "02:30", null, "2026-10-25T00:45:00Z", "2026-10-26T01:30:00Z"],
    ["London first", "Europe/London", "01:30", null, "2026-10-25T00:00:00Z", "2026-10-25T00:30:00Z"],
    ["Lord Howe first", "Australia/Lord_Howe", "01:45", null, "2026-04-04T12:00:00Z", "2026-04-04T14:45:00Z"],
    ["Sydney first", "Australia/Sydney", "02:30", null, "2026-04-04T12:00:00Z", "2026-04-04T15:30:00Z"],
    ["Berlin daily gap", "Europe/Berlin", "02:30", null, "2026-03-28T22:00:00Z", "2026-03-30T00:30:00Z"],
    ["New York daily gap", "America/New_York", "02:30", null, "2026-03-08T00:00:00Z", "2026-03-09T06:30:00Z"],
    ["Jamaica daily", "America/Jamaica", "09:00", null, "2026-12-07T12:00:00Z", "2026-12-07T14:00:00Z"],
    ["Kathmandu daily", "Asia/Kathmandu", "09:00", null, "2026-12-07T00:00:00Z", "2026-12-07T03:15:00Z"],
    ["Berlin weekly gap nearby", "Europe/Berlin", "02:30", [0], "2026-03-28T22:00:00Z", "2026-04-05T00:30:00Z"],
    ["Berlin weekly after previous", "Europe/Berlin", "02:30", [0], "2026-03-22T01:31:00Z", "2026-04-05T00:30:00Z"],
    ["Berlin weekly at previous", "Europe/Berlin", "02:30", [0], "2026-03-22T01:30:00Z", "2026-04-05T00:30:00Z"],
    ["Berlin weekly before previous", "Europe/Berlin", "02:30", [0], "2026-03-22T01:29:00Z", "2026-03-22T01:30:00Z"],
    ["New York weekly after previous", "America/New_York", "02:30", [0], "2026-03-01T07:31:00Z", "2026-03-15T06:30:00Z"],
    ["New York weekly gap nearby", "America/New_York", "02:30", [0], "2026-03-07T23:00:00Z", "2026-03-15T06:30:00Z"],
    ["Lord Howe weekly after previous", "Australia/Lord_Howe", "02:15", [0], "2026-09-26T15:46:00Z", "2026-10-10T15:15:00Z"],
    ["Lord Howe weekly gap nearby", "Australia/Lord_Howe", "02:15", [0], "2026-10-03T12:00:00Z", "2026-10-10T15:15:00Z"],
    ["Sydney weekly after previous", "Australia/Sydney", "02:30", [0], "2026-09-26T16:31:00Z", "2026-10-10T15:30:00Z"],
    ["Sydney weekly gap nearby", "Australia/Sydney", "02:30", [0], "2026-10-03T12:00:00Z", "2026-10-10T15:30:00Z"],
    ["New York daily gap from midnight", "America/New_York", "02:30", null, "2026-03-08T05:00:00Z", "2026-03-09T06:30:00Z"],
    ["Berlin Sunday and Wednesday", "Europe/Berlin", "02:30", [0,3], "2026-03-22T01:31:00Z", "2026-03-25T01:30:00Z"],
    ["Jamaica weekly equality", "America/Jamaica", "09:00", [0], "2026-12-06T14:00:00Z", "2026-12-13T14:00:00Z"],
    ["Kathmandu weekly equality", "Asia/Kathmandu", "09:00", [0], "2026-12-06T03:15:00Z", "2026-12-13T03:15:00Z"],
    ["Berlin weekly between repeated instants", "Europe/Berlin", "02:30", [0], "2026-10-25T00:45:00Z", "2026-11-01T01:30:00Z"],
    ["Berlin exact first instant", "Europe/Berlin", "02:30", null, "2026-10-25T00:30:00Z", "2026-10-26T01:30:00Z"],
    ["Berlin before first by 1ms", "Europe/Berlin", "02:30", null, "2026-10-25T00:29:59.999Z", "2026-10-25T00:30:00Z"],
    ["Lord Howe between repeated instants", "Australia/Lord_Howe", "01:45", null, "2026-04-04T15:00:00Z", "2026-04-05T15:15:00Z"],
    ["London exactly second instant", "Europe/London", "01:30", null, "2026-10-25T01:30:00Z", "2026-10-26T01:30:00Z"],
    // Independent QA cycle 039: additional distinct transition and calendar shapes.
    ["Chatham quarter-hour overlap", "Pacific/Chatham", "03:00", null, "2026-04-04T13:00:00Z", "2026-04-04T13:15:00Z"],
    ["Chatham skipped weekly occurrence", "Pacific/Chatham", "03:00", [0], "2026-09-19T14:30:00Z", "2026-10-03T13:15:00Z"],
    ["Casablanca seasonal overlap", "Africa/Casablanca", "02:30", null, "2026-02-15T01:45:00Z", "2026-02-16T02:30:00Z"],
    ["Casablanca skipped weekly occurrence", "Africa/Casablanca", "02:30", [0], "2026-03-15T02:31:00Z", "2026-03-29T01:30:00Z"],
    ["Santiago skipped midnight occurrence", "America/Santiago", "00:30", [0], "2026-08-30T04:31:00Z", "2026-09-13T03:30:00Z"],
    ["Troll two-hour overlap", "Antarctica/Troll", "01:45", null, "2026-10-24T23:50:00Z", "2026-10-26T01:45:00Z"],
    ["Troll skipped weekly occurrence", "Antarctica/Troll", "02:15", [0], "2026-03-22T02:16:00Z", "2026-04-05T00:15:00Z"],
    ["Pago Pago year boundary", "Pacific/Pago_Pago", "23:59", null, "2026-12-31T10:59:00Z", "2027-01-01T10:59:00Z"],
    ["Kiritimati local Friday before midnight", "Pacific/Kiritimati", "00:00", [5], "2026-12-31T09:59:59.999Z", "2026-12-31T10:00:00Z"],
    ["Kathmandu leap-day boundary", "Asia/Kathmandu", "00:00", null, "2028-02-28T18:14:59.999Z", "2028-02-28T18:15:00Z"],
  ])("%s", (_name, timezone, localTime, daysOfWeek, reference, expected) => {
    expect(nextLocalRunAt({ timezone, localTime, daysOfWeek }, new Date(reference)).toISOString())
      .toBe(new Date(expected).toISOString());
  });

});

describe("computeNextRunAt local rules", () => {
  it("requires the pieces a local rule needs", () => {
    expect(
      reasonOf(() =>
        computeNextRunAt(
          { scheduleType: "daily", runAt: null, intervalMinutes: null, timezone: "UTC", localTime: null, daysOfWeek: null },
          NOW
        )
      )
    ).toContain("Local time");
    expect(
      reasonOf(() =>
        computeNextRunAt(
          { scheduleType: "weekly", runAt: null, intervalMinutes: null, timezone: "UTC", localTime: "09:00", daysOfWeek: [] },
          NOW
        )
      )
    ).toContain("day of the week");
  });

  it("preserves weekly cadence through a skipped occurrence at the scheduling boundary", () => {
    expect(computeNextRunAt({
      scheduleType: "weekly", runAt: null, intervalMinutes: null,
      timezone: "Europe/Berlin", localTime: "02:30", daysOfWeek: [0]
    }, new Date("2026-03-22T01:30:00Z")).toISOString()).toBe("2026-04-05T00:30:00.000Z");
  });

  it("advances a daily rule past the first repeated instant, ignoring weekly fields", () => {
    expect(computeNextRunAt({
      scheduleType: "daily", runAt: null, intervalMinutes: null,
      timezone: "Australia/Lord_Howe", localTime: "01:45", daysOfWeek: [0]
    }, new Date("2026-04-04T15:00:00Z")).toISOString()).toBe("2026-04-05T15:15:00.000Z");
  });

  it("computes the next UTC daily occurrence", () => {
    expect(
      computeNextRunAt(
        { scheduleType: "daily", runAt: null, intervalMinutes: null, timezone: "UTC", localTime: "13:00", daysOfWeek: null },
        NOW
      ).toISOString()
    ).toBe("2026-11-18T13:00:00.000Z");
  });
});

describe("schedule claim generation fences", () => {
  const claim = { id: "schedule", project_id: "project", cycle_id: "source", schedule_type: "recurring", claim_revision: "A" };
  for (const method of ["recoverInterrupted", "runClaimed", "runNowForUser"] as const) {
    for (const transition of ["unchanged", "successor", "completed"] as const) {
      for (const cloneFails of method === "recoverInterrupted" ? [false] : [false, true]) {
        it(`${method} preserves ${transition} state (cloneFails=${cloneFails})`, async () => {
          let state = { running: true, revision: "A", status: "old" };
          let writes = 0;
          const advance = () => {
            if (transition !== "unchanged") state = {
              running: transition === "successor", revision: "B", status: transition
            };
          };
          const context = {
            requireSchedule: async () => claim,
            legacy: {
              requireProjectAccess: async () => ({ organization_id: "org" }),
              createCycleFromScheduledRun: async () => {
                advance();
                if (cloneFails) throw new Error("clone failed");
                return { id: "created", name: "created run" };
              }
            },
            planLimits: { assertProjectWritable: async () => undefined },
            logger: { warn: jest.fn() },
            nextLocalFor: () => null,
            db: {
              query: async (sql: string, values: unknown[]) => {
                if (sql.includes("SELECT id, schedule_type")) {
                  advance();
                  return { rows: [claim], rowCount: 1 };
                }
                if (sql.includes("SET is_running = true")) return { rows: [claim], rowCount: 1 };
                if (!sql.includes("UPDATE cycle_run_schedules")) throw new Error(sql);
                const fence = sql.match(/xmin::text = \$(\d+)/);
                if (fence && (!state.running || values[Number(fence[1]) - 1] !== state.revision)) {
                  return { rows: [], rowCount: 0 };
                }
                writes++;
                state = { ...state, running: false, status: sql.includes("last_status = 'success'") ? "success" : "error" };
                return { rows: [], rowCount: 1 };
              }
            }
          };
          const invoke = Reflect.get(SchedulesService.prototype, method).bind(context);
          if (method === "runNowForUser") {
            if (cloneFails) await expect(invoke("user", claim.id)).rejects.toThrow();
            else await expect(invoke("user", claim.id)).resolves.toMatchObject({ cycleId: "created", status: "success" });
          } else if (method === "runClaimed") await invoke(claim);
          else await invoke();
          if (transition === "unchanged") {
            expect(writes).toBe(1);
            expect(state).toEqual({ running: false, revision: "A", status: method === "recoverInterrupted" || cloneFails ? "error" : "success" });
          } else {
            expect(writes).toBe(0);
            expect(state).toEqual({ running: transition === "successor", revision: "B", status: transition });
          }
        });
      }
    }
  }
});

describe("schedule dispatch passes the native effect fence", () => {
  const row = { id: "schedule", project_id: "project", cycle_id: "source", schedule_type: "recurring", claim_revision: "41" };
  for (const method of ["runNowForUser", "runClaimed"] as const) {
    it(`${method} passes the exact claimed generation, not the pre-claim row`, async () => {
      const clone = jest.fn(async (_input: unknown) => ({ id: "run", name: "run" }));
      const context = {
        requireSchedule: async () => row,
        legacy: { requireProjectAccess: async () => ({ organization_id: "org" }), createCycleFromScheduledRun: clone },
        planLimits: { assertProjectWritable: async () => undefined },
        nextLocalFor: () => null,
        logger: { warn: jest.fn() },
        db: { query: async (sql: string) => sql.includes("SET is_running = true")
          ? { rows: [{ id: row.id, claim_revision: "42" }], rowCount: 1 }
          : { rows: [], rowCount: 1 } }
      };
      const invoke = Reflect.get(SchedulesService.prototype, method).bind(context);
      if (method === "runNowForUser") await invoke("user", row.id);
      else await invoke(row);
      expect(clone).toHaveBeenCalledTimes(1);
      expect(clone).toHaveBeenCalledWith(expect.objectContaining({ projectId: row.project_id, cycleId: row.cycle_id,
        claim: { scheduleId: row.id, revision: method === "runNowForUser" ? "42" : "41" } }));
    });
  }
});

describe("acknowledged schedule effect versus uncertain receipt", () => {
  const claim = { id: "schedule", project_id: "project", cycle_id: "source", schedule_type: "recurring", claim_revision: "A" };
  for (const method of ["runNowForUser", "runClaimed"] as const) {
    for (const receiptPersisted of [false, true]) {
      it(`${method} preserves an acknowledged clone when the receipt acknowledgement fails (persisted=${receiptPersisted})`, async () => {
        let state = { running: true, status: "previous" };
        const createCycleFromScheduledRun = jest.fn(async () => ({ id: "created-run", name: "created run" }));
        const warn = jest.fn();
        const writes: string[] = [];
        const context = {
          requireSchedule: async () => claim,
          legacy: { requireProjectAccess: async () => ({ organization_id: "org" }), createCycleFromScheduledRun },
          planLimits: { assertProjectWritable: async () => undefined },
          nextLocalFor: () => null,
          logger: { warn },
          db: {
            query: async (sql: string) => {
              if (sql.includes("SET is_running = true")) return { rows: [claim], rowCount: 1 };
              writes.push(sql);
              if (sql.includes("last_status = 'success'")) {
                if (receiptPersisted) state = { running: false, status: "success" };
                throw new Error("receipt acknowledgement unavailable");
              }
              // An erroneous compensation attempt would mark the known effect as failed.
              if (state.running) state = { running: false, status: "error" };
              return { rows: [], rowCount: 1 };
            }
          }
        };
        const invoke = Reflect.get(SchedulesService.prototype, method).bind(context);
        if (method === "runNowForUser") {
          await expect(invoke("user", claim.id)).resolves.toEqual({
            ok: true, status: "success", cycleId: "created-run", cycleName: "created run"
          });
        } else {
          await expect(invoke(claim)).resolves.toBeUndefined();
        }
        expect(createCycleFromScheduledRun).toHaveBeenCalledTimes(1);
        expect(writes).toHaveLength(1);
        expect(writes[0]).toContain("last_status = 'success'");
        expect(state).toEqual(receiptPersisted ? { running: false, status: "success" } : { running: true, status: "previous" });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Test Run created-run was created, but recording the schedule outcome could not be confirmed"));
      });
    }
  }
});
