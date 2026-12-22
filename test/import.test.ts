import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { CsvError, parseCsv } from "../src/importer/csv.ts";
import { exportFiles } from "../src/importer/export.ts";
import { applyPlan, ImportError, readFolder } from "../src/importer/index.ts";
import { seed, world } from "./helpers.ts";

const FIXTURE = new URL("./fixtures/import/", import.meta.url).pathname;
const AS_OF = "2025-06-30";

/** A copy of the fixture folder with one file's text changed. */
function variant(file?: string, change?: (text: string) => string): string {
    const dir = mkdtempSync(join(tmpdir(), "capledger-import-"));
    cpSync(FIXTURE, dir, { recursive: true });
    if (file && change)
        writeFileSync(join(dir, file), change(readFileSync(join(dir, file), "utf8")));
    return dir;
}

function cli(dataDir: string) {
    const io = { out: "", err: "" };
    const run = (...argv: string[]) =>
        main(argv, {
            env: { CAPLEDGER_DATA_DIR: dataDir },
            out: (t) => (io.out += t),
            err: (t) => (io.err += t),
        });
    return { io, run };
}

describe("CSV", () => {
    it("reads quotes, doubled quotes, CRLF and a BOM", () => {
        expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\nlast,\n')).toEqual([
            ["a", "b"],
            ["x, y", 'say "hi"'],
            ["last", ""],
        ]);
        expect(parseCsv('a\n"multi\nline"\n')).toEqual([["a"], ["multi\nline"]]);
        expect(() => parseCsv('a\n"never closed\n')).toThrow(CsvError);
    });
});

