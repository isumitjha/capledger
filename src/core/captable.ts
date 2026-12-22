import { daysBetween } from "./dates.ts";
import {
    formatPct,
    HUNDRED,
    int,
    PCT_UNITS,
    parseDecimal,
    pctUnits,
    type Ratio,
} from "./decimal.ts";
import {
    type ConvertibleSecurity,
    type GrantSecurity,
    grantVested,
    type LedgerState,
    type ShareSecurity,
    shareVested,
    vestedUnexercised,
} from "./ledger.ts";

// The cap table on a date, computed from a replayed ledger.
//
// - Outstanding: shares issued and not repurchased, cancelled or converted away. Preferred
//   shares count as the common shares they convert into (shares x conversion ratio, rounded
//   down per holder and class), so classes with different ratios add up.
// - Fully diluted: outstanding, plus awards granted and not exercised, cancelled or expired
//   (vested or not), plus what each option pool still has available to grant.
// - SAFEs and convertible notes are listed with their terms but are not in either count: how
//   many shares they become depends on a future round. The round modeller estimates it.
// - Percentages are shown to four decimal places, each rounded down. What rounding leaves over
//   is shown as its own line, so the column always adds up to exactly 100.0000%.

export interface Pct {
    units: string;
    text: string;
}

const pct = (units: bigint): Pct => ({ units: units.toString(), text: formatPct(units) });

export interface HolderRow {
    holder: number;
    name: string;
    /** Shares outstanding per class key. */
    shares: Record<string, number>;
    /** Outstanding awards (options and RSUs). */
    awards: number;
    outstanding: number;
    fullyDiluted: number;
    outstandingPct: Pct;
    fullyDilutedPct: Pct;
}

export interface CapTable {
    asOf: string;
    classes: {
        key: string;
        name: string;
        kind: string;
        authorized: number;
        outstanding: number;
        conversionRatio: string;
        asConverted: number;
    }[];
    pools: {
        key: string;
        name: string;
        class: string;
        size: number;
        outstanding: number;
        exercised: number;
        available: number;
        fullyDilutedPct: Pct;
    }[];
    holders: HolderRow[];
    convertibles: ConvertibleRow[];
    totals: {
        outstanding: number;
        fullyDiluted: number;
        outstandingRemainder: Pct;
        fullyDilutedRemainder: Pct;
    };
    rules: string[];
}

export interface ConvertibleRow {
    security: string;
    holder: number;
    name: string;
    instrument: "safe" | "note";
    issued: string;
    principal: string;
    accruedInterest: string;
    cap: string | null;
    discount: string | null;
    mfn: boolean;
    postMoney: boolean;
    interestRate: string | null;
    maturity: string | null;
}

export const RULES = [
    "Every figure is computed from the ledger's transactions effective on or before this date; reversed transactions are left out.",
    "Outstanding counts issued shares; preferred shares count as the common shares they convert into (rounded down per holder and class).",
    "Fully diluted adds outstanding options and RSUs (vested or not) and what each option pool still has available.",
    "SAFEs and convertible notes are not counted until they convert; use the round modeller to estimate them.",
    "Each percentage is rounded down to four decimal places; the rounding remainder line makes each column add up to exactly 100%.",
];

/** Shares of a class as common-equivalent shares: rounded down. */
export function asConverted(quantity: number, ratio: string): number {
    const r = parseDecimal(ratio) ?? int(1);
    return Number(int(quantity).mul(r).floor());
}

/**
 * Simple interest at `rate` percent a year on an actual/365 basis, truncated to whole cents:
 * principal x rate / 100 x days / 365. A leap year's 366 days earn 366/365 of a year's interest.
 */
export function accruedInterest(c: ConvertibleSecurity, on: string): Ratio {
    if (c.instrument !== "note" || c.interestRate === null) return int(0);
    const days = Math.max(0, daysBetween(c.date, on));
    const principal = parseDecimal(c.principal) ?? int(0);
    const rate = parseDecimal(c.interestRate) ?? int(0);
    return principal.mul(rate).div(HUNDRED).mul(int(days)).div(int(365)).round(2, "down");
}

export function convertibleRow(c: ConvertibleSecurity, name: string, on: string): ConvertibleRow {
    return {
        security: c.id,
        holder: c.holder,
        name,
        instrument: c.instrument,
        issued: c.date,
        principal: c.principal,
        accruedInterest: accruedInterest(c, on).toFixed(2),
        cap: c.cap,
        discount: c.discount,
        mfn: c.mfn,
        postMoney: c.postMoney,
        interestRate: c.interestRate,
        maturity: c.maturity,
    };
}

