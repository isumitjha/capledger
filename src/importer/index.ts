import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { capTable, grantVesting } from "../core/captable.ts";
import { holderNames, insertHolder } from "../core/company.ts";
import { audit, type Ctx } from "../core/context.ts";
import { parseDate } from "../core/dates.ts";
import { HUNDRED, ONE, parseDecimal, ZERO } from "../core/decimal.ts";
import type {
    DClass,
    DConvertible,
    DGrant,
    DIssue,
    GrantType,
    LedgerState,
} from "../core/ledger.ts";
import { append, check, loadTxns, stateOf } from "../core/records.ts";
import { type Frequency, type Vesting, vestingProblem } from "../core/vesting.ts";
import { SLUG, slugify } from "../text.ts";
import { CsvError, readTable, type Table } from "./csv.ts";

// Moving in from another cap table tool. The source exports are CSV files in one folder:
//
//   classes.csv       every share class, with its authorised and outstanding shares (required)
//   pools.csv         every option pool, with its size and outstanding awards (with grants)
//   shares.csv        outstanding share certificates
//   grants.csv        option and RSU grants, with granted, exercised, cancelled, expired and
//                     outstanding quantities
//   convertibles.csv  outstanding SAFEs and convertible notes with their terms
//
// Column names are matched loosely ("Stakeholder Name", "stakeholder_name" and "Holder" all
// name the holder); see ALIASES. Nothing is written until every row reads cleanly, the ledger
// rules hold, and the computed totals equal the totals in the source files. Any difference
// refuses the whole import.

export class ImportError extends Error {}

export type Source = "carta" | "pulley" | "csv";

const ALIASES: Record<string, string[]> = {
    name: [
        "name",
        "share class",
        "class",
        "class name",
        "share class name",
        "security class",
        "pool",
        "plan",
        "equity plan",
        "plan name",
        "option plan",
        "pool name",
    ],
    kind: ["kind", "class type", "share type", "stock type", "type"],
    authorized: [
        "authorized",
        "authorised",
        "authorized shares",
        "shares authorized",
        "authorised shares",
    ],
    key: ["key", "class key", "pool key"],
    prefix: ["prefix", "certificate prefix", "security prefix"],
    originalIssuePrice: ["original issue price", "issue price", "oip"],
    liquidationMultiple: [
        "liquidation preference",
        "liquidation multiple",
        "liquidation preference multiple",
        "liq pref",
    ],
    participating: ["participating", "participation"],
    conversionRatio: ["conversion ratio", "conversion rate"],
    parValue: ["par value", "par value per share"],
    size: [
        "size",
        "pool size",
        "plan size",
        "shares reserved",
        "reserved",
        "total reserved",
        "authorized",
        "authorised",
    ],
    available: ["available", "available for grant", "shares available", "remaining"],
    holderId: ["holder id", "stakeholder id", "shareholder id"],
    holder: [
        "holder",
        "holder name",
        "stakeholder",
        "stakeholder name",
        "shareholder",
        "shareholder name",
        "investor",
        "investor name",
        "name",
        "registered owner",
    ],
    email: ["email", "holder email", "stakeholder email", "email address"],
    security: [
        "security",
        "security id",
        "certificate",
        "certificate id",
        "certificate number",
        "grant id",
        "option id",
        "award id",
        "safe id",
        "note id",
        "convertible id",
        "label",
        "id",
    ],
    class: ["class", "share class", "stock class", "security class", "underlying class"],
    pool: ["pool", "plan", "equity plan", "option plan", "plan name", "pool name"],
    type: [
        "type",
        "grant type",
        "award type",
        "option type",
        "instrument",
        "convertible type",
        "security type",
    ],
    date: [
        "date",
        "issue date",
        "date issued",
        "issued",
        "issuance date",
        "grant date",
        "date granted",
        "investment date",
        "board approval date",
        "authorized date",
    ],
    quantity: [
        "quantity",
        "shares",
        "number of shares",
        "quantity issued",
        "shares issued",
        "granted",
        "quantity granted",
        "options granted",
        "shares granted",
        "total granted",
        "number of options",
    ],
    outstanding: [
        "outstanding",
        "quantity outstanding",
        "outstanding shares",
        "shares outstanding",
        "options outstanding",
        "outstanding options",
        "issued and outstanding",
        "total outstanding",
    ],
    exercised: [
        "exercised",
        "quantity exercised",
        "options exercised",
        "shares exercised",
        "settled",
    ],
    cancelled: [
        "cancelled",
        "canceled",
        "forfeited",
        "quantity cancelled",
        "quantity canceled",
        "returned",
    ],
    expired: ["expired", "quantity expired"],
    vested: ["vested", "quantity vested", "vested options", "vested shares"],
    price: ["price", "price per share", "cost per share", "purchase price", "issue price"],
    exercisePrice: [
        "exercise price",
        "strike price",
        "strike",
        "exercise price per share",
        "price",
    ],
    expires: ["expiration", "expiration date", "expiry", "expiry date", "expires"],
    vestingStart: ["vesting start", "vesting start date", "vesting commencement date", "vcd"],
    vestingMonths: [
        "vesting months",
        "vesting period",
        "vesting period months",
        "vesting duration",
        "vesting duration months",
        "total vesting months",
    ],
    cliffMonths: ["cliff", "cliff months", "vesting cliff", "vesting cliff months"],
    frequency: ["vesting frequency", "frequency"],
    rounding: ["vesting rounding", "rounding"],
    earlyExercise: ["early exercise", "early exercisable", "early exercise allowed"],
    acceleration: ["acceleration"],
    vestingEnded: ["vesting ended", "vesting end date", "termination date", "vesting stopped"],
    status: ["status", "certificate status", "security status", "grant status"],
    principal: ["principal", "amount", "investment amount", "purchase amount", "principal amount"],
    cap: ["cap", "valuation cap", "post money valuation cap", "pre money valuation cap"],
    discount: ["discount", "discount rate", "discount %"],
    mfn: ["mfn", "most favored nation", "most favoured nation"],
    postMoney: ["post money", "cap type"],
    interestRate: ["interest", "interest rate", "interest rate %"],
    maturity: ["maturity", "maturity date"],
};

