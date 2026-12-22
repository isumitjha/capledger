import { groupDigits, parseDecimal, Ratio } from "./decimal.ts";
import { type Vesting, vestedOn } from "./vesting.ts";

// The ledger. Every figure capledger shows is computed by replaying these transactions in order
// of effective date (then recording order), never stored. Transactions are never edited or
// deleted: the database refuses it. A correction is a `reversal`, which takes the transaction it
// names out of every computation, on every date, as if it had never been recorded; the original
// and the reversal both stay in the ledger. Economic events (repurchases, cancellations,
// expirations) are their own kinds and take effect on their date.
//
// Every change is validated by replaying the whole ledger with it included, so a backdated
// transaction or a reversal can't break anything that comes after it.

export const KINDS = [
    "class.create",
    "class.authorize",
    "pool.create",
    "pool.resize",
    "share.issue",
    "share.transfer",
    "share.repurchase",
    "share.cancel",
    "grant.issue",
    "grant.exercise",
    "grant.cancel",
    "grant.expire",
    "convertible.issue",
    "convertible.convert",
    "convertible.cancel",
    "reversal",
] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_LABELS: Record<Kind, string> = {
    "class.create": "Share class created",
    "class.authorize": "Authorised shares changed",
    "pool.create": "Option pool created",
    "pool.resize": "Option pool resized",
    "share.issue": "Shares issued",
    "share.transfer": "Shares transferred",
    "share.repurchase": "Shares repurchased",
    "share.cancel": "Shares cancelled",
    "grant.issue": "Equity award granted",
    "grant.exercise": "Award exercised or settled",
    "grant.cancel": "Award cancelled",
    "grant.expire": "Award expired",
    "convertible.issue": "Convertible issued",
    "convertible.convert": "Convertible converted",
    "convertible.cancel": "Convertible cancelled",
    reversal: "Reversal (correction)",
};

export const GRANT_TYPES = ["ISO", "NSO", "RSU"] as const;
export type GrantType = (typeof GRANT_TYPES)[number];
export const ACCELERATION = ["none", "single", "double"] as const;
export type Acceleration = (typeof ACCELERATION)[number];

/** A transaction as stored. `data` holds the kind's fields; see the D* types below. */
export interface Txn {
    id: number;
    kind: Kind;
    date: string;
    data: Record<string, unknown>;
    memo: string;
    reverses: number | null;
    recordedAt: number;
    recordedBy: string;
}

export interface DClass {
    class: string;
    name: string;
    classKind: "common" | "preferred";
    prefix: string;
    authorized: number;
    parValue: string | null;
    originalIssuePrice: string | null;
    liquidationMultiple: string | null;
    participating: boolean;
    participationCap: string | null;
    conversionRatio: string;
    seniority: number;
}
export interface DAuthorize {
    class: string;
    authorized: number;
}
export interface DPool {
    pool: string;
    name: string;
    class: string;
    size: number;
}
export interface DResize {
    pool: string;
    size: number;
}
export interface DIssue {
    security: string;
    holder: number;
    class: string;
    quantity: number;
    pricePerShare: string;
    vesting: Vesting | null;
}
export interface DTransfer {
    security: string;
    quantity: number;
    to: number;
    newSecurity: string;
    pricePerShare: string | null;
}
export interface DQuantity {
    security: string;
    quantity: number;
    pricePerShare?: string | null;
    /** Cancellations and repurchases: the holder stopped vesting on this date (termination). */
    stopsVesting?: boolean;
}
export interface DGrant {
    security: string;
    holder: number;
    pool: string;
    quantity: number;
    grantType: GrantType;
    exercisePrice: string;
    vesting: Vesting | null;
    expires: string | null;
    earlyExercise: boolean;
    acceleration: Acceleration;
}
export interface DExercise {
    security: string;
    quantity: number;
    newSecurity: string | null;
    /** Imports only: the exercised shares are already in the ledger as their own issuance. */
    sharesElsewhere?: boolean;
}
export interface DConvertible {
    security: string;
    holder: number;
    instrument: "safe" | "note";
    principal: string;
    cap: string | null;
    discount: string | null;
    mfn: boolean;
    postMoney: boolean;
    interestRate: string | null;
    maturity: string | null;
}
export interface DConvert {
    security: string;
    class: string;
    quantity: number;
    pricePerShare: string;
    newSecurity: string;
}
export interface DReversal {
    reverses: number;
    reason: string;
}

