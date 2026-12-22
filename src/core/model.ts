import { accruedInterest, capTable } from "./captable.ts";
import {
    formatMoney,
    formatPct,
    HUNDRED,
    int,
    ONE,
    PCT_UNITS,
    parseDecimal,
    pctUnits,
    Ratio,
    shares,
    ZERO,
} from "./decimal.ts";
import type { ConvertibleSecurity, LedgerState } from "./ledger.ts";

// Pro forma rounds and conversion proposals. Nothing here changes the ledger: results are
// estimates, and a conversion only happens when someone records it as a transaction.
//
// Definitions (each result lists the steps with its own numbers):
// - Existing fully diluted shares (E): the cap table's fully diluted total on the date,
//   including what the option pools still have available (A0).
// - Price per share = pre-money valuation / pre-money fully diluted shares, where the pre-money
//   shares include the shares the SAFEs and notes convert into and, for a pool top-up "before"
//   the round, the new pool shares. This is the usual "the pre-money includes the conversions and
//   the pool" convention; check it against your term sheet.
// - A convertible converts at whichever of its cap and its discount gives more shares. Without
//   a discount, the discount price is the round price. Share counts come from exact amounts;
//   prices are rounded only for display and for the price recorded with a conversion.
//   - First every conversion that doesn't depend on the post-money capitalization is counted, in
//     whole shares: discount conversions (amount / (round price x (1 - discount))), pre-money SAFE
//     and note conversions at the cap (amount x (existing fully diluted + pool top-up) / cap).
//   - Post-money SAFEs at their cap own amount / cap of the company capitalization C, which counts
//     the existing fully diluted shares, those conversions and the post-money SAFEs themselves, but
//     not the pool top-up: C = (existing + other conversions) / (1 - sum of amount / cap). Each
//     gets floor(amount x C / cap) shares; its Safe Price is cap / C.
//   - A note's amount is its principal plus simple interest to the date (actual/365, truncated to
//     cents).
//   - MFN: a convertible marked MFN may take the terms of one convertible issued after it, as a
//     whole (cap and discount together), never a mix of several. The calculator picks the one that
//     gives the lowest conversion price at this round; whether the holder elected it is for you
//     to confirm.
// - Pool top-up: enough new pool shares that the available pool is the target percentage of the
//   post-money fully diluted shares, or the number of new pool shares the term sheet gives.
//   "before" puts them in the pre-money (existing holders carry the dilution); "after" adds them
//   after the new money (everyone shares it).
// - The price per share comes from solving the equations exactly with fractions, then rounding
//   down to `priceDecimals` places. Every share count is rounded down to a whole share, and the
//   percentages are rounded down to four places with the remainder shown.

export const ESTIMATE_NOTICE =
    "Estimate only. Not legal, tax or financial advice: your financing documents and counsel decide the real numbers.";

export interface ConversionRow {
    security: string;
    holder: number;
    name: string;
    instrument: "safe" | "note";
    capBasis: "post-money" | "pre-money";
    amount: string;
    cap: string | null;
    discount: string | null;
    mfnFrom: string[];
    capPrice: string | null;
    discountPrice: string;
    price: string;
    basis: "cap" | "discount" | "round";
    shares: number;
}

interface Term {
    sec: ConvertibleSecurity;
    amount: Ratio;
    cap: Ratio | null;
    /** 0 when there is no discount: the discount price is then the round price. */
    discount: Ratio;
    hasDiscount: boolean;
    post: boolean;
    /** The later convertible an MFN SAFE takes its terms from, or null for its own. */
    mfnFrom: string | null;
    branch: "cap" | "discount";
}

export class ModelError extends Error {}

/** A share count from an exact amount: rounded down, and refused if too large to count exactly. */
function wholeShares(r: Ratio, what: string): number {
    const n = r.floor();
    if (n > BigInt(Number.MAX_SAFE_INTEGER))
        throw new ModelError(`${what} is too large to be a share count`);
    return Number(n);
}

const pctOf = (r: Ratio) => r.div(HUNDRED);
const capOf = (c: ConvertibleSecurity) => (c.cap === null ? null : (parseDecimal(c.cap) as Ratio));
const discountOf = (c: ConvertibleSecurity) =>
    c.discount === null ? ZERO : pctOf(parseDecimal(c.discount) as Ratio);