/** The cell for a field, found under any of its names. */
function cell(t: Table, cells: Map<string, string>, field: string, exclude: string[] = []): string {
    for (const alias of ALIASES[field] ?? [field]) {
        if (exclude.includes(alias)) continue;
        if (t.headers.includes(alias)) return cells.get(alias) ?? "";
    }
    return "";
}

function hasColumn(t: Table, field: string, exclude: string[] = []): boolean {
    return (ALIASES[field] ?? [field]).some((a) => !exclude.includes(a) && t.headers.includes(a));
}

class Rows {
    readonly errors: string[] = [];

    fail(t: Table, line: number, message: string): void {
        this.errors.push(`${t.file} row ${line}: ${message}`);
    }

    /** A whole number: "1,000" and "1000.00" are fine; "10.5" shares are not. */
    count(t: Table, line: number, value: string, what: string, required = true): number | null {
        const clean = value.replace(/[,\s]/g, "").replace(/\.0+$/, "");
        if (clean === "") {
            if (required) this.fail(t, line, `${what} is missing`);
            return null;
        }
        if (!/^\d{1,13}$/.test(clean)) {
            this.fail(t, line, `${what} must be a whole number, not ${value}`);
            return null;
        }
        return Number(clean);
    }

    /** "$1,250,000.00" becomes "1250000". */
    money(t: Table, line: number, value: string, what: string, required = true): string | null {
        const clean = value.replace(/[$€£,\s]/g, "");
        if (clean === "") {
            if (required) this.fail(t, line, `${what} is missing`);
            return null;
        }
        const r = parseDecimal(clean, 10);
        if (r === null) {
            this.fail(t, line, `${what} must be an amount, not ${value}`);
            return null;
        }
        return r.toString();
    }

