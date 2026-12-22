import { badRequest, notFound } from "../errors.ts";
import { normalizeEmail } from "../text.ts";
import { type Ctx, iso, line, type P } from "./context.ts";

export interface Company {
    name: string;
    currency: string;
    holdersSeeTotals: boolean;
}

export function company(ctx: Ctx): Company {
    const row = ctx.db.get<{ name: string; currency: string; holders_see_totals: number }>(
        "SELECT name, currency, holders_see_totals FROM company WHERE id = 1",
    );
    return row
        ? { name: row.name, currency: row.currency, holdersSeeTotals: row.holders_see_totals === 1 }
        : { name: "Company", currency: "USD", holdersSeeTotals: false };
}

export function getCompany(ctx: Ctx) {
    return { company: company(ctx) };
}

export function updateCompany(ctx: Ctx, _v: unknown, p: P) {
    const c = company(ctx);
    const name = p.name === undefined ? c.name : line(p.name, "name", 1, 200);
    const currency = p.currency === undefined ? c.currency : String(p.currency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency))
        throw badRequest("currency must be a three-letter code such as USD");
    const totals =
        p.holdersSeeTotals === undefined ? c.holdersSeeTotals : p.holdersSeeTotals === true;
    ctx.db.run(
        `INSERT INTO company (id, name, currency, holders_see_totals, updated_at) VALUES (1, $n, $c, $t, $now)
         ON CONFLICT (id) DO UPDATE SET name = $n, currency = $c, holders_see_totals = $t, updated_at = $now`,
        { n: name, c: currency, t: totals ? 1 : 0, now: ctx.now() },
    );
    return { company: company(ctx) };
}

interface HolderRow {
    id: number;
    name: string;
    email: string | null;
    kind: "individual" | "entity";
    source: string;
    external_id: string | null;
    created_at: number;
}

export const holderJson = (h: HolderRow) => ({
    id: h.id,
    name: h.name,
    email: h.email,
    kind: h.kind,
    source: h.source,
    createdAt: iso(h.created_at),
});

export function holderNames(ctx: Ctx): Map<number, string> {
    return new Map(
        ctx.db
            .all<{ id: number; name: string }>("SELECT id, name FROM holders")
            .map((h) => [h.id, h.name]),
    );
}

export function holderRow(ctx: Ctx, id: number): HolderRow {
    return (
        ctx.db.get<HolderRow>("SELECT * FROM holders WHERE id = $id", { id }) ??
        (notFound(`there is no holder ${id}`) as never)
    );
}

export function listHolders(ctx: Ctx) {
    return {
        holders: ctx.db
            .all<HolderRow>("SELECT * FROM holders ORDER BY name COLLATE NOCASE, id")
            .map(holderJson),
    };
}

function holderEmail(value: unknown): string | null {
    if (value === undefined || value === "") return null;
    const e = normalizeEmail(String(value));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

export function insertHolder(
    ctx: Ctx,
    h: {
        name: string;
        email: string | null;
        kind: "individual" | "entity";
        source?: string;
        externalId?: string | null;
    },
): number {
    const now = ctx.now();
    return ctx.db.run(
        `INSERT INTO holders (name, email, kind, source, external_id, created_at, updated_at)
         VALUES ($name, $email, $kind, $source, $ext, $now, $now)`,
        {
            name: h.name,
            email: h.email,
            kind: h.kind,
            source: h.source ?? "capledger",
            ext: h.externalId ?? null,
            now,
        },
    ).id;
}

export function createHolder(ctx: Ctx, _v: unknown, p: P) {
    const id = insertHolder(ctx, {
        name: line(p.name, "name", 1, 200),
        email: holderEmail(p.email),
        kind: (p.kind ?? "individual") as "individual" | "entity",
    });
    return { holder: holderJson(holderRow(ctx, id)) };
}

export function updateHolder(ctx: Ctx, _v: unknown, p: P) {
    const h = holderRow(ctx, Number(p.holder));
    ctx.db.run(
        "UPDATE holders SET name = $n, email = $e, kind = $k, updated_at = $now WHERE id = $id",
        {
            id: h.id,
            n: p.name === undefined ? h.name : line(p.name, "name", 1, 200),
            e: p.email === undefined ? h.email : holderEmail(p.email),
            k: (p.kind ?? h.kind) as string,
            now: ctx.now(),
        },
    );
    return { holder: holderJson(holderRow(ctx, h.id)) };
}
