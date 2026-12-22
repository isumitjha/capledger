import { badRequest, forbidden, notFound } from "../errors.ts";
import { accruedInterest, capTable, grantVesting, shareVesting } from "./captable.ts";
import { company, holderJson, holderNames, holderRow } from "./company.ts";
import { type Ctx, date, dateOr, holderOf, type P, ratio, type Viewer } from "./context.ts";
import { formatPct, HUNDRED, pctUnits } from "./decimal.ts";
import { documentsFor, holderDocJson } from "./documents.ts";
import { KIND_LABELS, type LedgerState, type Security } from "./ledger.ts";
import { ModelError, modelRound as model, proposeConversion as propose } from "./model.ts";
import { ledgerHead, loadTxns, stateOf } from "./records.ts";
import { fullyVestedOn, vestingEvents } from "./vesting.ts";

export function getCapTable(ctx: Ctx, _v: Viewer, p: P) {
    const asOf = dateOr(ctx, p.asOf);
    const knownOn = p.knownOn === undefined ? null : date(p.knownOn, "knownOn");
    const table = capTable(stateOf(ctx, asOf, knownOn), asOf, holderNames(ctx));
    return { company: company(ctx), knownOn, capTable: table, ledger: ledgerHead(ctx) };
}

/** A security on a date, with every transaction that changed it up to then. */
export function securityJson(
    sec: Security,
    s: LedgerState,
    asOf: string,
    names: Map<number, string>,
) {
    const base = {
        id: sec.id,
        holder: sec.holder,
        holderName: names.get(sec.holder) ?? `Holder ${sec.holder}`,
        issued: sec.date,
        transaction: sec.txn,
        history: sec.history.map((e) => ({ ...e, label: KIND_LABELS[e.kind] })),
    };
    if (sec.type === "convertible") {
        return {
            ...base,
            type: "convertible" as const,
            instrument: sec.instrument,
            principal: sec.principal,
            accruedInterest: accruedInterest(sec, asOf).toFixed(2),
            cap: sec.cap,
            discount: sec.discount,
            mfn: sec.mfn,
            postMoney: sec.postMoney,
            interestRate: sec.interestRate,
            maturity: sec.maturity,
            status: sec.status,
            convertedInto: sec.convertedInto,
        };
    }
    const cls = s.classes.get(sec.class);
    const schedule = sec.vesting
        ? {
              ...sec.vesting,
              fullyVestedOn: fullyVestedOn(sec.vesting),
              events: vestingEvents(sec.quantity, sec.vesting),
          }
        : null;
    if (sec.type === "share") {
        return {
            ...base,
            type: "share" as const,
            class: sec.class,
            className: cls?.name ?? sec.class,
            quantity: sec.quantity,
            outstanding: sec.outstanding,
            pricePerShare: sec.pricePerShare,
            from: sec.from,
            transferred: sec.transferred,
            repurchased: sec.repurchased,
            cancelled: sec.cancelled,
            vesting: schedule,
            vested: sec.vesting ? shareVesting(sec, asOf) : null,
        };
    }
    return {
        ...base,
        type: "grant" as const,
        class: sec.class,
        className: cls?.name ?? sec.class,
        pool: sec.pool,
        grantType: sec.grantType,
        quantity: sec.quantity,
        exercisePrice: sec.exercisePrice,
        expires: sec.expires,
        pastExpiration: sec.expires !== null && asOf > sec.expires && sec.outstanding > 0,
        earlyExercise: sec.earlyExercise,
        acceleration: sec.acceleration,
        exercised: sec.exercised,
        cancelled: sec.cancelled,
        expired: sec.expired,
        outstanding: sec.outstanding,
        vesting: schedule,
        vested: grantVesting(sec, s, asOf),
    };
}

export type SecurityJson = ReturnType<typeof securityJson>;

function holdings(s: LedgerState, holder: number, asOf: string, names: Map<number, string>) {
    return [...s.securities.values()]
        .filter((sec) => sec.holder === holder)
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.txn - b.txn))
        .map((sec) => securityJson(sec, s, asOf, names));
}

export function getHolder(ctx: Ctx, _v: Viewer, p: P) {
    const asOf = dateOr(ctx, p.asOf);
    const h = holderRow(ctx, Number(p.holder));
    const s = stateOf(ctx, asOf);
    const users = ctx.db.all<{ id: number; email: string; disabled: number }>(
        "SELECT id, email, disabled FROM users WHERE holder_id = $h",
        { h: h.id },
    );
    return {
        asOf,
        holder: holderJson(h),
        users: users.map((u) => ({ id: u.id, email: u.email, disabled: u.disabled === 1 })),
        securities: holdings(s, h.id, asOf, holderNames(ctx)),
    };
}