/** A convertible's own terms on `date`. */
function terms(c: ConvertibleSecurity, date: string): Term {
    const cap = capOf(c);
    const discount = discountOf(c);
    return {
        sec: c,
        amount: (parseDecimal(c.principal) as Ratio).add(accruedInterest(c, date)),
        cap,
        discount,
        hasDiscount: discount.sign > 0,
        post: c.instrument === "safe" && c.postMoney,
        mfnFrom: null,
        branch: cap === null ? "discount" : "cap",
    };
}

/**
 * MFN: each MFN convertible takes the terms (cap and discount together) of the one later
 * convertible that gives the lowest conversion price at round price `p` and capitalization
 * `base(t)`, if that beats its own terms.
 */
function applyMfn(ts: Term[], p: Ratio, base: (t: Term) => Ratio): void {
    const priceOf = (t: Term, cap: Ratio | null, discount: Ratio) => {
        const disc = p.mul(ONE.sub(discount));
        if (cap === null) return disc;
        const capPrice = cap.div(base(t));
        return capPrice.cmp(disc) <= 0 ? capPrice : disc;
    };
    for (const t of ts) {
        if (!t.sec.mfn) continue;
        let best = priceOf(t, t.cap, t.discount);
        for (const later of ts) {
            const l = later.sec;
            if (
                l.id === t.sec.id ||
                l.date < t.sec.date ||
                (l.date === t.sec.date && l.txn < t.sec.txn)
            )
                continue;
            const price = priceOf(t, capOf(l), discountOf(l));
            if (price.cmp(best) < 0) {
                best = price;
                t.cap = capOf(l);
                t.discount = discountOf(l);
                t.hasDiscount = t.discount.sign > 0;
                t.mfnFrom = l.id;
                t.branch = t.cap === null ? "discount" : "cap";
            }
        }
    }
}

interface Converted {
    t: Term;
    shares: number;
    /** What the cap is divided by: C for a post-money SAFE, the pre-money count otherwise. */
    capBase: Ratio | null;
    capPrice: Ratio | null;
    discountPrice: Ratio;
    useCap: boolean;
}

interface Pass {
    rows: Converted[];
    /** The post-money company capitalization, and what it is made of. */
    c: Ratio;
    existing: Ratio;
    others: number;
    ownership: Ratio;
}

/**
 * Converts every convertible at round price `p`. `existing` is the fully diluted count before the
 * round and `topUp` the new pool shares. With `override`, it is the capitalization every cap is
 * divided by instead.
 */
function convertAt(
    ts: Term[],
    p: Ratio,
    existing: Ratio,
    topUp: Ratio,
    override: Ratio | null,
): Pass {
    for (const t of ts) t.branch = t.cap === null ? "discount" : "cap";
    const preBase = override ?? existing.add(topUp);
    for (let round = 0; ; round++) {
        const counts = new Map<Term, bigint>();
        let others = 0n;
        let ownership = ZERO;
        for (const t of ts) {
            if (t.branch === "cap" && t.post) {
                ownership = ownership.add(t.amount.div(t.cap as Ratio));
                continue;
            }
            const n =
                t.branch === "cap"
                    ? t.amount
                          .mul(preBase)
                          .div(t.cap as Ratio)
                          .floor()
                    : t.amount.div(p.mul(ONE.sub(t.discount))).floor();
            counts.set(t, n);
            others += n;
        }
        if (ONE.sub(ownership).sign <= 0)
            throw new ModelError(
                "the post-money SAFEs' caps add up to 100% or more of the company",
            );
        const c = override ?? existing.add(Ratio.of(others)).div(ONE.sub(ownership));
        for (const t of ts)
            if (t.branch === "cap" && t.post)
                counts.set(
                    t,
                    t.amount
                        .mul(c)
                        .div(t.cap as Ratio)
                        .floor(),
                );
        let changed = false;
        const rows: Converted[] = ts.map((t) => {
            const capBase = t.cap === null ? null : t.post ? c : preBase;
            const capPrice = t.cap === null ? null : t.cap.div(capBase as Ratio);
            const discountPrice = p.mul(ONE.sub(t.discount));
            const useCap = capPrice !== null && capPrice.cmp(discountPrice) <= 0;
            if ((useCap ? "cap" : "discount") !== t.branch) {
                t.branch = useCap ? "cap" : "discount";
                changed = true;
            }
            const n = counts.get(t) as bigint;
            if (n > BigInt(Number.MAX_SAFE_INTEGER))
                throw new ModelError(`${t.sec.id}'s conversion is too large to be a share count`);
            return { t, shares: Number(n), capBase, capPrice, discountPrice, useCap };
        });
        if (!changed) return { rows, c, existing, others: Number(others), ownership };
        if (round > 2 * ts.length + 2) throw new ModelError("the conversion terms did not settle");
    }
}