    /** "20" or "20%" is 20%. A bare fraction such as 0.2 is ambiguous and refused. */
    percent(t: Table, line: number, value: string, what: string): string | null {
        if (value === "") return null;
        const hasSign = value.endsWith("%");
        const r = parseDecimal(value.replace(/[%\s]/g, ""), 10);
        if (r === null || r.cmp(HUNDRED) > 0) {
            this.fail(t, line, `${what} must be a percentage such as 20 or 20%, not ${value}`);
            return null;
        }
        if (!hasSign && r.sign > 0 && r.cmp(ONE) < 0) {
            this.fail(t, line, `${what} ${value} is ambiguous: write 20 or 20% for twenty percent`);
            return null;
        }
        return r.sign === 0 ? null : r.toString();
    }

    /** 2024-03-31, or 3/31/2024 (month first, as US exports write it). */
    date(t: Table, line: number, value: string, what: string, required = true): string | null {
        if (value === "") {
            if (required) this.fail(t, line, `${what} is missing`);
            return null;
        }
        const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
        const text = us
            ? `${us[3]}-${(us[1] as string).padStart(2, "0")}-${(us[2] as string).padStart(2, "0")}`
            : value;
        const d = parseDate(text);
        if (d === null)
            this.fail(t, line, `${what} must be a date (YYYY-MM-DD or M/D/YYYY), not ${value}`);
        return d;
    }

    flag(t: Table, line: number, value: string, what: string): boolean {
        const v = value.toLowerCase();
        if (["", "no", "n", "false", "0", "none"].includes(v)) return false;
        if (["yes", "y", "true", "1", "x"].includes(v)) return true;
        this.fail(t, line, `${what} must be yes or no, not ${value}`);
        return false;
    }

    vesting(
        t: Table,
        line: number,
        c: Map<string, string>,
        fallbackStart: string | null,
    ): Vesting | null {
        const months = cell(t, c, "vestingMonths");
        if (months === "") return null;
        const freq = (cell(t, c, "frequency") || "monthly").toLowerCase();
        const v: Vesting = {
            start:
                this.date(t, line, cell(t, c, "vestingStart"), "vesting start", false) ??
                fallbackStart ??
                "",
            months: this.count(t, line, months, "vesting months") ?? 0,
            cliffMonths: this.count(t, line, cell(t, c, "cliffMonths"), "cliff months", false) ?? 0,
            frequency: (freq === "quarterly" || freq === "annually"
                ? freq
                : freq === "yearly"
                  ? "annually"
                  : freq) as Frequency,
            rounding: (cell(t, c, "rounding") || "down").toLowerCase() as Vesting["rounding"],
        };
        const problem = vestingProblem(v);
        if (problem) {
            this.fail(t, line, problem);
            return null;
        }
        return v;
    }
}

const OUTSTANDING_STATUS = new Set(["", "outstanding", "active", "issued", "current"]);

interface Plan {
    holders: { key: string; name: string; email: string | null; externalId: string | null }[];
    txns: { kind: Parameters<typeof append>[2]; date: string; data: object; memo: string }[];
    expect: {
        classes: Map<string, { name: string; outstanding: number }>;
        pools: Map<string, { name: string; outstanding: number; available: number | null }>;
        grants: { security: string; vested: number | null }[];
    };
    skipped: string[];
}

/** The key column if there is one (capledger's own export), else one made from the name. */
function key(given: string, name: string, fallback: string): string {
    const k = given ? given.toLowerCase() : slugify(name, fallback);
    return SLUG.test(k) ? k : slugify(name, fallback);
}