export function getSecurity(ctx: Ctx, _v: Viewer, p: P) {
    const asOf = dateOr(ctx, p.asOf);
    const id = String(p.security).toUpperCase();
    const s = stateOf(ctx, asOf);
    const sec = s.securities.get(id);
    if (!sec) {
        const later = stateOf(ctx, null).securities.get(id);
        throw notFound(
            later
                ? `${id} was issued on ${later.date}, after ${asOf}`
                : `there is no security ${id}`,
        );
    }
    const txns = new Set(sec.history.map((e) => e.txn));
    return {
        asOf,
        security: securityJson(sec, s, asOf, holderNames(ctx)),
        documents: [...txns].flatMap((t) => documentsFor(ctx, t)),
    };
}

/**
 * The holder portal: only the signed-in holder's own securities and the documents marked for
 * them. Other holders never appear; totals only when the company allows it.
 */
export function myHoldings(ctx: Ctx, v: Viewer, p: P) {
    const holder = holderOf(v);
    if (holder === null)
        throw forbidden("this page is for holders; admins and viewers use the cap table");
    const asOf = dateOr(ctx, p.asOf);
    const s = stateOf(ctx, asOf);
    const h = holderRow(ctx, holder);
    const own = new Map([[holder, h.name]]);
    const securities = holdings(s, holder, asOf, own);
    const c = company(ctx);
    let ownership: { fullyDiluted: number; yours: number; percent: string } | null = null;
    if (c.holdersSeeTotals) {
        const table = capTable(s, asOf, own);
        const row = table.holders.find((r) => r.holder === holder);
        const yours = row?.fullyDiluted ?? 0;
        ownership = {
            fullyDiluted: table.totals.fullyDiluted,
            yours,
            percent: formatPct(pctUnits(yours, table.totals.fullyDiluted)),
        };
    }
    const txns = new Set(securities.flatMap((sec) => sec.history.map((e) => e.txn)));
    const documents = [...txns]
        .flatMap((t) => documentsFor(ctx, t))
        .filter((d) => d.holderVisible)
        .map(holderDocJson);
    return {
        asOf,
        company: { name: c.name, currency: c.currency },
        holder: { id: h.id, name: h.name },
        securities,
        ownership,
        documents,
    };
}

function modelErrors<T>(fn: () => T): T {
    try {
        return fn();
    } catch (err) {
        if (err instanceof ModelError) throw badRequest(err.message);
        throw err;
    }
}

export function modelRound(ctx: Ctx, _v: Viewer, p: P) {
    const asOf = dateOr(ctx, p.asOf);
    const target =
        p.poolTarget === undefined ? null : ratio(p.poolTarget, "poolTarget").div(HUNDRED);
    return modelErrors(() =>
        model(stateOf(ctx, asOf), holderNames(ctx), {
            asOf,
            preMoney: ratio(p.preMoney, "preMoney"),
            newMoney: ratio(p.newMoney, "newMoney"),
            poolTarget: target,
            poolIncrease: p.poolIncrease === undefined ? null : Number(p.poolIncrease),
            poolTiming: (p.poolTiming ?? "before") as "before" | "after",
            pool: p.pool === undefined ? null : String(p.pool),
            intoClass: p.intoClass === undefined ? null : String(p.intoClass),
            seriesName: p.seriesName === undefined ? "Series A" : String(p.seriesName).slice(0, 60),
            priceDecimals: Number(p.priceDecimals ?? 4),
            currency: company(ctx).currency,
        }),
    );
}

export function proposeConversion(ctx: Ctx, _v: Viewer, p: P) {
    const on = date(p.date);
    return modelErrors(() =>
        propose(stateOf(ctx, on), holderNames(ctx), String(p.security).toUpperCase(), {
            date: on,
            roundPrice: ratio(p.roundPrice, "roundPrice"),
            capitalization: p.capitalization === undefined ? null : Number(p.capitalization),
            intoClass: p.intoClass === undefined ? null : String(p.intoClass),
            priceDecimals: Number(p.priceDecimals ?? 4),
            currency: company(ctx).currency,
        }),
    );
}

// --- CSV ----------------------------------------------------------------------------------------

