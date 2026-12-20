/** Resolve relative and local reset times against the original report timestamp. */

export interface ResolvedResetTime {
  timeZone: string;
  resetAt: string;
  displayReset: string;
}

const REGION_ZONES: Record<string, string> = {
  eastern: "America/New_York",
  "eastern time": "America/New_York",
  et: "America/New_York",
  "us/eastern": "America/New_York",
  central: "America/Chicago",
  "central time": "America/Chicago",
  ct: "America/Chicago",
  "us/central": "America/Chicago",
  mountain: "America/Denver",
  "mountain time": "America/Denver",
  mt: "America/Denver",
  "us/mountain": "America/Denver",
  pacific: "America/Los_Angeles",
  "pacific time": "America/Los_Angeles",
  pt: "America/Los_Angeles",
  "us/pacific": "America/Los_Angeles",
  utc: "UTC",
  gmt: "UTC",
};

/** Fixed US standard/daylight abbreviations that uniquely specify an offset in their zone. */
const FIXED_US_ABBREVS: Record<string, { zone: string; offsetMinutes: number }> = {
  est: { zone: "America/New_York", offsetMinutes: -300 },
  edt: { zone: "America/New_York", offsetMinutes: -240 },
  cdt: { zone: "America/Chicago", offsetMinutes: -300 },
  mst: { zone: "America/Denver", offsetMinutes: -420 },
  mdt: { zone: "America/Denver", offsetMinutes: -360 },
  pst: { zone: "America/Los_Angeles", offsetMinutes: -480 },
  pdt: { zone: "America/Los_Angeles", offsetMinutes: -420 },
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/i;

const ISO_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEKDAY_LONG: Record<string, number> = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
    year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31
  ) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  days: number,
): { year: number; month: number; day: number } {
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

function calendarWeekday(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Validate an IANA time zone name; reject abbreviations and unknown zones. */
export function validateTimeZone(timeZone: string): string {
  if (typeof timeZone !== "string" || !timeZone.trim()) {
    throw new Error("A valid IANA time zone is required");
  }
  const trimmed = timeZone.trim();
  const upper = trimmed.toUpperCase();
  if (upper === "UTC" || upper === "ETC/UTC") return "UTC";
  if (!trimmed.includes("/") || /^[+-]/.test(trimmed) || trimmed.startsWith("Etc/GMT")) {
    throw new Error(`Ambiguous or non-IANA time zone: ${trimmed}`);
  }
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed })
      .resolvedOptions().timeZone;
    if (!resolved) throw new Error(`Invalid time zone: ${trimmed}`);
    return resolved === "Etc/UTC" ? "UTC" : resolved;
  } catch {
    throw new Error(`Unknown time zone: ${trimmed}`);
  }
}

function localParts(ms: number, timeZone: string): LocalParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  const hour = Number(values.hour);
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: hour === 24 ? 0 : hour,
    minute: Number(values.minute),
    second: Number(values.second),
    weekday: WEEKDAY_LONG[values.weekday] ?? -1,
  };
}

function offsetMinutesAt(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const wholeSecond = Math.floor(ms / 1000) * 1000;
  return Math.round((asUtc - wholeSecond) / 60_000);
}

/** Find every UTC instant whose local wall-clock time in `timeZone` equals (Y, M, D, h, m, s). */
function matchingUtcInstants(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number[] {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const probeHours = [-18, -12, -6, -3, 0, 3, 6, 12, 18];
  const offsets = new Set<number>();
  for (const delta of probeHours) {
    offsets.add(offsetMinutesAt(utcGuess + delta * 3_600_000, timeZone));
  }
  for (const offset of [...offsets]) {
    const center = utcGuess - offset * 60_000;
    offsets.add(offsetMinutesAt(center - 3 * 3_600_000, timeZone));
    offsets.add(offsetMinutesAt(center, timeZone));
    offsets.add(offsetMinutesAt(center + 3 * 3_600_000, timeZone));
  }
  const matches = new Set<number>();
  for (const offset of offsets) {
    const candidate = utcGuess - offset * 60_000;
    const parts = localParts(candidate, timeZone);
    if (
      parts.year === year && parts.month === month && parts.day === day &&
      parts.hour === hour && parts.minute === minute && parts.second === second
    ) {
      matches.add(candidate);
    }
  }
  return [...matches].sort((a, b) => a - b);
}

/** Format a resolved UTC reset instant for display to Josh in the recorded time zone and UTC. */
export function formatResolvedReset(resetAt: string, timeZone: string): string {
  const zone = validateTimeZone(timeZone);
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) throw new Error("Invalid reset instant");
  const iso = new Date(ms).toISOString();
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(ms));
  return `${formatted} (${iso})`;
}

