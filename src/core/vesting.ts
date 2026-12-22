import { addMonths, monthsBetween, parseDate } from "./dates.ts";

// Vesting schedules and the vested amount on any date.
//
// A schedule vests in equal periods (monthly, quarterly or annually) over `months`, starting
// from `start` (the vesting commencement date). Period k ends on addMonths(start, k * every):
// the same day of the month as the start, or the month's last day when that day doesn't exist
// (see dates.ts). Nothing vests before the cliff; on the cliff date every period up to it vests
// at once. The amount vested after k of N periods is quantity * k / N, rounded down ("down") or
// to the nearest share ("nearest", halves up), always computed from the total so rounding never
// accumulates: the last period takes whatever is left.

export const FREQUENCIES = { monthly: 1, quarterly: 3, annually: 12 } as const;
export type Frequency = keyof typeof FREQUENCIES;
export const VEST_ROUNDING = ["down", "nearest"] as const;
export type VestRounding = (typeof VEST_ROUNDING)[number];

export interface Vesting {
    start: string;
    months: number;
    cliffMonths: number;
    frequency: Frequency;
    rounding: VestRounding;
}

/** Why a schedule is unusable, or null if it is fine. */
export function vestingProblem(v: Vesting): string | null {
    const every = FREQUENCIES[v.frequency];
    if (parseDate(v.start) === null) return "vesting start must be a date (YYYY-MM-DD)";
    if (every === undefined) return "vesting frequency must be monthly, quarterly or annually";
    if (!Number.isInteger(v.months) || v.months < 1 || v.months > 600)
        return "vesting months must be a whole number from 1 to 600";
    if (!Number.isInteger(v.cliffMonths) || v.cliffMonths < 0 || v.cliffMonths > v.months)
        return "cliff months must be from 0 to the vesting months";
    if (v.months % every !== 0) return `vesting months must be a multiple of ${every}`;
    if (v.cliffMonths % every !== 0) return `cliff months must be a multiple of ${every}`;
    if (!VEST_ROUNDING.includes(v.rounding)) return "vesting rounding must be down or nearest";
    return null;
}

const periods = (v: Vesting) => v.months / FREQUENCIES[v.frequency];

/** How many of `quantity` have vested once `k` periods are complete. */
export function vestedAfter(quantity: number, v: Vesting, k: number): number {
    const n = periods(v);
    if (k * FREQUENCIES[v.frequency] < v.cliffMonths || k <= 0) return 0;
    if (k >= n) return quantity;
    const num = BigInt(quantity) * BigInt(k);
    const den = BigInt(n);
    const down = num / den;
    if (v.rounding === "down") return Number(down);
    return Number((num - down * den) * 2n >= den ? down + 1n : down);
}

/** Periods complete on `date` (inclusive: a period ending on `date` counts). */
export function periodsDone(v: Vesting, date: string): number {
    if (date < v.start) return 0;
    const every = FREQUENCIES[v.frequency];
    return Math.min(periods(v), Math.floor(monthsBetween(v.start, date) / every));
}

/** Vested on `date`. Without a schedule everything vests on the issue date. */
export function vestedOn(
    quantity: number,
    v: Vesting | null,
    date: string,
    issued: string,
): number {
    if (v === null) return date >= issued ? quantity : 0;
    return vestedAfter(quantity, v, periodsDone(v, date));
}

export interface VestEvent {
    date: string;
    vests: number;
    total: number;
}

/** Every date on which something vests, with the amount and the running total. */
export function vestingEvents(quantity: number, v: Vesting): VestEvent[] {
    const out: VestEvent[] = [];
    const every = FREQUENCIES[v.frequency];
    let before = 0;
    for (let k = 1; k <= periods(v); k++) {
        const total = vestedAfter(quantity, v, k);
        if (total > before)
            out.push({ date: addMonths(v.start, k * every), vests: total - before, total });
        before = total;
    }
    return out;
}

/** The date everything has vested. */
export const fullyVestedOn = (v: Vesting) => addMonths(v.start, v.months);