describe("import", () => {
    it("imports export-style files, every total matching the source", async () => {
        const w = world();
        const report = w.app.db.tx(() =>
            applyPlan(w.app.ctx, readFolder(FIXTURE, AS_OF), "carta", AS_OF),
        );
        expect(report.ok).toBe(true);
        expect(report.checks).toEqual([
            {
                what: "Common: shares outstanding",
                source: 8_512_000,
                computed: 8_512_000,
                matches: true,
            },
            {
                what: "Series Seed Preferred: shares outstanding",
                source: 1_500_000,
                computed: 1_500_000,
                matches: true,
            },
            {
                what: "2022 Stock Plan: awards outstanding",
                source: 188_000,
                computed: 188_000,
                matches: true,
            },
            {
                what: "2022 Stock Plan: available to grant",
                source: 1_000_000,
                computed: 1_000_000,
                matches: true,
            },
        ]);
        expect(report.vestingDifferences).toEqual([]);
        expect(report.skipped).toEqual([
            "shares.csv row 4: CS-3 is repurchased, not outstanding",
            "convertibles.csv row 4: SAFE-0 is converted, not outstanding",
        ]);
        expect(report).toMatchObject({
            holders: 7,
            fullyDiluted: 11_200_000,
            convertibles: { count: 2, principal: "300000.00" },
        });
        const audit = await w.ok("listAudit", { action: "import" });
        expect(audit.entries[0]).toMatchObject({ actor: "import:carta", subject: "carta" });
        const t = (await w.ok("getCapTable", { asOf: AS_OF })).capTable;
        expect(t.totals).toMatchObject({ outstanding: 10_012_000, fullyDiluted: 11_200_000 });
        expect(t.holders[0]).toMatchObject({
            name: "Maya Founder",
            fullyDiluted: 5_000_000,
            fullyDilutedPct: { text: "44.6428%" },
        });
        expect(
            t.convertibles.map(
                (c: {
                    security: string;
                    principal: string;
                    discount: string;
                    interestRate: string | null;
                }) => [c.security, c.principal, c.discount, c.interestRate],
            ),
        ).toEqual([
            ["NOTE-1", "50000", "15", "5"],
            ["SAFE-1", "250000", "20", null],
        ]);
        expect(t.convertibles[0].name).toBe("Friend, Old");
        const jane = (await w.ok("getSecurity", { security: "ES-1", asOf: AS_OF })).security;
        expect(jane).toMatchObject({
            quantity: 100_000,
            exercised: 12_000,
            outstanding: 88_000,
            grantType: "ISO",
            exercisePrice: "0.05",
            expires: "2032-02-28",
        });
        expect(jane.vested.vested).toBe(81_250);
        expect((await w.ok("verifyLedger")).ok).toBe(true);
    });

    it("leaves the database untouched on a dry run, and imports with --yes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "capledger-cli-"));
        const { io, run } = cli(dir);
        expect(await run("import", FIXTURE, "--from", "carta", "--as-of", AS_OF)).toBe(0);
        expect(io.err).toContain("Dry run: every total matches the source");
        io.out = "";
        expect(await run("list-transactions")).toBe(0);
        expect(JSON.parse(io.out).total).toBe(0);
        expect(await run("import", FIXTURE, "--from", "carta", "--as-of", AS_OF, "--yes")).toBe(0);
        expect(io.err).toContain("every total matches the source");
        io.out = "";
        await run("get-cap-table", "--as-of", AS_OF);
        expect(JSON.parse(io.out).capTable.totals.fullyDiluted).toBe(11_200_000);
        // A second import into the same ledger is refused.
        expect(await run("import", FIXTURE, "--from", "carta", "--as-of", AS_OF, "--yes")).toBe(1);
        expect(io.err).toContain("the ledger is not empty");
    });

    it("refuses the whole import when a total differs from the source", async () => {
        const dir = mkdtempSync(join(tmpdir(), "capledger-cli-"));
        const { io, run } = cli(dir);
        const off = variant("classes.csv", (t) => t.replace('"8,512,000"', '"8,512,001"'));
        expect(await run("import", off, "--from", "carta", "--as-of", AS_OF, "--yes")).toBe(1);
        expect(io.err).toContain(
            "MISMATCH Common: shares outstanding: the source says 8512001, the imported ledger has 8512000",
        );
        expect(io.err).toContain("Refused");
        io.out = "";
        await run("list-holders");
        expect(JSON.parse(io.out).holders).toEqual([]);
        const pool = variant("pools.csv", (t) => t.replace('"1,000,000"', '"999,999"'));
        expect(await run("import", pool, "--from", "carta", "--as-of", AS_OF, "--yes")).toBe(1);
        expect(io.err).toContain("MISMATCH 2022 Stock Plan: available to grant");
    });

    it("refuses rows that don't add up or don't read cleanly", () => {
        const expectRefusal = (dir: string, message: string) => {
            expect(() => readFolder(dir, AS_OF)).toThrow(ImportError);
            try {
                readFolder(dir, AS_OF);
            } catch (err) {
                expect((err as Error).message).toContain(message);
            }
        };
        expectRefusal(
            variant("grants.csv", (t) => t.replace('"88,000"', '"87,000"')),
            "grants.csv row 2: granted 100000 - exercised 12000 - cancelled 0 - expired 0 is 88000, but the row says 87000 outstanding",
        );
        expectRefusal(
            variant("classes.csv", (t) => t.replace("Outstanding Shares", "Something Else")),
            "an outstanding column is needed",
        );
        expectRefusal(
            variant("shares.csv", (t) => t.replace('"12,000"', "12000.5")),
            "shares must be a whole number, not 12000.5",
        );
        expectRefusal(
            variant("convertibles.csv", (t) => t.replace("20%", "0.2")),
            "discount 0.2 is ambiguous",
        );
        expectRefusal(
            variant("shares.csv", (t) => t.replace("04/02/2023", "2023-02-30")),
            "must be a date",
        );
        expectRefusal(
            variant("grants.csv", (t) => t.replace(",ISO,", ",Phantom,")),
            "award type PHANTOM is not ISO, NSO or RSU",
        );
        expectRefusal(
            variant("shares.csv", (t) => t.replace(",Series Seed Preferred,", ",Series Z,")),
            "share class Series Z is not in classes.csv",
        );
        expectRefusal(
            variant("shares.csv", (t) => t.replace("CS-4,", "CS-1,")),
            "security ID CS-1 appears twice",
        );
        expectRefusal(
            variant("shares.csv", (t) => t.replace("04/02/2023", "07/01/2025")),
            "is after the export date",
        );
        expectRefusal(
            variant("shares.csv", (t) =>
                t.replace('leo@example.com,Common,"3,500', 'maya@example.com,Common,"3,500'),
            ),
            "is called both Maya Founder and Leo Founder",
        );
    });

    it("refuses an import that breaks a ledger rule", () => {
        const w = world();
        const tight = variant("classes.csv", (t) => t.replace('"10,000,000"', '"9,000,000"'));
        expect(() =>
            w.app.db.tx(() => applyPlan(w.app.ctx, readFolder(tight, AS_OF), "carta", AS_OF)),
        ).toThrow(/only 9,000,000 are authorised/);
        expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")?.n).toBe(0);
    });

    it("reports vesting that differs from the source's own figure", () => {
        const w = world();
        const dir = variant("grants.csv", (t) => t.replace('"81,250"', '"81,000"'));
        const report = w.app.db.rollback(() =>
            applyPlan(w.app.ctx, readFolder(dir, AS_OF), "pulley", AS_OF),
        );
        expect(report.vestingDifferences).toEqual([
            "ES-1: the source says 81000 vested on 2025-06-30; capledger computes 81250 from the schedule",
        ]);
    });

    it("reads other tools' column names too", () => {
        const w = world();
        const dir = variant("shares.csv", (t) =>
            t.replace(
                "Certificate ID,Stakeholder Name,Stakeholder Email,Share Class,Quantity,Issue Date,Price Per Share,Status",
                "Security,Holder,Holder Email,Stock Class,Shares,Date Issued,Cost Per Share,Security Status",
            ),
        );
        writeFileSync(
            join(dir, "grants.csv"),
            readFileSync(join(dir, "grants.csv"), "utf8").replace(
                "Option ID,Stakeholder Name,Stakeholder Email,Equity Plan,Grant Type,Grant Date,Quantity Granted,Exercised,Cancelled,Expired,Outstanding,Exercise Price,Expiration Date,Vesting Start Date,Vesting Period Months,Cliff Months,Vesting Frequency,Vested",
                "Award ID,Holder,Holder Email,Plan,Award Type,Date Granted,Granted,Exercised,Forfeited,Expired,Quantity Outstanding,Strike Price,Expiry Date,VCD,Vesting Duration Months,Vesting Cliff Months,Frequency,Vested Options",
            ),
        );
        const report = w.app.db.rollback(() =>
            applyPlan(w.app.ctx, readFolder(dir, AS_OF), "pulley", AS_OF),
        );
        expect(report.ok).toBe(true);
        expect(report.fullyDiluted).toBe(11_200_000);
    });
});