/** Parse a strict ISO-8601 UTC/offset instant and verify it agrees with an IANA time zone. */
export function parseStrictResetInstant(
  resetAt: string,
  observedAt: string | Date,
  timeZone: string,
): ResolvedResetTime {
  const refMs = typeof observedAt === "string" ? Date.parse(observedAt) : observedAt.getTime();
  if (!Number.isFinite(refMs)) throw new Error("The original report timestamp is invalid");
  const zone = validateTimeZone(timeZone);
  const match = ISO_INSTANT_RE.exec(resetAt.trim());
  if (!match) {
    throw new Error("Reset instant must be an ISO-8601 timestamp with explicit UTC offset or Z");
  }
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6] ?? "0");
  const millis = Number((match[7] ?? "0").padEnd(3, "0"));
  if (
    !isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59
  ) throw new Error("Reset instant has an invalid date or time");
  let offsetMinutes = 0;
  const hasNumericOffset = match[8].toUpperCase() !== "Z";
  if (hasNumericOffset) {
    const sign = match[9] === "-" ? -1 : 1;
    const oh = Number(match[10]), om = Number(match[11]);
    if (oh > 14 || om > 59 || (oh === 14 && om > 0)) {
      throw new Error("Reset instant has an invalid UTC offset");
    }
    offsetMinutes = sign * (oh * 60 + om);
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    offsetMinutes * 60_000;
  if (hasNumericOffset && offsetMinutesAt(utcMs, zone) !== offsetMinutes) {
    throw new Error(`Reset offset does not match ${zone} at that time`);
  }
  if (utcMs <= refMs) {
    throw new Error("Reset instant must be after the report time");
  }
  const canonical = new Date(utcMs).toISOString();
  return {
    timeZone: zone,
    resetAt: canonical,
    displayReset: formatResolvedReset(canonical, zone),
  };
}

