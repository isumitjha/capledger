import { badRequest, notFound } from "../errors.ts";
import { SLUG, slugify } from "../text.ts";
import {
    actor,
    type Ctx,
    date,
    dateOr,
    decimal,
    iso,
    line,
    type P,
    percent,
    text,
    type Viewer,
} from "./context.ts";
import {
    type Acceleration,
    type DClass,
    type DConvertible,
    type DExercise,
    type DGrant,
    type DIssue,
    type DTransfer,
    type GrantType,
    KIND_LABELS,
    KINDS,
    type Kind,
    type Txn,
} from "./ledger.ts";
import {
    append,
    check,
    loadTxns,
    nextSecurityId,
    securityIdUsed,
    stateOf,
    txnById,
    verifyChain,
} from "./records.ts";
import { type Frequency, type Vesting, type VestRounding, vestingProblem } from "./vesting.ts";

export interface TxnJson {
    id: number;
    kind: Kind;
    label: string;
    date: string;
    data: Record<string, unknown>;
    memo: string;
    reverses: number | null;
    reversedBy: number | null;
    recordedAt: string | null;
    recordedBy: string;
    documents: number;
}

export function txnJson(ctx: Ctx, t: Txn, reversedBy: number | null): TxnJson {
    const docs = ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE transaction_id = $id",
        {
            id: t.id,
        },
    );
    return {
        id: t.id,
        kind: t.kind,
        label: KIND_LABELS[t.kind],
        date: t.date,
        data: t.data,
        memo: t.memo,
        reverses: t.reverses,
        reversedBy,
        recordedAt: iso(t.recordedAt),
        recordedBy: t.recordedBy,
        documents: docs?.n ?? 0,
    };
}

function reversedBy(ctx: Ctx, id: number): number | null {
    return (
        ctx.db.get<{ id: number }>("SELECT id FROM transactions WHERE reverses = $id", { id })
            ?.id ?? null
    );
}

const memo = (p: P) => text(p.memo, "memo", 2000);

function record(ctx: Ctx, v: Viewer, kind: Kind, p: P, data: object): { transaction: TxnJson } {
    const t = append(ctx, actor(v), kind, date(p.date), data, memo(p));
    return { transaction: txnJson(ctx, t, null) };
}

function holderId(ctx: Ctx, value: unknown, field = "holder"): number {
    const id = Number(value);
    if (!ctx.db.get("SELECT 1 FROM holders WHERE id = $id", { id }))
        throw badRequest(`${field}: there is no holder ${String(value)}`);
    return id;
}

/** A security ID for something new: the one given, if unused, or the next free one. */
function newId(ctx: Ctx, given: unknown, prefix: string): string {
    if (given === undefined) return nextSecurityId(ctx, prefix);
    const id = String(given).trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.-]{0,39}$/.test(id))
        throw badRequest("security IDs use letters, digits, dots and hyphens, such as CS-12");
    if (securityIdUsed(ctx, id))
        throw badRequest(`security ID ${id} is already used in the ledger`);
    return id;
}

const key = (value: unknown, name: string, field: string) => {
    const k = value === undefined ? slugify(name, field) : String(value).trim().toLowerCase();
    if (!SLUG.test(k)) throw badRequest(`${field} must be lower-case letters, digits and hyphens`);
    return k;
};

const existingKey = (value: unknown) =>
    String(value ?? "")
        .trim()
        .toLowerCase();

function vesting(p: P, effective: string): Vesting | null {
    const any = [
        "vestingStart",
        "vestingMonths",
        "cliffMonths",
        "vestingFrequency",
        "vestingRounding",
    ].some((k) => p[k] !== undefined);
    if (!any) return null;
    if (p.vestingMonths === undefined)
        throw badRequest("vestingMonths is required for a vesting schedule");
    const v: Vesting = {
        start: p.vestingStart === undefined ? effective : date(p.vestingStart, "vestingStart"),
        months: Number(p.vestingMonths),
        cliffMonths: Number(p.cliffMonths ?? 0),
        frequency: (p.vestingFrequency ?? "monthly") as Frequency,
        rounding: (p.vestingRounding ?? "down") as VestRounding,
    };
    const problem = vestingProblem(v);
    if (problem) throw badRequest(problem);
    return v;
}

const optDecimal = (value: unknown, field: string) =>
    value === undefined ? null : decimal(value, field);