/** One change to a security's or pool's outstanding amount, for "show the calculation". */
export interface Entry {
    txn: number;
    date: string;
    kind: Kind;
    delta: number;
    note: string;
}

export interface ClassState extends Omit<DClass, "class"> {
    key: string;
    created: string;
    /** Shares of this class outstanding. */
    outstanding: number;
    history: { txn: number; date: string; authorized: number }[];
}

export interface PoolState {
    key: string;
    name: string;
    class: string;
    size: number;
    created: string;
    /** Every award ever granted from the pool, exercised or not. */
    granted: number;
    /** Cancelled and expired awards, which return to the pool. */
    returned: number;
    exercised: number;
    history: Entry[];
}

interface SecurityBase {
    id: string;
    holder: number;
    date: string;
    txn: number;
    history: Entry[];
}

export interface ShareSecurity extends SecurityBase {
    type: "share";
    class: string;
    quantity: number;
    outstanding: number;
    pricePerShare: string;
    vesting: Vesting | null;
    /** The award exercised, the convertible converted or the certificate transferred from. */
    from: string | null;
    transferred: number;
    repurchased: number;
    cancelled: number;
    /** The date vesting stopped (termination), or null while it continues. */
    vestingEnded: string | null;
}

export interface GrantSecurity extends SecurityBase {
    type: "grant";
    pool: string;
    class: string;
    grantType: GrantType;
    quantity: number;
    exercisePrice: string;
    vesting: Vesting | null;
    expires: string | null;
    earlyExercise: boolean;
    acceleration: Acceleration;
    exercised: number;
    cancelled: number;
    expired: number;
    /** Early-exercised shares the company took back (repurchased or cancelled). */
    repurchased: number;
    outstanding: number;
    /** The date vesting stopped (termination), or null while it continues. */
    vestingEnded: string | null;
}

export interface ConvertibleSecurity extends SecurityBase {
    type: "convertible";
    instrument: "safe" | "note";
    principal: string;
    cap: string | null;
    discount: string | null;
    mfn: boolean;
    postMoney: boolean;
    interestRate: string | null;
    maturity: string | null;
    status: "outstanding" | "converted" | "cancelled";
    convertedInto: string | null;
}

export type Security = ShareSecurity | GrantSecurity | ConvertibleSecurity;

export interface LedgerState {
    classes: Map<string, ClassState>;
    pools: Map<string, PoolState>;
    securities: Map<string, Security>;
    /** Transactions applied, in order. */
    applied: number[];
    /** Transactions taken out by a reversal: target id to reversal id. */
    reversed: Map<number, number>;
}

/** A transaction that would break the ledger. `txn` is the one where it broke. */
export class LedgerError extends Error {
    readonly txn: number | null;

    constructor(message: string, txn: number | null = null) {
        super(message);
        this.txn = txn;
    }
}

const n = (x: number) => groupDigits(String(x));

/** Effective order: by date, then by recording order. */
export const byEffective = (a: Txn, b: Txn) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id;

/** The transactions that count: no reversals and nothing a reversal took out. */
export function effective(txns: Txn[]): { list: Txn[]; reversed: Map<number, number> } {
    const reversed = new Map<number, number>();
    for (const t of txns)
        if (t.kind === "reversal" && t.reverses !== null) reversed.set(t.reverses, t.id);
    const list = txns.filter((t) => t.kind !== "reversal" && !reversed.has(t.id)).sort(byEffective);
    return { list, reversed };
}

/**
 * The ledger's state after every transaction effective on or before `until` (all of them when
 * null). Throws LedgerError at the first transaction that breaks a rule.
 */