/** A price for people: exact when it fits in `dp` places, else rounded down with an ellipsis. */
function shown(r: Ratio, dp: number, money: (x: string) => string): string {
    const exact = r.toDecimal(dp);
    return exact === null ? `${money(r.toFixed(dp))}…` : money(exact);
}

function conversionRow(x: Converted, names: Map<number, string>, dp: number): ConversionRow {
    const t = x.t;
    const price = x.useCap ? (x.capPrice as Ratio) : x.discountPrice;
    return {
        security: t.sec.id,
        holder: t.sec.holder,
        name: names.get(t.sec.holder) ?? `Holder ${t.sec.holder}`,
        instrument: t.sec.instrument,
        capBasis: t.post ? "post-money" : "pre-money",
        amount: t.amount.toFixed(2),
        cap: t.cap?.toString() ?? null,
        discount: t.hasDiscount ? t.discount.mul(HUNDRED).toString() : null,
        mfnFrom: t.mfnFrom === null ? [] : [t.mfnFrom],
        capPrice: x.capPrice?.toFixed(dp) ?? null,
        discountPrice: x.discountPrice.toFixed(dp),
        price: price.toFixed(dp),
        basis: x.useCap ? "cap" : t.hasDiscount ? "discount" : "round",
        shares: x.shares,
    };
}

/** The steps behind one conversion, with its numbers. */
function conversionSteps(
    x: Converted,
    pass: Pass,
    p: Ratio,
    dp: number,
    money: (r: Ratio | string) => string,
    entered: boolean,
): string[] {
    const t = x.t;
    const out: string[] = [];
    const amount = money(t.amount.toFixed(2));
    if (t.mfnFrom !== null)
        out.push(
            `${t.sec.id} is MFN: it takes the cap and discount of ${t.mfnFrom}, issued later, as a whole. Confirm the holder elected them.`,
        );
    const disc = t.hasDiscount
        ? `the discount price is round price ${money(p)} x (1 - ${t.discount.mul(HUNDRED).toString()}%) = ${shown(x.discountPrice, dp + 2, money)}`
        : `with no discount, the discount price is the round price, ${shown(x.discountPrice, dp + 2, money)}`;
    const atDiscount = t.amount.div(x.discountPrice);
    if (t.cap === null) {
        out.push(
            `${t.sec.id}: ${disc}; ${amount} / ${shown(x.discountPrice, dp + 2, money)} = ${atDiscount.toFixed(2)}, rounded down: ${shares(x.shares)} shares.`,
        );
        return out;
    }
    const base = x.capBase as Ratio;
    let baseText: string;
    if (entered) baseText = `the capitalization you entered, ${base.toFixed(2)} shares`;
    else if (t.post)
        baseText = `company capitalization C = (existing ${shares(pass.existing.floor())} + other conversions ${shares(pass.others)}) / (1 - ${pass.ownership.toDecimal(10) ?? pass.ownership.toFixed(10)}, the post-money SAFEs' amount / cap) = ${base.toFixed(2)} shares`;
    else
        baseText = `${shares(base.floor())} fully diluted shares before the round (with any pool top-up)`;
    const atCap = t.amount.mul(base).div(t.cap);
    out.push(
        `${t.sec.id}: at the cap, ${amount} x ${baseText} / cap ${money(t.cap)} = ${atCap.toFixed(2)} shares (a price of ${shown(x.capPrice as Ratio, dp, money)}); ${disc}, giving ${atDiscount.toFixed(2)}. It takes the ${x.useCap ? "cap" : "discount"}: ${shares(x.shares)} shares, rounded down.`,
    );
    return out;
}