export function createClass(ctx: Ctx, v: Viewer, p: P) {
    const name = line(p.name, "name", 1, 120);
    const kind = p.kind as "common" | "preferred";
    const prefix =
        p.prefix === undefined
            ? kind === "common"
                ? "CS"
                : "PS"
            : String(p.prefix).trim().toUpperCase();
    if (!/^[A-Z]{1,6}$/.test(prefix))
        throw badRequest("prefix must be one to six letters, such as PA");
    if (["OPT", "RSU", "SAFE", "NOTE"].includes(prefix))
        throw badRequest(`${prefix} is used for awards and convertibles`);
    const preferred = kind === "preferred";
    if (!preferred) {
        for (const f of [
            "originalIssuePrice",
            "liquidationMultiple",
            "participating",
            "participationCap",
        ])
            if (p[f] !== undefined) throw badRequest(`${f} applies to preferred classes only`);
    }
    const data: DClass = {
        class: key(p.class, name, "class"),
        name,
        classKind: kind,
        prefix,
        authorized: Number(p.authorized),
        parValue: optDecimal(p.parValue, "parValue"),
        originalIssuePrice: optDecimal(p.originalIssuePrice, "originalIssuePrice"),
        liquidationMultiple: preferred
            ? (optDecimal(p.liquidationMultiple, "liquidationMultiple") ?? "1")
            : null,
        participating: p.participating === true,
        participationCap: optDecimal(p.participationCap, "participationCap"),
        conversionRatio:
            p.conversionRatio === undefined
                ? "1"
                : decimal(p.conversionRatio, "conversionRatio", { positive: true }),
        seniority: Number(p.seniority ?? 0),
    };
    return record(ctx, v, "class.create", p, data);
}

export function authorizeShares(ctx: Ctx, v: Viewer, p: P) {
    return record(ctx, v, "class.authorize", p, {
        class: existingKey(p.class),
        authorized: Number(p.authorized),
    });
}

export function createPool(ctx: Ctx, v: Viewer, p: P) {
    const name = line(p.name, "name", 1, 120);
    return record(ctx, v, "pool.create", p, {
        pool: key(p.pool, name, "pool"),
        name,
        class: existingKey(p.class),
        size: Number(p.size),
    });
}

export function resizePool(ctx: Ctx, v: Viewer, p: P) {
    return record(ctx, v, "pool.resize", p, { pool: existingKey(p.pool), size: Number(p.size) });
}

function classPrefix(ctx: Ctx, cls: string): string {
    const c = stateOf(ctx, null).classes.get(cls);
    if (!c) throw badRequest(`there is no share class ${cls}`);
    return c.prefix;
}

export function issueShares(ctx: Ctx, v: Viewer, p: P) {
    const cls = existingKey(p.class);
    const data: DIssue = {
        security: newId(ctx, p.security, classPrefix(ctx, cls)),
        holder: holderId(ctx, p.holder),
        class: cls,
        quantity: Number(p.quantity),
        pricePerShare: decimal(p.pricePerShare, "pricePerShare"),
        vesting: vesting(p, date(p.date)),
    };
    return record(ctx, v, "share.issue", p, data);
}

function heldSecurity(ctx: Ctx, id: string) {
    const sec = stateOf(ctx, null).securities.get(id);
    if (!sec) throw notFound(`there is no security ${id}`);
    return sec;
}

export function transferShares(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type !== "share") throw badRequest(`${sec.id} is not a share certificate`);
    const data: DTransfer = {
        security: sec.id,
        quantity: Number(p.quantity),
        to: holderId(ctx, p.to, "to"),
        newSecurity: newId(ctx, p.newSecurity, classPrefix(ctx, sec.class)),
        pricePerShare: optDecimal(p.pricePerShare, "pricePerShare"),
    };
    return record(ctx, v, "share.transfer", p, data);
}

export function repurchaseShares(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type !== "share") throw badRequest(`${sec.id} is not a share certificate`);
    return record(ctx, v, "share.repurchase", p, {
        security: sec.id,
        quantity: Number(p.quantity),
        pricePerShare: decimal(p.pricePerShare, "pricePerShare"),
        stopsVesting: p.stopsVesting !== false,
    });
}

export function cancelSecurity(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type === "convertible") {
        if (p.quantity !== undefined || p.stopsVesting !== undefined)
            throw badRequest(
                "a SAFE or note is cancelled whole: leave out quantity and stopsVesting",
            );
        return record(ctx, v, "convertible.cancel", p, { security: sec.id });
    }
    if (p.quantity === undefined) throw badRequest("quantity is required");
    return record(ctx, v, sec.type === "share" ? "share.cancel" : "grant.cancel", p, {
        security: sec.id,
        quantity: Number(p.quantity),
        stopsVesting: p.stopsVesting !== false,
    });
}

export function grantAward(ctx: Ctx, v: Viewer, p: P) {
    const type = p.type as GrantType;
    const rsu = type === "RSU";
    if (rsu && p.exercisePrice !== undefined) throw badRequest("RSUs have no exercise price");
    if (!rsu && p.exercisePrice === undefined)
        throw badRequest("exercisePrice is required for options");
    if (rsu && p.earlyExercise === true) throw badRequest("RSUs can't be exercised early");
    const data: DGrant = {
        security: newId(ctx, p.security, rsu ? "RSU" : "OPT"),
        holder: holderId(ctx, p.holder),
        pool: existingKey(p.pool),
        quantity: Number(p.quantity),
        grantType: type,
        exercisePrice: rsu ? "0" : decimal(p.exercisePrice, "exercisePrice"),
        vesting: vesting(p, date(p.date)),
        expires: p.expires === undefined ? null : date(p.expires, "expires"),
        earlyExercise: p.earlyExercise === true,
        acceleration: (p.acceleration ?? "none") as Acceleration,
    };
    if (data.expires !== null && data.expires < date(p.date))
        throw badRequest("expires is before the grant date");
    return record(ctx, v, "grant.issue", p, data);
}