export function replay(txns: Txn[], until: string | null = null): LedgerState {
    const { list, reversed } = effective(txns);
    const state: LedgerState = {
        classes: new Map(),
        pools: new Map(),
        securities: new Map(),
        applied: [],
        reversed,
    };
    for (const t of list) {
        if (until !== null && t.date > until) break;
        try {
            apply(state, t);
        } catch (err) {
            if (err instanceof LedgerError && err.txn === null) {
                throw new LedgerError(
                    `transaction ${t.id} (${t.kind} on ${t.date}): ${err.message}`,
                    t.id,
                );
            }
            throw err;
        }
        state.applied.push(t.id);
    }
    return state;
}

function fail(message: string): never {
    throw new LedgerError(message);
}

function cls(s: LedgerState, key: string): ClassState {
    return s.classes.get(key) ?? fail(`share class ${key} does not exist yet`);
}

function pool(s: LedgerState, key: string): PoolState {
    return s.pools.get(key) ?? fail(`option pool ${key} does not exist yet`);
}

function security<T extends Security["type"]>(
    s: LedgerState,
    id: string,
    type: T,
): Extract<Security, { type: T }> {
    const sec = s.securities.get(id) ?? fail(`security ${id} does not exist yet`);
    if (sec.type !== type)
        fail(`${id} is not ${type === "grant" ? "an equity award" : `a ${type}`}`);
    return sec as Extract<Security, { type: T }>;
}

function fresh(s: LedgerState, id: string): void {
    if (s.securities.has(id)) fail(`security ID ${id} is already used`);
}

function positive(q: number, what = "quantity"): void {
    if (!Number.isSafeInteger(q) || q <= 0) fail(`${what} must be a whole number above zero`);
}

/** Shares a class has committed: outstanding, plus what its pools still hold in reserve. */
export function committed(s: LedgerState, key: string): { outstanding: number; reserved: number } {
    let reserved = 0;
    for (const p of s.pools.values()) if (p.class === key) reserved += p.size - p.exercised;
    return { outstanding: cls(s, key).outstanding, reserved };
}

/** Issued shares plus pool reserves may never exceed what the class has authorised. */
function checkAuthorised(s: LedgerState, key: string): void {
    const c = cls(s, key);
    const { outstanding, reserved } = committed(s, key);
    if (outstanding + reserved > c.authorized)
        fail(
            `${c.name} would need ${n(outstanding + reserved)} shares (${n(outstanding)} outstanding + ${n(reserved)} reserved for option pools) but only ${n(c.authorized)} are authorised`,
        );
}

const available = (p: PoolState) => p.size - p.granted + p.returned;

const until = (ended: string | null, date: string) =>
    ended !== null && ended < date ? ended : date;

/**
 * An award's vested quantity on `date`: vesting stops on the date it ended (termination), and
 * never exceeds what was not cancelled, expired or taken back.
 */
export function grantVested(g: GrantSecurity, date: string): number {
    const vested = vestedOn(g.quantity, g.vesting, until(g.vestingEnded, date), g.date);
    return Math.min(vested, g.quantity - g.cancelled - g.expired - g.repurchased);
}

/** Restricted shares vested on `date`, by the same rules. */
export function shareVested(sec: ShareSecurity, date: string): number {
    const vested = vestedOn(sec.quantity, sec.vesting, until(sec.vestingEnded, date), sec.date);
    return Math.min(vested, sec.quantity - sec.repurchased - sec.cancelled);
}

/** Awards of a grant that have vested and are not yet exercised, on `date`. */
export function vestedUnexercised(g: GrantSecurity, date: string): number {
    return Math.max(0, Math.min(grantVested(g, date) - g.exercised, g.outstanding));
}

function entry(t: Txn, delta: number, note: string): Entry {
    return { txn: t.id, date: t.date, kind: t.kind, delta, note };
}