export interface RoundInput {
    asOf: string;
    preMoney: Ratio;
    newMoney: Ratio;
    /** Target available pool after the round, as a fraction (0.1 for 10%), or null for none. */
    poolTarget: Ratio | null;
    /** New pool shares as the term sheet gives them, instead of a target; null for none. */
    poolIncrease: number | null;
    poolTiming: "before" | "after";
    pool: string | null;
    intoClass: string | null;
    seriesName: string;
    priceDecimals: number;
    currency: string;
}

interface Solution {
    x: Ratio;
    c: Ratio;
    p: Ratio;
}

/**
 * Solves the round's equations for one choice of cap or discount per convertible. The pool
 * top-up is g x X - h for pre-money shares X: from a target, or a fixed number of shares.
 */
function solve(
    e: Ratio,
    a0: Ratio,
    v: Ratio,
    m: Ratio,
    t: Ratio | null,
    fixed: Ratio | null,
    before: boolean,
    ts: Term[],
    noPool: boolean,
): Solution {
    let g = ZERO;
    let h = ZERO;
    if (fixed !== null) h = ZERO.sub(fixed);
    else if (t !== null && !noPool) {
        const grow = t.mul(v.add(m)).div(v);
        if (before) {
            g = grow;
            h = a0;
        } else {
            g = grow.div(ONE.sub(t));
            h = a0.div(ONE.sub(t));
        }
    }
    let a = ZERO;
    let b = ZERO;
    let c = ZERO;
    for (const x of ts) {
        if (x.branch === "discount") a = a.add(x.amount.div(v.mul(ONE.sub(x.discount))));
        else if (x.post) b = b.add(x.amount.div(x.cap as Ratio));
        else c = c.add(x.amount.div(x.cap as Ratio));
    }
    if (ONE.sub(b).sign <= 0)
        throw new ModelError("the post-money SAFEs' caps add up to 100% or more of the company");
    const pi = before ? ONE : ZERO;
    const acg = a.add(c.mul(g));
    const den = ONE.sub(pi.mul(g)).sub(acg.div(ONE.sub(b)));
    if (den.sign <= 0)
        throw new ModelError(
            "these terms have no solution: the pool target and the convertibles would take 100% or more",
        );
    const rhs = e.sub(pi.mul(h)).add(
        b
            .mul(e)
            .add(c.mul(e.sub(h)))
            .div(ONE.sub(b)),
    );
    const x = rhs.div(den);
    const cc = e
        .add(c.mul(e.sub(h)))
        .add(acg.mul(x))
        .div(ONE.sub(b));
    return { x, c: cc, p: g.mul(x).sub(h) };
}

export interface ModelRow {
    kind: "holder" | "investors" | "pool";
    name: string;
    holder: number | null;
    before: number;
    after: number;
    beforePct: string;
    afterPct: string;
}

export interface RoundModel {
    estimate: true;
    notice: string;
    asOf: string;
    seriesName: string;
    pricePerShare: string;
    newMoneyShares: number;
    poolTopUp: number;
    pool: string | null;
    before: { fullyDiluted: number; poolAvailable: number };
    after: {
        fullyDiluted: number;
        poolAvailable: number;
        poolPct: string;
        impliedPostMoney: string;
    };
    conversions: ConversionRow[];
    rows: ModelRow[];
    remainders: { before: string; after: string };
    steps: string[];
    proposals: { op: string; params: Record<string, unknown>; note: string }[];
}