/**
 * One CSV field. Text that a spreadsheet would read as a formula (=, +, -, @, tab, return) gets a
 * leading apostrophe, so a holder named "=HYPERLINK(...)" stays text.
 */
export function csvField(value: unknown): string {
    let s = value === null || value === undefined ? "" : String(value);
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvLine = (fields: unknown[]) => `${fields.map(csvField).join(",")}\r\n`;

export function exportCapTable(ctx: Ctx, _v: Viewer, p: P) {
    const asOf = dateOr(ctx, p.asOf);
    const t = capTable(stateOf(ctx, asOf), asOf, holderNames(ctx));
    let csv = csvLine([
        "Holder",
        ...t.classes.map((c) => `${c.name} shares`),
        "Outstanding (as converted)",
        "Outstanding %",
        "Options and RSUs",
        "Fully diluted",
        "Fully diluted %",
    ]);
    for (const r of t.holders) {
        csv += csvLine([
            r.name,
            ...t.classes.map((c) => r.shares[c.key] ?? 0),
            r.outstanding,
            r.outstandingPct.text,
            r.awards,
            r.fullyDiluted,
            r.fullyDilutedPct.text,
        ]);
    }
    for (const pool of t.pools) {
        csv += csvLine([
            `Available in ${pool.name}`,
            ...t.classes.map(() => ""),
            "",
            "",
            "",
            pool.available,
            pool.fullyDilutedPct.text,
        ]);
    }
    const blanks = t.classes.map(() => "");
    csv += csvLine([
        "Rounding remainder",
        ...blanks,
        "",
        t.totals.outstandingRemainder.text,
        "",
        "",
        t.totals.fullyDilutedRemainder.text,
    ]);
    csv += csvLine([
        "Total",
        ...t.classes.map((c) => c.outstanding),
        t.totals.outstanding,
        t.totals.outstanding ? "100.0000%" : "",
        t.holders.reduce((a, r) => a + r.awards, 0),
        t.totals.fullyDiluted,
        t.totals.fullyDiluted ? "100.0000%" : "",
    ]);
    if (t.convertibles.length > 0) {
        csv += csvLine([]);
        csv += csvLine(["SAFEs and convertible notes (not in the counts above)"]);
        csv += csvLine([
            "ID",
            "Holder",
            "Issued",
            "Amount",
            "Interest to date",
            "Cap",
            "Discount %",
            "Terms",
        ]);
        for (const cv of t.convertibles) {
            const terms =
                cv.instrument === "safe"
                    ? `${cv.postMoney ? "post-money" : "pre-money"} SAFE`
                    : `note, ${cv.interestRate ?? "0"}% a year${cv.maturity ? `, matures ${cv.maturity}` : ""}`;
            csv += csvLine([
                cv.security,
                cv.name,
                cv.issued,
                cv.principal,
                cv.instrument === "note" ? cv.accruedInterest : "",
                cv.cap ?? "",
                cv.discount ?? "",
                `${terms}${cv.mfn ? ", MFN" : ""}`,
            ]);
        }
    }
    const head = ledgerHead(ctx);
    csv += csvLine([
        `Ledger: ${head.transactions} transactions; newest hash ${head.head ?? "none"}`,
    ]);
    return { filename: `cap-table-${asOf}.csv`, csv, ledger: head };
}

export function exportLedger(ctx: Ctx) {
    const txns = loadTxns(ctx);
    const by = new Map<number, number>();
    for (const t of txns) if (t.reverses !== null) by.set(t.reverses, t.id);
    let csv = csvLine([
        "id",
        "date",
        "kind",
        "description",
        "data",
        "memo",
        "reverses",
        "reversed_by",
        "recorded_at",
        "recorded_by",
        "hash",
    ]);
    const hashes = new Map(
        ctx.db
            .all<{ id: number; hash: string }>("SELECT id, hash FROM transactions")
            .map((r) => [r.id, r.hash]),
    );
    for (const t of txns) {
        csv += csvLine([
            t.id,
            t.date,
            t.kind,
            KIND_LABELS[t.kind],
            JSON.stringify(t.data),
            t.memo,
            t.reverses ?? "",
            by.get(t.id) ?? "",
            new Date(t.recordedAt).toISOString(),
            t.recordedBy,
            hashes.get(t.id) ?? "",
        ]);
    }
    return { filename: "ledger.csv", csv, ledger: ledgerHead(ctx) };
}