/** Reads the folder into a plan: transactions to append and the totals they must reproduce. */
export function readFolder(dir: string, asOf: string): Plan {
    const read = (name: string): Table | null => {
        const path = join(dir, name);
        if (!existsSync(path)) return null;
        try {
            return readTable(name, readFileSync(path, "utf8"));
        } catch (err) {
            if (err instanceof CsvError) throw new ImportError(`${name}: ${err.message}`);
            throw err;
        }
    };
    const classes = read("classes.csv");
    const pools = read("pools.csv");
    const shares = read("shares.csv");
    const grants = read("grants.csv");
    const convertibles = read("convertibles.csv");
    if (classes === null)
        throw new ImportError(
            "classes.csv is required: every share class with its authorised and outstanding shares",
        );
    if (shares === null && grants === null && convertibles === null)
        throw new ImportError("nothing to import: add shares.csv, grants.csv or convertibles.csv");
    if (grants !== null && pools === null)
        throw new ImportError(
            "grants.csv needs pools.csv: every pool with its size and outstanding awards",
        );

    const r = new Rows();
    const plan: Plan = {
        holders: [],
        txns: [],
        expect: { classes: new Map(), pools: new Map(), grants: [] },
        skipped: [],
    };
    // Every date in the import; classes and pools without a date are created on the earliest.
    const dates: string[] = [];
    const holderKeys = new Map<string, string>();
    const holderFor = (t: Table, line: number, c: Map<string, string>): string | null => {
        const name = cell(t, c, "holder");
        const email = cell(t, c, "email").toLowerCase() || null;
        const externalId = cell(t, c, "holderId") || null;
        if (name === "") {
            r.fail(t, line, "the holder's name is missing");
            return null;
        }
        const k = externalId ? `id:${externalId}` : email ? `email:${email}` : `name:${name}`;
        const known = holderKeys.get(k);
        if (known !== undefined) {
            if (known !== name) r.fail(t, line, `holder ${k} is called both ${known} and ${name}`);
            return k;
        }
        holderKeys.set(k, name);
        plan.holders.push({ key: k, name, email, externalId });
        return k;
    };

    // Classes and pools first: everything else refers to them.
    const classKeys = new Map<string, string>();
    for (const { line, cells } of classes.rows) {
        const name = cell(classes, cells, "name");
        if (name === "") {
            r.fail(classes, line, "the class name is missing");
            continue;
        }
        const k = key(cell(classes, cells, "key"), name, "class");
        if ([...classKeys.values()].includes(k))
            r.fail(classes, line, `two classes are called ${name}`);
        classKeys.set(name.toLowerCase(), k);
        const kindText = cell(classes, cells, "kind").toLowerCase();
        const kind =
            kindText.includes("pref") || name.toLowerCase().includes("pref")
                ? "preferred"
                : "common";
        if (!hasColumn(classes, "outstanding"))
            r.fail(
                classes,
                line,
                "an outstanding column is needed, so the import can be checked against the source",
            );
        const outstanding = r.count(
            classes,
            line,
            cell(classes, cells, "outstanding"),
            "outstanding",
            hasColumn(classes, "outstanding"),
        );
        const prefix = (
            cell(classes, cells, "prefix") || (kind === "common" ? "CS" : "PS")
        ).toUpperCase();
        const data: DClass = {
            class: k,
            name,
            classKind: kind,
            prefix: /^[A-Z]{1,6}$/.test(prefix) ? prefix : kind === "common" ? "CS" : "PS",
            authorized:
                r.count(classes, line, cell(classes, cells, "authorized"), "authorised shares") ??
                0,
            parValue: r.money(classes, line, cell(classes, cells, "parValue"), "par value", false),
            originalIssuePrice:
                kind === "preferred"
                    ? r.money(
                          classes,
                          line,
                          cell(classes, cells, "originalIssuePrice"),
                          "original issue price",
                          false,
                      )
                    : null,
            liquidationMultiple:
                kind === "preferred"
                    ? (r.money(
                          classes,
                          line,
                          cell(classes, cells, "liquidationMultiple").replace(/x$/i, ""),
                          "liquidation preference",
                          false,
                      ) ?? "1")
                    : null,
            participating:
                kind === "preferred" &&
                r.flag(classes, line, cell(classes, cells, "participating"), "participating"),
            participationCap: null,
            conversionRatio:
                r.money(
                    classes,
                    line,
                    cell(classes, cells, "conversionRatio"),
                    "conversion ratio",
                    false,
                ) ?? "1",
            seniority: 0,
        };
        const date = r.date(classes, line, cell(classes, cells, "date"), "date", false);
        if (date) dates.push(date);
        plan.txns.push({ kind: "class.create", date: date ?? "", data, memo: "Imported" });
        plan.expect.classes.set(k, { name, outstanding: outstanding ?? -1 });
    }
    const classOf = (t: Table, line: number, value: string): string | null => {
        const k = classKeys.get(value.toLowerCase());
        if (k === undefined)
            r.fail(t, line, `share class ${value || "(empty)"} is not in classes.csv`);
        return k ?? null;
    };

    const poolKeys = new Map<string, string>();
    for (const { line, cells } of pools?.rows ?? []) {
        const t = pools as Table;
        const name = cell(t, cells, "name", ["class", "share class"]);
        if (name === "") {
            r.fail(t, line, "the pool name is missing");
            continue;
        }
        const k = key(cell(t, cells, "key"), name, "pool");
        poolKeys.set(name.toLowerCase(), k);
        const cls = classOf(t, line, cell(t, cells, "class"));
        if (!hasColumn(t, "outstanding"))
            r.fail(
                t,
                line,
                "an outstanding column is needed, so the import can be checked against the source",
            );
        const date = r.date(t, line, cell(t, cells, "date"), "date", false);
        if (date) dates.push(date);
        plan.txns.push({
            kind: "pool.create",
            date: date ?? "",
            data: {
                pool: k,
                name,
                class: cls ?? "",
                size: r.count(t, line, cell(t, cells, "size"), "pool size") ?? 0,
            },
            memo: "Imported",
        });
        plan.expect.pools.set(k, {
            name,
            outstanding:
                r.count(t, line, cell(t, cells, "outstanding"), "outstanding", false) ?? -1,
            available: hasColumn(t, "available")
                ? r.count(t, line, cell(t, cells, "available"), "available")
                : null,
        });
    }

    const ids = new Set<string>();
    const securityId = (t: Table, line: number, c: Map<string, string>): string | null => {
        const id = cell(t, c, "security").toUpperCase();
        if (id === "") return null;
        if (!/^[A-Z0-9][A-Z0-9.-]{0,39}$/.test(id)) {
            r.fail(t, line, `security ID ${id} must use letters, digits, dots and hyphens`);
            return null;
        }
        if (ids.has(id)) r.fail(t, line, `security ID ${id} appears twice`);
        ids.add(id);
        return id;
    };

    for (const { line, cells } of shares?.rows ?? []) {
        const t = shares as Table;
        const status = cell(t, cells, "status").toLowerCase();
        const id = securityId(t, line, cells);
        if (!OUTSTANDING_STATUS.has(status)) {
            plan.skipped.push(
                `${t.file} row ${line}: ${id ?? "certificate"} is ${status}, not outstanding`,
            );
            continue;
        }
        const holder = holderFor(t, line, cells);
        const date = r.date(t, line, cell(t, cells, "date"), "issue date");
        if (date) dates.push(date);
        const data: Omit<DIssue, "holder"> & { holder: string } = {
            security: id ?? "",
            holder: holder ?? "",
            class: classOf(t, line, cell(t, cells, "class")) ?? "",
            // Only outstanding certificates are imported, so their outstanding quantity counts.
            quantity:
                r.count(
                    t,
                    line,
                    hasColumn(t, "outstanding")
                        ? cell(t, cells, "outstanding")
                        : cell(t, cells, "quantity"),
                    "shares",
                ) ?? 0,
            pricePerShare:
                r.money(t, line, cell(t, cells, "price"), "price per share", false) ?? "0",
            vesting: r.vesting(t, line, cells, date),
        };
        plan.txns.push({ kind: "share.issue", date: date ?? "", data, memo: "Imported" });
    }

    for (const { line, cells } of grants?.rows ?? []) {
        const t = grants as Table;
        const status = cell(t, cells, "status").toLowerCase();
        const id = securityId(t, line, cells);
        if (
            !OUTSTANDING_STATUS.has(status) &&
            !["exercised", "cancelled", "canceled", "expired", "forfeited", "closed"].includes(
                status,
            )
        ) {
            r.fail(t, line, `status ${status} is not one the import understands`);
            continue;
        }
        const holder = holderFor(t, line, cells);
        const date = r.date(t, line, cell(t, cells, "date"), "grant date");
        if (date) dates.push(date);
        const typeText = cell(t, cells, "type").toUpperCase();
        const type: GrantType | null = /RSU|RESTRICTED STOCK UNIT/.test(typeText)
            ? "RSU"
            : /\bISO\b|INCENTIVE/.test(typeText)
              ? "ISO"
              : /NSO|NQSO|NON-?QUALIFIED|NONSTATUTORY/.test(typeText)
                ? "NSO"
                : null;
        if (type === null)
            r.fail(t, line, `award type ${typeText || "(empty)"} is not ISO, NSO or RSU`);
        const poolName = cell(t, cells, "pool");
        const pool = poolKeys.get(poolName.toLowerCase());
        if (pool === undefined)
            r.fail(t, line, `pool ${poolName || "(empty)"} is not in pools.csv`);
        if (!hasColumn(t, "outstanding"))
            r.fail(t, line, "an outstanding column is needed, so each grant can be checked");
        const granted = r.count(t, line, cell(t, cells, "quantity"), "quantity granted") ?? 0;
        const exercised = r.count(t, line, cell(t, cells, "exercised"), "exercised", false) ?? 0;
        const cancelled = r.count(t, line, cell(t, cells, "cancelled"), "cancelled", false) ?? 0;
        const expired = r.count(t, line, cell(t, cells, "expired"), "expired", false) ?? 0;
        const outstanding = r.count(t, line, cell(t, cells, "outstanding"), "outstanding", false);
        if (outstanding !== null && granted - exercised - cancelled - expired !== outstanding)
            r.fail(
                t,
                line,
                `granted ${granted} - exercised ${exercised} - cancelled ${cancelled} - expired ${expired} is ${granted - exercised - cancelled - expired}, but the row says ${outstanding} outstanding`,
            );
        const data: Omit<DGrant, "holder"> & { holder: string } = {
            security: id ?? "",
            holder: holder ?? "",
            pool: pool ?? "",
            quantity: granted,
            grantType: type ?? "NSO",
            exercisePrice:
                type === "RSU"
                    ? "0"
                    : (r.money(t, line, cell(t, cells, "exercisePrice"), "exercise price") ?? "0"),
            vesting: r.vesting(t, line, cells, date),
            expires: r.date(t, line, cell(t, cells, "expires"), "expiration date", false),
            earlyExercise: r.flag(t, line, cell(t, cells, "earlyExercise"), "early exercise"),
            acceleration: (["single", "double"].find((a) =>
                cell(t, cells, "acceleration").toLowerCase().includes(a),
            ) ?? "none") as DGrant["acceleration"],
        };
        const n = plan.txns.push({ kind: "grant.issue", date: date ?? "", data, memo: "Imported" });
        const ref = `#grant${n}`;
        // Exports carry no dates for these, so they are recorded on the grant date; exercised
        // shares are in shares.csv as their own certificates.
        if (exercised > 0)
            plan.txns.push({
                kind: "grant.exercise",
                date: date ?? "",
                data: {
                    security: ref,
                    quantity: exercised,
                    newSecurity: null,
                    sharesElsewhere: true,
                },
                memo: "Imported: exercised before the import; the shares are their own certificates",
            });
        // Without a vesting end date the cancellation can't be placed in time, so it doesn't stop
        // vesting; with one, it is recorded on that date and vesting stops there.
        const ended = r.date(t, line, cell(t, cells, "vestingEnded"), "vesting ended", false);
        if (ended) dates.push(ended);
        if (cancelled > 0)
            plan.txns.push({
                kind: "grant.cancel",
                date: ended ?? date ?? "",
                data: { security: ref, quantity: cancelled, stopsVesting: ended !== null },
                memo: "Imported: cancelled before the import",
            });
        if (expired > 0)
            plan.txns.push({
                kind: "grant.expire",
                date: date ?? "",
                data: { security: ref, quantity: expired },
                memo: "Imported: expired before the import",
            });
        plan.expect.grants.push({
            security: ref,
            vested: hasColumn(t, "vested")
                ? r.count(t, line, cell(t, cells, "vested"), "vested", false)
                : null,
        });
    }

    for (const { line, cells } of convertibles?.rows ?? []) {
        const t = convertibles as Table;
        const status = cell(t, cells, "status").toLowerCase();
        const id = securityId(t, line, cells);
        if (!OUTSTANDING_STATUS.has(status)) {
            plan.skipped.push(
                `${t.file} row ${line}: ${id ?? "convertible"} is ${status}, not outstanding`,
            );
            continue;
        }
        const holder = holderFor(t, line, cells);
        const date = r.date(t, line, cell(t, cells, "date"), "issue date");
        if (date) dates.push(date);
        const typeText = cell(t, cells, "type").toLowerCase();
        const note = typeText.includes("note");
        if (!note && !typeText.includes("safe"))
            r.fail(t, line, `instrument ${typeText || "(empty)"} is neither a SAFE nor a note`);
        const post = cell(t, cells, "postMoney").toLowerCase();
        const data: Omit<DConvertible, "holder"> & { holder: string } = {
            security: id ?? "",
            holder: holder ?? "",
            instrument: note ? "note" : "safe",
            principal: r.money(t, line, cell(t, cells, "principal"), "amount") ?? "0",
            cap: r.money(t, line, cell(t, cells, "cap"), "valuation cap", false),
            discount: r.percent(t, line, cell(t, cells, "discount"), "discount"),
            mfn: r.flag(t, line, cell(t, cells, "mfn"), "MFN"),
            postMoney: !note && !post.startsWith("pre") && post !== "no" && post !== "false",
            interestRate: note
                ? r.percent(t, line, cell(t, cells, "interestRate"), "interest rate")
                : null,
            maturity: note
                ? r.date(t, line, cell(t, cells, "maturity"), "maturity date", false)
                : null,
        };
        plan.txns.push({ kind: "convertible.issue", date: date ?? "", data, memo: "Imported" });
    }

    for (const d of dates)
        if (d > asOf) r.errors.push(`a date (${d}) is after the export date ${asOf}`);
    if (r.errors.length)
        throw new ImportError(
            `the files have problems; nothing was imported:\n  ${r.errors.slice(0, 50).join("\n  ")}`,
        );
    const earliest = dates.sort()[0] ?? asOf;
    for (const t of plan.txns) if (t.date === "") t.date = earliest;
    return plan;
}