export function modelRound(s: LedgerState, names: Map<number, string>, i: RoundInput): RoundModel {
    if (i.preMoney.sign <= 0) throw new ModelError("pre-money valuation must be above zero");
    if (i.newMoney.sign < 0) throw new ModelError("new money can't be negative");
    if (i.poolTarget !== null && (i.poolTarget.sign < 0 || i.poolTarget.cmp(ONE) >= 0))
        throw new ModelError("pool target must be from 0 to under 100 percent");
    if (i.poolTarget !== null && i.poolIncrease !== null)
        throw new ModelError("give a pool target or a pool increase, not both");
    const topping = i.poolTarget !== null || i.poolIncrease !== null;
    const table = capTable(s, i.asOf, names);
    const money = (r: Ratio | string) => formatMoney(r, i.currency);
    const e = int(table.totals.fullyDiluted);
    const a0Count = table.pools.reduce((acc, p) => acc + p.available, 0);
    const a0 = int(a0Count);
    if (table.totals.fullyDiluted === 0)
        throw new ModelError("the cap table is empty on this date");
    let poolKey = i.pool;
    if (topping && poolKey === null) {
        if (table.pools.length === 0)
            throw new ModelError(
                "there is no option pool to top up: create one, or leave out the pool target and increase",
            );
        if (table.pools.length > 1) throw new ModelError("choose the option pool to top up (pool)");
        poolKey = (table.pools[0] as { key: string }).key;
    }
    if (poolKey !== null && !s.pools.has(poolKey))
        throw new ModelError(`option pool ${poolKey} does not exist on ${i.asOf}`);

    const convertibles = [...s.securities.values()].filter(
        (x): x is ConvertibleSecurity => x.type === "convertible" && x.status === "outstanding",
    );
    const ts = convertibles.map((c) => terms(c, i.asOf));
    const v = i.preMoney;
    const m = i.newMoney;
    const before = i.poolTiming === "before";
    const fixed = i.poolIncrease === null ? null : int(i.poolIncrease);

    let noPool = false;
    const settle = () => {
        let sol = solve(e, a0, v, m, i.poolTarget, fixed, before, ts, noPool);
        for (let round = 0; ; round++) {
            if (sol.p.sign < 0 && !noPool) {
                noPool = true;
                sol = solve(e, a0, v, m, i.poolTarget, fixed, before, ts, noPool);
                continue;
            }
            const price = v.div(sol.x);
            let changed = false;
            for (const x of ts) {
                if (x.cap === null) continue;
                const capPrice = x.cap.div(x.post ? sol.c : e.add(sol.p));
                const discPrice = price.mul(ONE.sub(x.discount));
                const want = capPrice.cmp(discPrice) <= 0 ? "cap" : "discount";
                if (want !== x.branch) {
                    x.branch = want;
                    changed = true;
                }
            }
            if (!changed) return sol;
            if (round > 2 * ts.length + 2)
                throw new ModelError("the conversion terms did not settle");
            sol = solve(e, a0, v, m, i.poolTarget, fixed, before, ts, noPool);
        }
    };
    let sol = settle();
    if (ts.some((t) => t.sec.mfn)) {
        const reference = sol;
        applyMfn(ts, v.div(reference.x), (t) => (t.post ? reference.c : e.add(reference.p)));
        sol = settle();
    }

    const dp = i.priceDecimals;
    const steps: string[] = [];
    const exactPrice = v.div(sol.x);
    const price = exactPrice.round(dp, "down");
    if (price.sign <= 0)
        throw new ModelError("the price per share rounds to zero; use more price decimals");
    steps.push(
        `Existing fully diluted shares on ${i.asOf}: ${shares(table.totals.fullyDiluted)}, of which ${shares(a0Count)} are available in option pools.`,
    );
    const poolTopUp = sol.p.sign > 0 ? wholeShares(sol.p, "the pool top-up") : 0;
    if (i.poolIncrease !== null)
        steps.push(
            `Pool top-up ${before ? "before" : "after"} the round, as entered: ${shares(poolTopUp)} new pool shares.`,
        );
    else if (i.poolTarget !== null) {
        steps.push(
            noPool
                ? `Pool target ${formatPct(i.poolTarget.mul(int(PCT_UNITS)).floor())} of post-money: the pool already meets it, so no top-up.`
                : `Pool top-up ${before ? "before" : "after"} the round so the available pool is ${formatPct(i.poolTarget.mul(int(PCT_UNITS)).floor())} of post-money fully diluted shares: ${shares(poolTopUp)} new pool shares (solved ${sol.p.toFixed(2)}, rounded down).`,
        );
    }
    const preShares = sol.x;
    steps.push(
        `Pre-money fully diluted shares (existing${before && poolTopUp > 0 ? " + pool top-up" : ""} + conversions, solved together): ${preShares.toFixed(2)}.`,
    );
    steps.push(
        `Price per share = pre-money ${money(v)} / ${preShares.toFixed(2)} shares = ${exactPrice.toFixed(dp + 4)}…, rounded down to ${dp} decimal places: ${money(price.toFixed(dp))}.`,
    );

    const pass = convertAt(ts, price, e, int(poolTopUp), null);
    const conversions = pass.rows.map((x) => conversionRow(x, names, dp));
    for (const x of pass.rows) steps.push(...conversionSteps(x, pass, price, dp, money, false));
    const newMoneyShares = wholeShares(m.div(price), "the new money");
    steps.push(
        `New money: ${money(m)} / ${money(price.toFixed(dp))} = ${shares(newMoneyShares)} shares (rounded down).`,
    );

    const converted = conversions.reduce((acc, c) => acc + c.shares, 0);
    const afterFd = table.totals.fullyDiluted + poolTopUp + converted + newMoneyShares;
    const poolAfter = a0Count + poolTopUp;
    const implied = price.mul(int(afterFd));
    steps.push(
        `Post-money fully diluted shares: ${shares(table.totals.fullyDiluted)} + ${shares(poolTopUp)} pool + ${shares(converted)} converted + ${shares(newMoneyShares)} new = ${shares(afterFd)}. At ${money(price.toFixed(dp))} a share that is ${money(implied.toFixed(2))}, against pre-money + new money of ${money(v.add(m))}; the difference is rounding.`,
    );

    const rows: ModelRow[] = [];
    const extra = new Map<number, number>();
    for (const c of conversions) extra.set(c.holder, (extra.get(c.holder) ?? 0) + c.shares);
    let beforeUsed = 0n;
    let afterUsed = 0n;
    const add = (
        kind: ModelRow["kind"],
        name: string,
        holder: number | null,
        b: number,
        a: number,
    ) => {
        const bp = pctUnits(b, table.totals.fullyDiluted);
        const ap = pctUnits(a, afterFd);
        beforeUsed += bp;
        afterUsed += ap;
        rows.push({
            kind,
            name,
            holder,
            before: b,
            after: a,
            beforePct: formatPct(bp),
            afterPct: formatPct(ap),
        });
    };
    for (const h of table.holders) {
        add(
            "holder",
            h.name,
            h.holder,
            h.fullyDiluted,
            h.fullyDiluted + (extra.get(h.holder) ?? 0),
        );
        extra.delete(h.holder);
    }
    for (const [holder, count] of extra)
        add("holder", names.get(holder) ?? `Holder ${holder}`, holder, 0, count);
    add("investors", `${i.seriesName} new money`, null, 0, newMoneyShares);
    for (const p of table.pools) {
        const top = p.key === poolKey ? poolTopUp : 0;
        add("pool", `Available in ${p.name}`, null, p.available, p.available + top);
    }

    const proposals: RoundModel["proposals"] = [];
    if (poolTopUp > 0 && poolKey !== null) {
        const p = s.pools.get(poolKey);
        proposals.push({
            op: "resizePool",
            params: { pool: poolKey, size: (p?.size ?? 0) + poolTopUp, date: i.asOf },
            note: "Top up the pool once the board and stockholders approve it.",
        });
    }
    for (const c of conversions) {
        proposals.push({
            op: "convertConvertible",
            params: {
                security: c.security,
                class: i.intoClass,
                quantity: c.shares,
                pricePerShare: c.price,
                date: i.asOf,
            },
            note: i.intoClass
                ? "Review against the closing documents, then record it."
                : "Create the new series' share class first and set it as the class.",
        });
    }
    return {
        estimate: true,
        notice: ESTIMATE_NOTICE,
        asOf: i.asOf,
        seriesName: i.seriesName,
        pricePerShare: price.toFixed(dp),
        newMoneyShares,
        poolTopUp,
        pool: poolKey,
        before: { fullyDiluted: table.totals.fullyDiluted, poolAvailable: a0Count },
        after: {
            fullyDiluted: afterFd,
            poolAvailable: poolAfter,
            poolPct: formatPct(pctUnits(poolAfter, afterFd)),
            impliedPostMoney: implied.toFixed(2),
        },
        conversions,
        rows,
        remainders: {
            before: formatPct(PCT_UNITS - beforeUsed),
            after: formatPct(PCT_UNITS - afterUsed),
        },
        steps,
        proposals,
    };
}

