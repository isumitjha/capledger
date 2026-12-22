import { createHash } from "node:crypto";
import { conflict } from "../errors.ts";
import type { Ctx } from "./context.ts";
import { type Kind, LedgerError, type LedgerState, replay, type Txn } from "./ledger.ts";

// Reading and appending ledger rows. Appending validates by replaying the whole ledger with the
// new row in it; the caller's database transaction rolls the row back if that fails.

interface Row {
    id: number;
    kind: Kind;
    date: string;
    data: string;
    memo: string;
    reverses: number | null;
    recorded_at: number;
    recorded_by: string;
    hash: string;
}

const GENESIS = "capledger-ledger-v1";

function digest(prev: string, r: Omit<Row, "hash">): string {
    const fields = [
        prev,
        r.id,
        r.kind,
        r.date,
        r.data,
        r.memo,
        r.reverses,
        r.recorded_at,
        r.recorded_by,
    ];
    return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

const toTxn = (r: Row): Txn => ({
    id: r.id,
    kind: r.kind,
    date: r.date,
    data: JSON.parse(r.data),
    memo: r.memo,
    reverses: r.reverses,
    recordedAt: r.recorded_at,
    recordedBy: r.recorded_by,
});

export function loadTxns(ctx: Ctx): Txn[] {
    return ctx.db.all<Row>("SELECT * FROM transactions ORDER BY id").map(toTxn);
}

export function txnById(ctx: Ctx, id: number): (Txn & { hash: string }) | null {
    const r = ctx.db.get<Row>("SELECT * FROM transactions WHERE id = $id", { id });
    return r ? { ...toTxn(r), hash: r.hash } : null;
}

/**
 * The ledger's state on `until` (or after everything when null). With `knownOn`, only rows
 * recorded by the end of that day (UTC) count: the cap table as it was known then.
 */
export function stateOf(
    ctx: Ctx,
    until: string | null,
    knownOn: string | null = null,
): LedgerState {
    let txns = loadTxns(ctx);
    if (knownOn !== null) {
        const end = Date.parse(`${knownOn}T23:59:59.999Z`);
        txns = txns.filter((t) => t.recordedAt <= end);
    }
    return replay(txns, until);
}

/**
 * Appends a transaction and checks the whole ledger still holds; throws 409 if it doesn't. An
 * import appends many with `checkNow` false and checks once at the end.
 */
export function append(
    ctx: Ctx,
    who: string,
    kind: Kind,
    date: string,
    data: object,
    memo: string,
    reverses: number | null = null,
    checkNow = true,
): Txn {
    const last = ctx.db.get<{ id: number; hash: string }>(
        "SELECT id, hash FROM transactions ORDER BY id DESC LIMIT 1",
    );
    const row: Omit<Row, "hash"> = {
        id: (last?.id ?? 0) + 1,
        kind,
        date,
        data: JSON.stringify(data),
        memo,
        reverses,
        recorded_at: ctx.now(),
        recorded_by: who,
    };
    ctx.db.run(
        `INSERT INTO transactions (id, kind, date, data, memo, reverses, recorded_at, recorded_by, hash)
         VALUES ($id, $kind, $date, $data, $memo, $reverses, $recorded_at, $recorded_by, $hash)`,
        { ...row, hash: digest(last?.hash ?? GENESIS, row) },
    );
    if (checkNow) check(ctx);
    return toTxn({ ...row, hash: "" });
}

/** Replays everything; a broken rule becomes a 409 the caller can read. */
export function check(ctx: Ctx): LedgerState {
    try {
        return replay(loadTxns(ctx));
    } catch (err) {
        if (err instanceof LedgerError) throw conflict(err.message);
        throw err;
    }
}

/** The newest row's hash and the number of rows: what an outside copy compares against. */
export interface LedgerHead {
    transactions: number;
    head: string | null;
}

export function ledgerHead(ctx: Ctx): LedgerHead {
    const row = ctx.db.get<{ n: number; head: string | null }>(
        "SELECT COUNT(*) AS n, (SELECT hash FROM transactions ORDER BY id DESC LIMIT 1) AS head FROM transactions",
    );
    return { transactions: row?.n ?? 0, head: row?.head ?? null };
}

/**
 * Recomputes the hash chain. A row changed, or removed from before the newest, breaks it. Rows
 * removed from the end leave a shorter chain that still verifies: only a head (count and newest
 * hash) kept somewhere else shows that, which is why exports, backups and the ledger page show it.
 */
export function verifyChain(ctx: Ctx): LedgerHead & { ok: boolean; brokenAt: number | null } {
    let prev = GENESIS;
    let count = 0;
    for (const r of ctx.db.all<Row>("SELECT * FROM transactions ORDER BY id")) {
        count++;
        const { hash, ...rest } = r;
        if (r.id !== count || digest(prev, rest) !== hash)
            return { ok: false, transactions: count, brokenAt: r.id, head: null };
        prev = hash;
    }
    return { ok: true, transactions: count, brokenAt: null, head: count === 0 ? null : prev };
}

/**
 * The next security ID with this prefix: CS-1, CS-2, ... IDs are never reused, not even those of
 * reversed transactions, so an ID always means one thing.
 */
export function nextSecurityId(ctx: Ctx, prefix: string): string {
    let max = 0;
    const pattern = new RegExp(`^${prefix}-(\\d+)$`);
    for (const t of loadTxns(ctx)) {
        for (const key of ["security", "newSecurity"]) {
            const m = pattern.exec(String(t.data[key] ?? ""));
            if (m) max = Math.max(max, Number(m[1]));
        }
    }
    return `${prefix}-${max + 1}`;
}

/** Whether a security ID has ever been used in the ledger, reversed transactions included. */
export function securityIdUsed(ctx: Ctx, id: string): boolean {
    return loadTxns(ctx).some((t) => t.data.security === id || t.data.newSecurity === id);
}
