import { capTable, grantVesting } from "../core/captable.ts";
import { holderNames } from "../core/company.ts";
import type { Ctx } from "../core/context.ts";
import type { LedgerState } from "../core/ledger.ts";
import { stateOf } from "../core/records.ts";
import { csvLine } from "../core/views.ts";

// The cap table on a date in the import's own format (see importer/index.ts): what another
// capledger, or a spreadsheet, can read back. Importing these files reproduces every total.

export function exportFiles(ctx: Ctx, asOf: string): Record<string, string> {
    const s: LedgerState = stateOf(ctx, asOf);
    const names = holderNames(ctx);
    const emails = new Map(
        ctx.db
            .all<{ id: number; email: string | null }>("SELECT id, email FROM holders")
            .map((h) => [h.id, h.email]),
    );
    const table = capTable(s, asOf, names);
    const holderCells = (id: number) => [id, names.get(id) ?? "", emails.get(id) ?? ""];
    const vestingCells = (
        v: {
            start: string;
            months: number;
            cliffMonths: number;
            frequency: string;
            rounding: string;
        } | null,
    ) => (v ? [v.start, v.months, v.cliffMonths, v.frequency, v.rounding] : ["", "", "", "", ""]);
    const VESTING = [
        "vesting start",
        "vesting months",
        "cliff months",
        "vesting frequency",
        "vesting rounding",
    ];

    let classes = csvLine([
        "key",
        "name",
        "kind",
        "prefix",
        "authorized",
        "outstanding",
        "par value",
        "original issue price",
        "liquidation multiple",
        "participating",
        "conversion ratio",
        "date",
    ]);
    for (const c of s.classes.values())
        classes += csvLine([
            c.key,
            c.name,
            c.classKind,
            c.prefix,
            c.authorized,
            c.outstanding,
            c.parValue ?? "",
            c.originalIssuePrice ?? "",
            c.liquidationMultiple ?? "",
            c.participating ? "yes" : "no",
            c.conversionRatio,
            c.created,
        ]);

    let pools = csvLine(["key", "name", "class", "size", "outstanding", "available", "date"]);
    for (const p of table.pools) {
        const cls = s.classes.get(p.class);
        pools += csvLine([
            p.key,
            p.name,
            cls?.name ?? p.class,
            p.size,
            p.outstanding,
            p.available,
            s.pools.get(p.key)?.created ?? "",
        ]);
    }

    let shares = csvLine([
        "security id",
        "holder id",
        "holder",
        "email",
        "class",
        "outstanding",
        "issue date",
        "price per share",
        ...VESTING,
    ]);
    let grants = csvLine([
        "grant id",
        "holder id",
        "holder",
        "email",
        "pool",
        "type",
        "grant date",
        "quantity granted",
        "exercised",
        "cancelled",
        "expired",
        "outstanding",
        "vested",
        "exercise price",
        "expiration date",
        "early exercise",
        "acceleration",
        "vesting ended",
        ...VESTING,
    ]);
    let convertibles = csvLine([
        "id",
        "holder id",
        "holder",
        "email",
        "type",
        "issue date",
        "amount",
        "valuation cap",
        "discount",
        "mfn",
        "cap type",
        "interest rate",
        "maturity date",
    ]);
    for (const sec of s.securities.values()) {
        if (sec.type === "share" && sec.outstanding > 0) {
            shares += csvLine([
                sec.id,
                ...holderCells(sec.holder),
                s.classes.get(sec.class)?.name ?? sec.class,
                sec.outstanding,
                sec.date,
                sec.pricePerShare,
                ...vestingCells(sec.vesting),
            ]);
        } else if (sec.type === "grant") {
            grants += csvLine([
                sec.id,
                ...holderCells(sec.holder),
                s.pools.get(sec.pool)?.name ?? sec.pool,
                sec.grantType,
                sec.date,
                sec.quantity,
                sec.exercised,
                sec.cancelled,
                sec.expired,
                sec.outstanding,
                grantVesting(sec, s, asOf).vested,
                sec.grantType === "RSU" ? "" : sec.exercisePrice,
                sec.expires ?? "",
                sec.earlyExercise ? "yes" : "no",
                sec.acceleration,
                sec.vestingEnded ?? "",
                ...vestingCells(sec.vesting),
            ]);
        } else if (sec.type === "convertible" && sec.status === "outstanding") {
            convertibles += csvLine([
                sec.id,
                ...holderCells(sec.holder),
                sec.instrument === "safe" ? "SAFE" : "Note",
                sec.date,
                sec.principal,
                sec.cap ?? "",
                sec.discount === null ? "" : `${sec.discount}%`,
                sec.mfn ? "yes" : "no",
                sec.instrument === "safe" ? (sec.postMoney ? "post" : "pre") : "",
                sec.interestRate === null ? "" : `${sec.interestRate}%`,
                sec.maturity ?? "",
            ]);
        }
    }
    return {
        "classes.csv": classes,
        "pools.csv": pools,
        "shares.csv": shares,
        "grants.csv": grants,
        "convertibles.csv": convertibles,
    };
}