export function capTable(s: LedgerState, asOf: string, names: Map<number, string>): CapTable {
    const rows = new Map<number, HolderRow>();
    const row = (holder: number): HolderRow => {
        let r = rows.get(holder);
        if (r === undefined) {
            r = {
                holder,
                name: names.get(holder) ?? `Holder ${holder}`,
                shares: {},
                awards: 0,
                outstanding: 0,
                fullyDiluted: 0,
                outstandingPct: pct(0n),
                fullyDilutedPct: pct(0n),
            };
            rows.set(holder, r);
        }
        return r;
    };
    const convertibles: ConvertibleRow[] = [];
    for (const sec of s.securities.values()) {
        if (sec.type === "share" && sec.outstanding > 0) {
            const r = row(sec.holder);
            r.shares[sec.class] = (r.shares[sec.class] ?? 0) + sec.outstanding;
        } else if (sec.type === "grant" && sec.outstanding > 0) {
            row(sec.holder).awards += sec.outstanding;
        } else if (sec.type === "convertible" && sec.status === "outstanding") {
            convertibles.push(
                convertibleRow(sec, names.get(sec.holder) ?? `Holder ${sec.holder}`, asOf),
            );
        }
    }
    const classes = [...s.classes.values()].map((c) => ({
        key: c.key,
        name: c.name,
        kind: c.classKind,
        authorized: c.authorized,
        outstanding: c.outstanding,
        conversionRatio: c.conversionRatio,
        asConverted: 0,
    }));
    for (const r of rows.values()) {
        for (const c of classes) {
            const held = r.shares[c.key] ?? 0;
            const eq = asConverted(held, c.conversionRatio);
            c.asConverted += eq;
            r.outstanding += eq;
        }
        r.fullyDiluted = r.outstanding + r.awards;
    }
    const pools = [...s.pools.values()].map((p) => ({
        key: p.key,
        name: p.name,
        class: p.class,
        size: p.size,
        outstanding: p.granted - p.returned - p.exercised,
        exercised: p.exercised,
        available: p.size - p.granted + p.returned,
        fullyDilutedPct: pct(0n),
    }));
    const holders = [...rows.values()]
        .filter((r) => r.fullyDiluted > 0)
        .sort((a, b) => b.fullyDiluted - a.fullyDiluted || a.name.localeCompare(b.name));
    const outstanding = holders.reduce((a, r) => a + r.outstanding, 0);
    const fullyDiluted =
        outstanding +
        holders.reduce((a, r) => a + r.awards, 0) +
        pools.reduce((a, p) => a + p.available, 0);
    let outUsed = 0n;
    let fdUsed = 0n;
    for (const r of holders) {
        const o = pctUnits(r.outstanding, outstanding);
        const f = pctUnits(r.fullyDiluted, fullyDiluted);
        r.outstandingPct = pct(o);
        r.fullyDilutedPct = pct(f);
        outUsed += o;
        fdUsed += f;
    }
    for (const p of pools) {
        const f = pctUnits(p.available, fullyDiluted);
        p.fullyDilutedPct = pct(f);
        fdUsed += f;
    }
    return {
        asOf,
        classes,
        pools,
        holders,
        convertibles: convertibles.sort((a, b) => (a.issued < b.issued ? -1 : 1)),
        totals: {
            outstanding,
            fullyDiluted,
            outstandingRemainder: pct(outstanding === 0 ? 0n : PCT_UNITS - outUsed),
            fullyDilutedRemainder: pct(fullyDiluted === 0 ? 0n : PCT_UNITS - fdUsed),
        },
        rules: RULES,
    };
}

export interface VestingView {
    quantity: number;
    vested: number;
    /** Still to vest: what was neither cancelled, expired nor taken back, less what vested. */
    unvested: number;
    /** Awards only: vested and not yet exercised. */
    exercisable: number | null;
    /** Options only: what exercising them costs, exercisable x exercise price, exactly. */
    exerciseCost: string | null;
    /** Shares held that are still unvested: early-exercised shares, or restricted shares. */
    unvestedShares: number;
    /** The date vesting stopped (termination), or null while it continues. */
    vestingEnded: string | null;
}

/** Vesting of an award on a date. */
export function grantVesting(g: GrantSecurity, s: LedgerState, on: string): VestingView {
    const vested = grantVested(g, on);
    let held = 0;
    for (const sec of s.securities.values())
        if (sec.type === "share" && sec.from === g.id) held += sec.outstanding;
    const unvestedShares = g.earlyExercise
        ? Math.max(0, Math.min(held, g.exercised - g.repurchased - vested))
        : 0;
    const exercisable = vestedUnexercised(g, on);
    const price = parseDecimal(g.exercisePrice, 30) as Ratio;
    return {
        quantity: g.quantity,
        vested,
        unvested: Math.max(0, g.quantity - g.cancelled - g.expired - g.repurchased - vested),
        exercisable,
        exerciseCost: g.grantType === "RSU" ? null : price.mul(int(exercisable)).toString(),
        unvestedShares,
        vestingEnded: g.vestingEnded !== null && g.vestingEnded <= on ? g.vestingEnded : null,
    };
}

/** Vesting of restricted shares (a share certificate with a schedule) on a date. */
export function shareVesting(sec: ShareSecurity, on: string): VestingView {
    const vested = shareVested(sec, on);
    const left = Math.max(0, sec.quantity - sec.repurchased - sec.cancelled - vested);
    return {
        quantity: sec.quantity,
        vested,
        unvested: left,
        exercisable: null,
        exerciseCost: null,
        unvestedShares: Math.min(sec.outstanding, left),
        vestingEnded: sec.vestingEnded !== null && sec.vestingEnded <= on ? sec.vestingEnded : null,
    };
}
