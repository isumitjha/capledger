// Calendar dates as "YYYY-MM-DD" strings. They compare correctly as strings, carry no time of
// day and no time zone, and month arithmetic is defined here once.

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export function daysInMonth(y: number, m: number): number {
    if (m === 2) return isLeap(y) ? 29 : 28;
    return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function parts(date: string): [number, number, number] {
    const m = DATE.exec(date);
    if (!m) throw new RangeError(`not a date: ${date}`);
    return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const fmt = (y: number, m: number, d: number) =>
    `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The date if `text` is a real calendar date from 1900 to 2999 (2023-02-29 is not), else null. */
export function parseDate(text: string): string | null {
    const m = DATE.exec(text.trim());
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (y < 1900 || y > 2999 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
    return fmt(y, mo, d);
}

/**
 * `months` calendar months after `date`. When the day doesn't exist in the target month it
 * becomes that month's last day: 31 January plus one month is 28 February (29 in a leap year),
 * and 29 February 2024 plus twelve months is 28 February 2025. Always count from the original
 * date, never step by step: 31 January plus two months is 31 March, not 28 March.
 */
export function addMonths(date: string, months: number): string {
    const [y, m, d] = parts(date);
    const index = y * 12 + (m - 1) + months;
    const ty = Math.floor(index / 12);
    const tm = (index % 12) + 1;
    return fmt(ty, tm, Math.min(d, daysInMonth(ty, tm)));
}

/** Whole calendar months from `from` to `to`, by the same rule as addMonths. */
export function monthsBetween(from: string, to: string): number {
    if (to < from) return -monthsBetween(to, from);
    const [y1, m1] = parts(from);
    const [y2, m2] = parts(to);
    let months = (y2 - y1) * 12 + (m2 - m1);
    if (addMonths(from, months) > to) months--;
    return months;
}

const epochDay = (date: string) => {
    const [y, m, d] = parts(date);
    return Date.UTC(y, m - 1, d) / 86_400_000;
};

/** Days from `from` to `to` (both calendar dates, so always a whole number). */
export const daysBetween = (from: string, to: string) => epochDay(to) - epochDay(from);

/** Today's date in a time zone, such as "UTC" or "America/New_York". */
export function today(nowMs: number, timeZone = "UTC"): string {
    // en-CA formats dates as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(nowMs);
}

/** "2024-02-29" as "29 Feb 2024". */
export function longDate(date: string): string {
    const [y, m, d] = parts(date);
    const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[m - 1];
    return `${d} ${month} ${y}`;
}