export interface ConversionInput {
    date: string;
    roundPrice: Ratio;
    /** The capitalization every cap is divided by, or null to work it out from the ledger. */
    capitalization: number | null;
    intoClass: string | null;
    priceDecimals: number;
    currency: string;
}

export interface ConversionProposal {
    estimate: true;
    notice: string;
    conversion: ConversionRow;
    capitalization: string;
    steps: string[];
    proposal: { op: string; params: Record<string, unknown> };
}

/**
 * One convertible's conversion at a known round price: a proposal to review and record. Unless a
 * capitalization is entered, every outstanding SAFE and note is taken to convert in the same
 * financing, and a post-money SAFE's capitalization is solved from them as above.
 */
export function proposeConversion(
    s: LedgerState,
    names: Map<number, string>,
    id: string,
    i: ConversionInput,
): ConversionProposal {
    const c = s.securities.get(id);
    if (c === undefined || c.type !== "convertible")
        throw new ModelError(`${id} is not a SAFE or note on ${i.date}`);
    if (c.status !== "outstanding") throw new ModelError(`${id} is already ${c.status}`);
    if (i.roundPrice.sign <= 0) throw new ModelError("round price must be above zero");
    const money = (r: Ratio | string) => formatMoney(r, i.currency);
    const ts = [...s.securities.values()]
        .filter(
            (x): x is ConvertibleSecurity => x.type === "convertible" && x.status === "outstanding",
        )
        .map((x) => terms(x, i.date));
    const existing = int(capTable(s, i.date, names).totals.fullyDiluted);
    const override = i.capitalization === null ? null : int(i.capitalization);
    const dp = i.priceDecimals;
    if (ts.some((t) => t.sec.mfn)) {
        const reference = convertAt(ts, i.roundPrice, existing, ZERO, override);
        applyMfn(ts, i.roundPrice, (t) => override ?? (t.post ? reference.c : existing));
    }
    const pass = convertAt(ts, i.roundPrice, existing, ZERO, override);
    const x = pass.rows.find((r) => r.t.sec.id === id) as Converted;
    const steps: string[] = [];
    if (c.instrument === "note") {
        const interest = accruedInterest(c, i.date);
        steps.push(
            `Amount: principal ${money(c.principal)} + simple interest at ${c.interestRate ?? "0"}% a year from ${c.date} to ${i.date} (actual/365, truncated to cents) ${money(interest.toFixed(2))} = ${money(x.t.amount.toFixed(2))}.`,
        );
    } else steps.push(`Amount: purchase amount ${money(x.t.amount.toFixed(2))}.`);
    if (override === null && x.t.cap !== null) {
        const converting = pass.rows
            .filter((r) => r !== x)
            .map((r) => `${r.t.sec.id} ${shares(r.shares)}`);
        steps.push(
            `Taken to convert in the same financing: every outstanding SAFE and note${converting.length ? ` (${converting.join(", ")})` : ""}. The existing fully diluted shares on ${i.date} are ${shares(existing.floor())}. Enter the capitalization from the closing documents if it differs.`,
        );
    }
    steps.push(...conversionSteps(x, pass, i.roundPrice, dp, money, override !== null));
    const conversion = conversionRow(x, names, dp);
    if ((parseDecimal(conversion.price) as Ratio).sign <= 0)
        throw new ModelError("the conversion price rounds to zero; use more price decimals");
    return {
        estimate: true,
        notice: ESTIMATE_NOTICE,
        conversion,
        capitalization: (x.capBase ?? existing).toFixed(2),
        steps,
        proposal: {
            op: "convertConvertible",
            params: {
                security: c.id,
                class: i.intoClass,
                quantity: x.shares,
                pricePerShare: conversion.price,
                date: i.date,
            },
        },
    };
}