function extractTrailingZone(
  text: string,
  fallbackZone?: string,
): { rest: string; timeZone: string; fixedOffsetMinutes?: number } {
  const trimmed = text.trim().replace(/[.,;!?]+$/, "").trim();
  const explicit = fallbackZone !== undefined ? validateTimeZone(fallbackZone) : undefined;

  const ianaMatch = /\s+([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.exec(trimmed);
  if (ianaMatch) {
    const parsedZone = validateTimeZone(ianaMatch[1]);
    if (explicit && explicit !== parsedZone) {
      throw new Error(`Conflicting time zones: ${parsedZone} and ${explicit}`);
    }
    return {
      rest: trimmed.slice(0, ianaMatch.index).trim(),
      timeZone: parsedZone,
    };
  }

  const regionMatch =
    /\s+(eastern time|central time|mountain time|pacific time|eastern|central|mountain|pacific|us\/eastern|us\/central|us\/mountain|us\/pacific|et|ct|mt|pt|utc|gmt)$/i
      .exec(trimmed);
  if (regionMatch) {
    const parsedZone = REGION_ZONES[regionMatch[1].toLowerCase()];
    if (explicit && explicit !== parsedZone) {
      throw new Error(`Conflicting time zones: ${parsedZone} and ${explicit}`);
    }
    return {
      rest: trimmed.slice(0, regionMatch.index).trim(),
      timeZone: parsedZone,
    };
  }

  const fixedMatch = /\s+(est|edt|cdt|mst|mdt|pst|pdt)$/i.exec(trimmed);
  if (fixedMatch) {
    const info = FIXED_US_ABBREVS[fixedMatch[1].toLowerCase()];
    if (explicit && explicit !== info.zone) {
      throw new Error(`Conflicting time zones: ${info.zone} and ${explicit}`);
    }
    return {
      rest: trimmed.slice(0, fixedMatch.index).trim(),
      timeZone: info.zone,
      fixedOffsetMinutes: info.offsetMinutes,
    };
  }

  // Reject unrecognized or globally ambiguous trailing time-zone tokens (e.g. CST, IST, BST, local).
  const trailingWord = /\s+([A-Za-z]{2,5})$/.exec(trimmed);
  if (
    trailingWord &&
    !/^(?:am|pm|noon|today|tomorrow|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)$/i.test(
      trailingWord[1],
    )
  ) {
    throw new Error(`Ambiguous or unsupported time zone: ${trailingWord[1]}`);
  }

  if (!explicit) {
    throw new Error("A time zone is required to resolve a local reset time");
  }
  return { rest: trimmed, timeZone: explicit };
}

function parseClockTime(
  text: string,
  allow24hAmbiguousHours: boolean,
): { hour: number; minute: number; second: number } {
  const cleaned = text.trim();
  if (/^noon$/i.test(cleaned)) return { hour: 12, minute: 0, second: 0 };
  if (/^midnight$/i.test(cleaned)) {
    throw new Error("Midnight is ambiguous; specify an exact date and time");
  }
  const ampm = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*([ap])\.?m\.?$/i.exec(cleaned);
  if (ampm) {
    const rawHour = Number(ampm[1]),
      minute = Number(ampm[2] ?? "0"),
      second = Number(ampm[3] ?? "0");
    if (rawHour < 1 || rawHour > 12 || minute > 59 || second > 59) {
      throw new Error(`Invalid clock time: ${cleaned}`);
    }
    const pm = ampm[4].toLowerCase() === "p";
    const hour = rawHour === 12 ? (pm ? 12 : 0) : (pm ? rawHour + 12 : rawHour);
    return { hour, minute, second };
  }
  const h24 = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(cleaned);
  if (h24) {
    const hour = Number(h24[1]), minute = Number(h24[2]), second = Number(h24[3] ?? "0");
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid 24-hour clock time: ${cleaned}`);
    }
    if (!allow24hAmbiguousHours && hour >= 1 && hour <= 12) {
      throw new Error(`Clock time "${cleaned}" is ambiguous without AM/PM`);
    }
    return { hour, minute, second };
  }
  throw new Error(`Ambiguous or missing clock time: ${cleaned}`);
}

function resolveWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
  fixedOffsetMinutes: number | undefined,
  refMs: number,
): ResolvedResetTime {
  if (!isValidCalendarDate(year, month, day)) {
    throw new Error(`Invalid calendar date: ${year}-${month}-${day}`);
  }
  const matches = matchingUtcInstants(year, month, day, hour, minute, second, timeZone);
  if (matches.length === 0) {
    throw new Error("Local reset time does not exist due to a daylight saving transition");
  }
  let chosen: number;
  if (fixedOffsetMinutes !== undefined) {
    const filtered = matches.filter((ms) => offsetMinutesAt(ms, timeZone) === fixedOffsetMinutes);
    if (filtered.length !== 1) {
      throw new Error(
        "Time zone abbreviation does not match the daylight saving offset for that time",
      );
    }
    chosen = filtered[0];
  } else {
    if (matches.length > 1) {
      throw new Error("Local reset time is ambiguous due to a daylight saving transition");
    }
    chosen = matches[0];
  }
  if (chosen <= refMs) {
    throw new Error("Resolved reset time is not after the original report time");
  }
  const canonical = new Date(chosen).toISOString();
  return {
    timeZone,
    resetAt: canonical,
    displayReset: formatResolvedReset(canonical, timeZone),
  };
}

/**
 * Resolve a reset expression relative to `observedAt` in `timeZone`.
 * Refuses ambiguous dates, vague times, missing AM/PM, missing/ambiguous zones, and DST gaps/overlaps.
 */
export function resolveResetTime(
  input: string,
  observedAt: string | Date,
  timeZone?: string,
): ResolvedResetTime {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("A reset time expression is required");
  }
  const refMs = typeof observedAt === "string" ? Date.parse(observedAt) : observedAt.getTime();
  if (!Number.isFinite(refMs)) {
    throw new Error("The original report timestamp is invalid");
  }
  let phrase = input.trim().replace(/\s+/g, " ").replace(/[.,;!?]+$/, "").trim();
  const untilPrefix = /^.*?\b(?:until|til|till)\s+/i.exec(phrase);
  if (untilPrefix) phrase = phrase.slice(untilPrefix[0].length).trim();

  if (
    /\b(?:or|maybe|around|about|roughly|approx|approximately|sometime|ish|evening|morning|afternoon|night|later)\b/i
      .test(phrase)
  ) {
    throw new Error(`Reset time is ambiguous: ${phrase}`);
  }

  // Case 1: Strict ISO-8601 instant with Z or explicit offset.
  if (ISO_INSTANT_RE.test(phrase)) {
    const match = ISO_INSTANT_RE.exec(phrase)!;
    const zone = timeZone !== undefined
      ? validateTimeZone(timeZone)
      : match[8].toUpperCase() === "Z"
      ? "UTC"
      : undefined;
    if (!zone) {
      throw new Error("An IANA time zone is required alongside a numeric UTC offset");
    }
    return parseStrictResetInstant(phrase, observedAt, zone);
  }

  const { rest, timeZone: resolvedZone, fixedOffsetMinutes } = extractTrailingZone(
    phrase,
    timeZone,
  );
  const ref = localParts(refMs, resolvedZone);

  // Case 2: ISO local datetime (YYYY-MM-DDTHH:MM[:SS] or YYYY-MM-DD HH:MM[:SS]).
  const isoLocal = ISO_LOCAL_RE.exec(rest);
  if (isoLocal) {
    const year = Number(isoLocal[1]), month = Number(isoLocal[2]), day = Number(isoLocal[3]);
    const hour = Number(isoLocal[4]),
      minute = Number(isoLocal[5]),
      second = Number(isoLocal[6] ?? "0");
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid local reset time: ${rest}`);
    }
    return resolveWallClock(
      year,
      month,
      day,
      hour,
      minute,
      second,
      resolvedZone,
      fixedOffsetMinutes,
      refMs,
    );
  }

  // Case 3: ISO date with "at <clock time>" (e.g. "2026-12-22 at 7 p.m.").
  const isoDateAt = /^(\d{4})-(\d{2})-(\d{2})(?:\s+at|\s+)(.+)$/i.exec(rest);
  if (isoDateAt) {
    const clock = parseClockTime(isoDateAt[4], true);
    return resolveWallClock(
      Number(isoDateAt[1]),
      Number(isoDateAt[2]),
      Number(isoDateAt[3]),
      clock.hour,
      clock.minute,
      clock.second,
      resolvedZone,
      fixedOffsetMinutes,
      refMs,
    );
  }

  // Case 4: Named month date (e.g. "[Tuesday,] December 22[, 2026] at 7 p.m.").
  const namedDate =
    /^(?:(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat),?\s+)?([a-z]+)\s+(\d{1,2})(?:,\s*(\d{4})|\s+(\d{4}))?(?:\s+at|\s+)(.+)$/i
      .exec(rest);
  if (namedDate && MONTHS[namedDate[2].toLowerCase()] !== undefined) {
    const month = MONTHS[namedDate[2].toLowerCase()];
    const day = Number(namedDate[3]);
    const explicitYear = namedDate[4] ?? namedDate[5];
    const clock = parseClockTime(namedDate[6], false);
    const year = explicitYear
      ? Number(explicitYear)
      : ref.month === 12 && month === 1
      ? ref.year + 1
      : ref.year;
    if (!isValidCalendarDate(year, month, day)) {
      throw new Error(`Invalid calendar date: ${rest}`);
    }
    if (namedDate[1]) {
      const expectedWeekday = WEEKDAYS[namedDate[1].toLowerCase()];
      if (calendarWeekday(year, month, day) !== expectedWeekday) {
        throw new Error(`Weekday does not match calendar date: ${rest}`);
      }
    }
    return resolveWallClock(
      year,
      month,
      day,
      clock.hour,
      clock.minute,
      clock.second,
      resolvedZone,
      fixedOffsetMinutes,
      refMs,
    );
  }

  // Reject ambiguous "next <weekday>" phrases.
  if (
    /^next\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i
      .test(rest)
  ) {
    throw new Error(
      `Relative weekday "${rest}" is ambiguous; specify the date or weekday without "next"`,
    );
  }

  // Case 5: Relative day (today | tomorrow | weekday) + "at" / space + clock time.
  const relDay =
    /^(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:\s+at|\s+)(.+)$/i
      .exec(rest);
  if (relDay) {
    const dayToken = relDay[1].toLowerCase();
    const clock = parseClockTime(relDay[2], false);
    let deltaDays: number;
    if (dayToken === "today") {
      deltaDays = 0;
    } else if (dayToken === "tomorrow") {
      deltaDays = 1;
    } else {
      const targetWeekday = WEEKDAYS[dayToken];
      if (targetWeekday === ref.weekday) {
        throw new Error(
          `Weekday "${
            relDay[1]
          }" is ambiguous on the same day of the week; specify "today" or a calendar date`,
        );
      }
      deltaDays = (targetWeekday - ref.weekday + 7) % 7;
    }
    const target = addCalendarDays(ref.year, ref.month, ref.day, deltaDays);
    return resolveWallClock(
      target.year,
      target.month,
      target.day,
      clock.hour,
      clock.minute,
      clock.second,
      resolvedZone,
      fixedOffsetMinutes,
      refMs,
    );
  }

  // Case 6: Clock time only (e.g. "at 7 p.m." or "7 p.m.").
  const timeOnly = /^(?:at\s+)?(.+)$/i.exec(rest);
  if (timeOnly) {
    const clock = parseClockTime(timeOnly[1], false);
    const todayMatches = matchingUtcInstants(
      ref.year,
      ref.month,
      ref.day,
      clock.hour,
      clock.minute,
      clock.second,
      resolvedZone,
    );
    const matchesAfterRef = todayMatches.filter((ms) => ms > refMs);
    if (todayMatches.length > 1 && matchesAfterRef.length > 0 && fixedOffsetMinutes === undefined) {
      throw new Error("Local reset time is ambiguous due to a daylight saving transition");
    }
    if (todayMatches.length > 0 && matchesAfterRef.length === todayMatches.length) {
      return resolveWallClock(
        ref.year,
        ref.month,
        ref.day,
        clock.hour,
        clock.minute,
        clock.second,
        resolvedZone,
        fixedOffsetMinutes,
        refMs,
      );
    }
    if (todayMatches.length === 0) {
      // Check whether today's wall-clock time was a DST gap in the future vs already past.
      const approxToday =
        Date.UTC(ref.year, ref.month - 1, ref.day, clock.hour, clock.minute, clock.second) -
        offsetMinutesAt(refMs, resolvedZone) * 60_000;
      if (approxToday > refMs) {
        throw new Error("Local reset time does not exist due to a daylight saving transition");
      }
    }
    const tomorrow = addCalendarDays(ref.year, ref.month, ref.day, 1);
    return resolveWallClock(
      tomorrow.year,
      tomorrow.month,
      tomorrow.day,
      clock.hour,
      clock.minute,
      clock.second,
      resolvedZone,
      fixedOffsetMinutes,
      refMs,
    );
  }

  throw new Error(`Reset time could not be resolved unambiguously: ${input}`);
}