describe("export", () => {
    it("round-trips: exporting and importing reproduces every figure", async () => {
        const w = world();
        const { ada, ben, cy, vc } = await seed(w);
        await w.ok("createClass", {
            date: "2024-06-01",
            name: "Series A Preferred",
            kind: "preferred",
            authorized: 2_000_000,
            class: "series-a",
            prefix: "PA",
            originalIssuePrice: "2.00",
            conversionRatio: "1",
        });
        await w.ok("issueShares", {
            date: "2024-06-01",
            holder: vc,
            class: "series-a",
            quantity: 750_000,
            pricePerShare: "2.00",
        });
        await w.ok("transferShares", {
            security: "CS-2",
            date: "2024-07-01",
            quantity: 250_000,
            to: ada,
        });
        await w.ok("exerciseAward", { security: "OPT-1", date: "2025-02-15", quantity: 10_000 });
        await w.ok("cancelSecurity", { security: "OPT-1", date: "2025-03-01", quantity: 5000 });
        await w.ok("grantAward", {
            date: "2024-09-01",
            holder: ben,
            pool: "plan",
            quantity: 2400,
            type: "RSU",
            vestingMonths: 12,
            vestingFrequency: "quarterly",
        });
        await w.ok("issueConvertible", {
            date: "2024-10-01",
            holder: cy,
            instrument: "note",
            principal: "25000",
            interestRate: "8",
            cap: "20000000",
            maturity: "2026-10-01",
        });
        const asOf = "2025-06-01";
        const before = (await w.ok("getCapTable", { asOf })).capTable;

        const dir = mkdtempSync(join(tmpdir(), "capledger-export-"));
        for (const [name, text] of Object.entries(exportFiles(w.app.ctx, asOf)))
            writeFileSync(join(dir, name), text);
        const fresh = world();
        const report = fresh.app.db.tx(() =>
            applyPlan(fresh.app.ctx, readFolder(dir, asOf), "csv", asOf),
        );
        expect(report.ok, JSON.stringify(report.checks)).toBe(true);
        expect(report.vestingDifferences).toEqual([]);
        const after = (await fresh.ok("getCapTable", { asOf })).capTable;
        const shape = (t: typeof before) => ({
            totals: t.totals,
            holders: t.holders.map(
                (h: {
                    name: string;
                    shares: unknown;
                    awards: number;
                    fullyDilutedPct: unknown;
                }) => [h.name, h.shares, h.awards, h.fullyDilutedPct],
            ),
            pools: t.pools.map(
                (p: { name: string; size: number; outstanding: number; available: number }) => [
                    p.name,
                    p.size,
                    p.outstanding,
                    p.available,
                ],
            ),
            classes: t.classes.map(
                (c: { name: string; authorized: number; outstanding: number }) => [
                    c.name,
                    c.authorized,
                    c.outstanding,
                ],
            ),
            convertibles: t.convertibles.map(
                (c: {
                    security: string;
                    principal: string;
                    accruedInterest: string;
                    cap: string | null;
                }) => [c.security, c.principal, c.accruedInterest, c.cap],
            ),
        });
        expect(shape(after)).toEqual(shape(before));
        // The exported files never overwrite an earlier export.
        const { io, run } = cli(w.dir);
        w.app.db.close();
        expect(await run("export", dir, "--as-of", asOf)).toBe(1);
        expect(io.err).toContain("already has export files");
    });
});