export interface Check {
    what: string;
    source: number | string;
    computed: number | string;
    matches: boolean;
}

export interface ImportReport {
    source: Source;
    asOf: string;
    holders: number;
    transactions: number;
    checks: Check[];
    vestingDifferences: string[];
    skipped: string[];
    /** SAFEs and notes have no source total to check against; compare these by hand. */
    convertibles: { count: number; principal: string };
    fullyDiluted: number;
    ok: boolean;
}

/**
 * Applies a plan inside the caller's database transaction and reconciles it. Throws if the
 * ledger rules break; returns ok: false if any total differs (the caller then rolls back).
 */
export function applyPlan(ctx: Ctx, plan: Plan, source: Source, asOf: string): ImportReport {
    if (loadTxns(ctx).length > 0)
        throw new ImportError("the ledger is not empty: import into a new database");
    const who = `import:${source}`;
    const holderIds = new Map<string, number>();
    for (const h of plan.holders) {
        const existing = h.email
            ? ctx.db.get<{ id: number }>("SELECT id FROM holders WHERE email = $e", { e: h.email })
            : undefined;
        holderIds.set(
            h.key,
            existing?.id ??
                insertHolder(ctx, {
                    name: h.name,
                    email: h.email,
                    kind: "individual",
                    source,
                    externalId: h.externalId,
                }),
        );
    }
    const grantIds = new Map<string, string>();
    const counters = new Map<string, number>();
    const usedIds = new Set(
        plan.txns
            .map((t) => (t.data as { security?: string }).security)
            .filter((x): x is string => !!x && !x.startsWith("#")),
    );
    const assign = (prefix: string) => {
        let next = (counters.get(prefix) ?? 0) + 1;
        while (usedIds.has(`${prefix}-${next}`)) next++;
        counters.set(prefix, next);
        usedIds.add(`${prefix}-${next}`);
        return `${prefix}-${next}`;
    };
    const prefixes = new Map<string, string>();
    for (const t of plan.txns) {
        const d = { ...(t.data as Record<string, unknown>) };
        if (t.kind === "class.create") prefixes.set(d.class as string, d.prefix as string);
        if (typeof d.holder === "string") d.holder = holderIds.get(d.holder);
        if (t.kind === "grant.issue") {
            const ref = `#grant${plan.txns.indexOf(t) + 1}`;
            if (d.security === "") d.security = assign(d.grantType === "RSU" ? "RSU" : "OPT");
            grantIds.set(ref, d.security as string);
        } else if (typeof d.security === "string" && d.security.startsWith("#")) {
            d.security = grantIds.get(d.security);
        } else if (d.security === "") {
            d.security =
                t.kind === "convertible.issue"
                    ? assign(d.instrument === "note" ? "NOTE" : "SAFE")
                    : assign(prefixes.get(d.class as string) ?? "CS");
        }
        append(ctx, who, t.kind, t.date, d, t.memo, null, false);
    }
    const state: LedgerState = check(ctx);
    const at = stateOf(ctx, asOf);
    const checks: Check[] = [];
    for (const [k, e] of plan.expect.classes) {
        const computed = at.classes.get(k)?.outstanding ?? 0;
        checks.push({
            what: `${e.name}: shares outstanding`,
            source: e.outstanding,
            computed,
            matches: computed === e.outstanding,
        });
    }
    for (const [k, e] of plan.expect.pools) {
        const p = at.pools.get(k);
        const outstanding = p ? p.granted - p.returned - p.exercised : 0;
        checks.push({
            what: `${e.name}: awards outstanding`,
            source: e.outstanding,
            computed: outstanding,
            matches: outstanding === e.outstanding,
        });
        if (e.available !== null) {
            const available = p ? p.size - p.granted + p.returned : 0;
            checks.push({
                what: `${e.name}: available to grant`,
                source: e.available,
                computed: available,
                matches: available === e.available,
            });
        }
    }
    const vestingDifferences: string[] = [];
    for (const g of plan.expect.grants) {
        const id = grantIds.get(g.security) as string;
        const sec = at.securities.get(id);
        if (g.vested === null || sec?.type !== "grant") continue;
        const computed = grantVesting(sec, at, asOf).vested;
        if (computed !== g.vested)
            vestingDifferences.push(
                `${id}: the source says ${g.vested} vested on ${asOf}; capledger computes ${computed} from the schedule`,
            );
    }
    const table = capTable(at, asOf, holderNames(ctx));
    const principal = table.convertibles.reduce(
        (sum, c) => sum.add(parseDecimal(c.principal) ?? ZERO),
        ZERO,
    );
    const report: ImportReport = {
        source,
        asOf,
        holders: plan.holders.length,
        transactions: state.applied.length,
        checks,
        vestingDifferences,
        skipped: plan.skipped,
        convertibles: { count: table.convertibles.length, principal: principal.toFixed(2) },
        fullyDiluted: table.totals.fullyDiluted,
        ok: checks.every((c) => c.matches),
    };
    audit(ctx, who, "import", source, {
        asOf,
        transactions: report.transactions,
        holders: report.holders,
        ok: report.ok,
    });
    return report;
}