export function exerciseAward(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type !== "grant") throw badRequest(`${sec.id} is not an option or RSU award`);
    const data: DExercise = {
        security: sec.id,
        quantity: Number(p.quantity),
        newSecurity: newId(ctx, p.newSecurity, classPrefix(ctx, sec.class)),
    };
    return record(ctx, v, "grant.exercise", p, data);
}

export function expireAward(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type !== "grant") throw badRequest(`${sec.id} is not an option or RSU award`);
    return record(ctx, v, "grant.expire", p, { security: sec.id, quantity: Number(p.quantity) });
}

export function issueConvertible(ctx: Ctx, v: Viewer, p: P) {
    const instrument = p.instrument as "safe" | "note";
    const note = instrument === "note";
    if (!note && (p.interestRate !== undefined || p.maturity !== undefined))
        throw badRequest("interestRate and maturity apply to notes only");
    if (note && p.postMoney !== undefined) throw badRequest("postMoney applies to SAFEs only");
    const discount = p.discount === undefined ? null : percent(p.discount, "discount");
    if (discount === "100") throw badRequest("discount must be below 100");
    const data: DConvertible = {
        security: newId(ctx, p.security, note ? "NOTE" : "SAFE"),
        holder: holderId(ctx, p.holder),
        instrument,
        principal: decimal(p.principal, "principal", { positive: true, maxDp: 2 }),
        cap: p.cap === undefined ? null : decimal(p.cap, "cap", { positive: true, maxDp: 2 }),
        discount: discount === "0" ? null : discount,
        mfn: p.mfn === true,
        postMoney: !note && p.postMoney !== false,
        interestRate: p.interestRate === undefined ? null : percent(p.interestRate, "interestRate"),
        maturity: p.maturity === undefined ? null : date(p.maturity, "maturity"),
    };
    return record(ctx, v, "convertible.issue", p, data);
}

export function convertConvertible(ctx: Ctx, v: Viewer, p: P) {
    const sec = heldSecurity(ctx, String(p.security));
    if (sec.type !== "convertible") throw badRequest(`${sec.id} is not a SAFE or note`);
    const cls = existingKey(p.class);
    return record(ctx, v, "convertible.convert", p, {
        security: sec.id,
        class: cls,
        quantity: Number(p.quantity),
        pricePerShare: decimal(p.pricePerShare, "pricePerShare", { positive: true }),
        newSecurity: newId(ctx, p.newSecurity, classPrefix(ctx, cls)),
    });
}

export function reverseTransaction(ctx: Ctx, v: Viewer, p: P) {
    const id = Number(p.transaction);
    const target = txnById(ctx, id);
    if (target === null) throw notFound(`there is no transaction ${id}`);
    if (target.kind === "reversal")
        throw badRequest("a reversal can't be reversed; record the transaction again");
    const by = reversedBy(ctx, id);
    if (by !== null) throw badRequest(`transaction ${id} is already reversed by ${by}`);
    const reason = text(p.reason, "reason", 2000);
    if (reason === "") throw badRequest("reason is required");
    const t = append(
        ctx,
        actor(v),
        "reversal",
        dateOr(ctx, p.date, "date"),
        { reverses: id, reason },
        "",
        id,
    );
    return { transaction: txnJson(ctx, t, null) };
}

export function listTransactions(ctx: Ctx, _v: Viewer, p: P) {
    if (p.kind !== undefined && !KINDS.includes(p.kind as Kind))
        throw badRequest(`kind must be one of ${KINDS.join(", ")}`);
    const security = p.security === undefined ? null : String(p.security).toUpperCase();
    const all = loadTxns(ctx);
    const by = new Map<number, number>();
    for (const t of all) if (t.reverses !== null) by.set(t.reverses, t.id);
    const matches = all
        .filter((t) => p.kind === undefined || t.kind === p.kind)
        .filter(
            (t) =>
                security === null ||
                t.data.security === security ||
                t.data.newSecurity === security,
        )
        .reverse();
    const offset = Number(p.offset ?? 0);
    const limit = Number(p.limit ?? 100);
    return {
        total: matches.length,
        transactions: matches
            .slice(offset, offset + limit)
            .map((t) => txnJson(ctx, t, by.get(t.id) ?? null)),
    };
}

export function getTransaction(ctx: Ctx, _v: Viewer, p: P) {
    const t = txnById(ctx, Number(p.transaction));
    if (t === null) throw notFound(`there is no transaction ${String(p.transaction)}`);
    return { transaction: { ...txnJson(ctx, t, reversedBy(ctx, t.id)), hash: t.hash } };
}

export function verifyLedger(ctx: Ctx) {
    const chain = verifyChain(ctx);
    let rules: string | null = null;
    try {
        check(ctx);
    } catch (err) {
        rules = (err as Error).message;
    }
    return { ...chain, rulesOk: rules === null, problem: rules };
}