function apply(s: LedgerState, t: Txn): void {
    switch (t.kind) {
        case "class.create": {
            const d = t.data as unknown as DClass;
            if (s.classes.has(d.class)) fail(`share class ${d.class} already exists`);
            if (!Number.isSafeInteger(d.authorized) || d.authorized < 0)
                fail("authorised shares must be a whole number");
            const ratio = parseDecimal(d.conversionRatio);
            if (ratio === null || ratio.sign <= 0 || ratio.cmp(Ratio.of(1000)) > 0)
                fail("the conversion ratio must be above 0 and at most 1000");
            const { class: key, ...rest } = d;
            s.classes.set(key, {
                ...rest,
                key,
                created: t.date,
                outstanding: 0,
                history: [{ txn: t.id, date: t.date, authorized: d.authorized }],
            });
            return;
        }
        case "class.authorize": {
            const d = t.data as unknown as DAuthorize;
            const c = cls(s, d.class);
            if (!Number.isSafeInteger(d.authorized) || d.authorized < 0)
                fail("authorised shares must be a whole number");
            c.authorized = d.authorized;
            c.history.push({ txn: t.id, date: t.date, authorized: d.authorized });
            checkAuthorised(s, d.class);
            return;
        }
        case "pool.create": {
            const d = t.data as unknown as DPool;
            if (s.pools.has(d.pool)) fail(`option pool ${d.pool} already exists`);
            cls(s, d.class);
            if (!Number.isSafeInteger(d.size) || d.size < 0)
                fail("pool size must be a whole number");
            s.pools.set(d.pool, {
                key: d.pool,
                name: d.name,
                class: d.class,
                size: d.size,
                created: t.date,
                granted: 0,
                returned: 0,
                exercised: 0,
                history: [entry(t, d.size, "pool created")],
            });
            checkAuthorised(s, d.class);
            return;
        }
        case "pool.resize": {
            const d = t.data as unknown as DResize;
            const p = pool(s, d.pool);
            if (!Number.isSafeInteger(d.size) || d.size < 0)
                fail("pool size must be a whole number");
            const inUse = p.granted - p.returned;
            if (d.size < inUse)
                fail(
                    `${p.name} can't shrink to ${n(d.size)}: ${n(inUse)} are granted or exercised from it`,
                );
            p.history.push(entry(t, d.size - p.size, `pool resized to ${n(d.size)}`));
            p.size = d.size;
            checkAuthorised(s, p.class);
            return;
        }
        case "share.issue": {
            const d = t.data as unknown as DIssue;
            const c = cls(s, d.class);
            fresh(s, d.security);
            positive(d.quantity);
            s.securities.set(d.security, {
                type: "share",
                id: d.security,
                holder: d.holder,
                date: t.date,
                txn: t.id,
                class: d.class,
                quantity: d.quantity,
                outstanding: d.quantity,
                pricePerShare: d.pricePerShare,
                vesting: d.vesting,
                from: null,
                transferred: 0,
                repurchased: 0,
                cancelled: 0,
                vestingEnded: null,
                history: [entry(t, d.quantity, "issued")],
            });
            c.outstanding += d.quantity;
            checkAuthorised(s, d.class);
            return;
        }
        case "share.transfer": {
            const d = t.data as unknown as DTransfer;
            const from = security(s, d.security, "share");
            positive(d.quantity);
            if (d.quantity > from.outstanding)
                fail(
                    `${d.security} holds ${n(from.outstanding)} shares; can't transfer ${n(d.quantity)}`,
                );
            fresh(s, d.newSecurity);
            from.outstanding -= d.quantity;
            from.transferred += d.quantity;
            from.history.push(entry(t, -d.quantity, `transferred to ${d.newSecurity}`));
            s.securities.set(d.newSecurity, {
                type: "share",
                id: d.newSecurity,
                holder: d.to,
                date: t.date,
                txn: t.id,
                class: from.class,
                quantity: d.quantity,
                outstanding: d.quantity,
                pricePerShare: d.pricePerShare ?? from.pricePerShare,
                vesting: null,
                from: from.id,
                transferred: 0,
                repurchased: 0,
                cancelled: 0,
                vestingEnded: null,
                history: [entry(t, d.quantity, `transferred from ${from.id}`)],
            });
            return;
        }
        case "share.repurchase":
        case "share.cancel": {
            const d = t.data as unknown as DQuantity;
            const sec = security(s, d.security, "share");
            positive(d.quantity);
            if (d.quantity > sec.outstanding)
                fail(
                    `${d.security} holds ${n(sec.outstanding)} shares; can't take back ${n(d.quantity)}`,
                );
            sec.outstanding -= d.quantity;
            if (t.kind === "share.repurchase") sec.repurchased += d.quantity;
            else sec.cancelled += d.quantity;
            const fromGrant = sec.from === null ? undefined : s.securities.get(sec.from);
            const earlyGrant =
                fromGrant?.type === "grant" && fromGrant.earlyExercise ? fromGrant : null;
            if (earlyGrant) earlyGrant.repurchased += d.quantity;
            if (d.stopsVesting !== false) {
                sec.vestingEnded ??= t.date;
                if (earlyGrant) earlyGrant.vestingEnded ??= t.date;
            }
            sec.history.push(
                entry(t, -d.quantity, t.kind === "share.repurchase" ? "repurchased" : "cancelled"),
            );
            cls(s, sec.class).outstanding -= d.quantity;
            return;
        }
        case "grant.issue": {
            const d = t.data as unknown as DGrant;
            const p = pool(s, d.pool);
            fresh(s, d.security);
            positive(d.quantity);
            if (d.quantity > available(p))
                fail(`${p.name} has ${n(available(p))} available; can't grant ${n(d.quantity)}`);
            p.granted += d.quantity;
            p.history.push(entry(t, -d.quantity, `granted as ${d.security}`));
            s.securities.set(d.security, {
                type: "grant",
                id: d.security,
                holder: d.holder,
                date: t.date,
                txn: t.id,
                pool: d.pool,
                class: p.class,
                grantType: d.grantType,
                quantity: d.quantity,
                exercisePrice: d.exercisePrice,
                vesting: d.vesting,
                expires: d.expires,
                earlyExercise: d.earlyExercise,
                acceleration: d.acceleration,
                exercised: 0,
                cancelled: 0,
                expired: 0,
                repurchased: 0,
                outstanding: d.quantity,
                vestingEnded: null,
                history: [entry(t, d.quantity, "granted")],
            });
            return;
        }
        case "grant.exercise": {
            const d = t.data as unknown as DExercise;
            const g = security(s, d.security, "grant");
            positive(d.quantity);
            if (d.quantity > g.outstanding)
                fail(
                    `${g.id} has ${n(g.outstanding)} outstanding; can't exercise ${n(d.quantity)}`,
                );
            if (!d.sharesElsewhere) {
                if (g.expires !== null && t.date > g.expires)
                    fail(`${g.id} expired on ${g.expires}`);
                const vested = vestedUnexercised(g, t.date);
                if (!g.earlyExercise && d.quantity > vested)
                    fail(
                        `${g.id} has ${n(vested)} vested and unexercised on ${t.date}; can't exercise ${n(d.quantity)} (early exercise is not allowed for this award)`,
                    );
            }
            const p = pool(s, g.pool);
            g.exercised += d.quantity;
            g.outstanding -= d.quantity;
            p.exercised += d.quantity;
            if (d.sharesElsewhere || d.newSecurity === null) {
                g.history.push(entry(t, -d.quantity, "exercised (shares recorded separately)"));
                return;
            }
            fresh(s, d.newSecurity);
            g.history.push(entry(t, -d.quantity, `exercised into ${d.newSecurity}`));
            s.securities.set(d.newSecurity, {
                type: "share",
                id: d.newSecurity,
                holder: g.holder,
                date: t.date,
                txn: t.id,
                class: g.class,
                quantity: d.quantity,
                outstanding: d.quantity,
                pricePerShare: g.exercisePrice,
                vesting: null,
                from: g.id,
                transferred: 0,
                repurchased: 0,
                cancelled: 0,
                vestingEnded: null,
                history: [entry(t, d.quantity, `issued on exercise of ${g.id}`)],
            });
            cls(s, g.class).outstanding += d.quantity;
            checkAuthorised(s, g.class);
            return;
        }
        case "grant.cancel":
        case "grant.expire": {
            const d = t.data as unknown as DQuantity;
            const g = security(s, d.security, "grant");
            positive(d.quantity);
            if (d.quantity > g.outstanding)
                fail(`${g.id} has ${n(g.outstanding)} outstanding; can't remove ${n(d.quantity)}`);
            g.outstanding -= d.quantity;
            if (t.kind === "grant.cancel") {
                g.cancelled += d.quantity;
                if (d.stopsVesting !== false) g.vestingEnded ??= t.date;
            } else g.expired += d.quantity;
            const word = t.kind === "grant.cancel" ? "cancelled" : "expired";
            g.history.push(entry(t, -d.quantity, word));
            const p = pool(s, g.pool);
            p.returned += d.quantity;
            p.history.push(entry(t, d.quantity, `returned: ${g.id} ${word}`));
            return;
        }
        case "convertible.issue": {
            const d = t.data as unknown as DConvertible;
            fresh(s, d.security);
            const principal = parseDecimal(d.principal);
            if (principal === null || principal.sign <= 0) fail("principal must be above zero");
            const { security: id, ...rest } = d;
            s.securities.set(id, {
                type: "convertible",
                id,
                date: t.date,
                txn: t.id,
                ...rest,
                status: "outstanding",
                convertedInto: null,
                history: [entry(t, 0, `issued for ${d.principal}`)],
            });
            return;
        }
        case "convertible.convert": {
            const d = t.data as unknown as DConvert;
            const cv = security(s, d.security, "convertible");
            if (cv.status !== "outstanding") fail(`${cv.id} is already ${cv.status}`);
            const c = cls(s, d.class);
            positive(d.quantity);
            fresh(s, d.newSecurity);
            cv.status = "converted";
            cv.convertedInto = d.newSecurity;
            cv.history.push(
                entry(t, 0, `converted into ${n(d.quantity)} ${c.name} shares (${d.newSecurity})`),
            );
            s.securities.set(d.newSecurity, {
                type: "share",
                id: d.newSecurity,
                holder: cv.holder,
                date: t.date,
                txn: t.id,
                class: d.class,
                quantity: d.quantity,
                outstanding: d.quantity,
                pricePerShare: d.pricePerShare,
                vesting: null,
                from: cv.id,
                transferred: 0,
                repurchased: 0,
                cancelled: 0,
                vestingEnded: null,
                history: [entry(t, d.quantity, `issued on conversion of ${cv.id}`)],
            });
            c.outstanding += d.quantity;
            checkAuthorised(s, d.class);
            return;
        }
        case "convertible.cancel": {
            const d = t.data as unknown as { security: string };
            const cv = security(s, d.security, "convertible");
            if (cv.status !== "outstanding") fail(`${cv.id} is already ${cv.status}`);
            cv.status = "cancelled";
            cv.history.push(entry(t, 0, "cancelled"));
            return;
        }
        case "reversal":
            return;
    }
}

/** Every security ID a transaction creates or touches, and the holders it names. */
export function touches(t: Txn): { securities: string[]; holders: number[] } {
    const d = t.data;
    const securities = [d.security, d.newSecurity].filter(
        (x): x is string => typeof x === "string",
    );
    const holders = [d.holder, d.to].filter((x): x is number => typeof x === "number");
    return { securities, holders };
}

/** The holder a security belongs to, for every security a transaction touches. */
export function holdersOf(t: Txn, s: LedgerState): Set<number> {
    const { securities, holders } = touches(t);
    const out = new Set(holders);
    for (const id of securities) {
        const sec = s.securities.get(id);
        if (sec) out.add(sec.holder);
    }
    return out;
}