describe("formula-safe names", () => {
    it("round-trip names that start with -, @, = or +", async () => {
        const w = world();
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 1000,
            class: "common",
        });
        for (const name of [
            "-Dash Holdings",
            "@home LLC",
            "=Equal Partners",
            "+Plus Fund",
            "'Quoted' Trust",
        ]) {
            const id = (await w.ok("createHolder", { name })).holder.id;
            await w.ok("issueShares", {
                date: "2024-01-01",
                holder: id,
                class: "common",
                quantity: 10,
                pricePerShare: "0",
            });
        }
        const dir = mkdtempSync(join(tmpdir(), "capledger-export-"));
        const files = exportFiles(w.app.ctx, "2024-06-01");
        expect(files["shares.csv"]).toContain("'-Dash Holdings");
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
        const fresh = world();
        expect(
            fresh.app.db.tx(() =>
                applyPlan(fresh.app.ctx, readFolder(dir, "2024-06-01"), "csv", "2024-06-01"),
            ).ok,
        ).toBe(true);
        const names = (await fresh.ok("listHolders")).holders
            .map((h: { name: string }) => h.name)
            .sort();
        expect(names).toEqual([
            "'Quoted' Trust",
            "+Plus Fund",
            "-Dash Holdings",
            "=Equal Partners",
            "@home LLC",
        ]);
    });
});
