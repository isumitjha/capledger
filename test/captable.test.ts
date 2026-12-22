import { describe, expect, it } from "vitest";
import { seed, staffBrowser, type World, world } from "./helpers.ts";

async function holders(w: World, ...names: string[]) {
    const ids: number[] = [];
    for (const name of names) ids.push((await w.ok("createHolder", { name })).holder.id);
    return ids;
}

describe("cap table", () => {
    it("adds percentages to exactly 100% with the rounding remainder shown", async () => {
        const w = world();
        const [a, b, c] = await holders(w, "A", "B", "C");
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        for (const h of [a, b, c])
            await w.ok("issueShares", {
                date: "2024-01-01",
                holder: h,
                class: "common",
                quantity: 1,
                pricePerShare: "0",
            });
        const t = (await w.ok("getCapTable", { asOf: "2024-01-01" })).capTable;
        expect(
            t.holders.map((r: { fullyDilutedPct: { text: string } }) => r.fullyDilutedPct.text),
        ).toEqual(["33.3333%", "33.3333%", "33.3333%"]);
        expect(t.totals.fullyDilutedRemainder.text).toBe("0.0001%");
        expect(t.totals.outstandingRemainder.text).toBe("0.0001%");
        const units = t.holders.reduce(
            (s: bigint, r: { fullyDilutedPct: { units: string } }) =>
                s + BigInt(r.fullyDilutedPct.units),
            0n,
        );
        expect(units + BigInt(t.totals.fullyDilutedRemainder.units)).toBe(1_000_000n);
    });

    it("counts outstanding and fully diluted shares (hand-computed)", async () => {
        const w = world();
        await seed(w);
        // On 1 Jun 2025: founders 4.5M each; Cy's 48,000 options (all of them, vested or not);
        // the pool has 1,000,000 - 48,000 = 952,000 available; the SAFE is not counted.
        const t = (await w.ok("getCapTable", { asOf: "2025-06-01" })).capTable;
        expect(t.totals).toMatchObject({ outstanding: 9_000_000, fullyDiluted: 10_000_000 });
        const rows = t.holders.map(
            (r: {
                name: string;
                fullyDiluted: number;
                fullyDilutedPct: { text: string };
                outstandingPct: { text: string };
            }) => [r.name, r.fullyDiluted, r.fullyDilutedPct.text, r.outstandingPct.text],
        );
        expect(rows).toEqual([
            ["Ada Founder", 4_500_000, "45.0000%", "50.0000%"],
            ["Ben Founder", 4_500_000, "45.0000%", "50.0000%"],
            ["Cy Employee", 48_000, "0.4800%", "0.0000%"],
        ]);
        expect(t.pools[0]).toMatchObject({
            available: 952_000,
            fullyDilutedPct: { text: "9.5200%" },
        });
        expect(t.totals.fullyDilutedRemainder.text).toBe("0.0000%");
        expect(t.convertibles).toEqual([
            expect.objectContaining({
                security: "SAFE-1",
                principal: "500000",
                cap: "10000000",
                discount: "20",
                postMoney: true,
            }),
        ]);
        // Before the pool existed, the table is just the founders.
        const early = (await w.ok("getCapTable", { asOf: "2024-01-14" })).capTable;
        expect(early.totals).toMatchObject({ outstanding: 9_000_000, fullyDiluted: 9_000_000 });
        expect(early.pools).toEqual([]);
    });

    it("counts preferred shares as converted, rounding down per holder", async () => {
        const w = world();
        const [a, b] = await holders(w, "A", "B");
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Series A",
            kind: "preferred",
            authorized: 100,
            class: "a",
            prefix: "PA",
            originalIssuePrice: "1.25",
            conversionRatio: "1.5",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: a,
            class: "common",
            quantity: 10,
            pricePerShare: "0",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: b,
            class: "a",
            quantity: 3,
            pricePerShare: "1.25",
        });
        const t = (await w.ok("getCapTable", { asOf: "2024-01-01" })).capTable;
        // 3 x 1.5 = 4.5 common shares, rounded down to 4.
        expect(t.holders.find((r: { name: string }) => r.name === "B")).toMatchObject({
            shares: { a: 3 },
            outstanding: 4,
        });
        expect(t.classes.find((c: { key: string }) => c.key === "a")).toMatchObject({
            outstanding: 3,
            asConverted: 4,
        });
        expect(t.totals.outstanding).toBe(14);
    });

    it("shows the cap table as it was recorded on an earlier day", async () => {
        const w = world();
        const [a] = await holders(w, "A");
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: a,
            class: "common",
            quantity: 10,
            pricePerShare: "0",
        });
        w.now.ms = Date.parse("2025-07-01T09:00:00Z");
        // Recorded in July, backdated to January.
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: a,
            class: "common",
            quantity: 5,
            pricePerShare: "0",
        });
        expect(
            (await w.ok("getCapTable", { asOf: "2024-06-30" })).capTable.totals.outstanding,
        ).toBe(15);
        const known = await w.ok("getCapTable", { asOf: "2024-06-30", knownOn: "2025-06-30" });
        expect(known.knownOn).toBe("2025-06-30");
        expect(known.capTable.totals.outstanding).toBe(10);
    });

    it("explains every holding with the transactions behind it", async () => {
        const w = world();
        const { ada, ben } = await seed(w);
        await w.ok("transferShares", {
            security: "CS-1",
            date: "2025-01-15",
            quantity: 500_000,
            to: ben,
        });
        const detail = await w.ok("getHolder", { holder: ada, asOf: "2025-06-01" });
        expect(detail.securities).toHaveLength(1);
        expect(
            detail.securities[0].history.map((e: { txn: number; delta: number; note: string }) => [
                e.txn,
                e.delta,
                e.note,
            ]),
        ).toEqual([
            [2, 4_500_000, "issued"],
            [7, -500_000, "transferred to CS-3"],
        ]);
        expect(detail.securities[0].outstanding).toBe(4_000_000);
    });

    it("works out exactly what exercising the vested options costs", async () => {
        const w = world();
        const { cy } = await seed(w);
        await w.ok("grantAward", {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 4_800,
            type: "NSO",
            exercisePrice: "0.01234",
            vestingMonths: 48,
        });
        await w.ok("grantAward", {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 1_000,
            type: "RSU",
        });
        const vested = async (security: string, asOf: string) =>
            (await w.ok("getSecurity", { security, asOf })).security.vested;
        // OPT-2 vests 100 a month from 1 Feb 2024: 700 by 1 Sep 2024, x $0.01234 = $8.638.
        expect(await vested("OPT-2", "2024-09-01")).toMatchObject({
            exercisable: 700,
            exerciseCost: "8.638",
        });
        // OPT-1: 12,000 at the cliff on 1 Feb 2025, x $0.10 = $1,200; less once some are exercised.
        expect(await vested("OPT-1", "2025-02-01")).toMatchObject({ exerciseCost: "1200" });
        await w.ok("exerciseAward", { security: "OPT-1", date: "2025-02-01", quantity: 11_999 });
        expect(await vested("OPT-1", "2025-02-01")).toMatchObject({
            exercisable: 1,
            exerciseCost: "0.1",
        });
        // Before the cliff nothing can be exercised; RSUs have no exercise price.
        expect(await vested("OPT-1", "2025-01-31")).toMatchObject({ exerciseCost: "0" });
        expect(await vested("RSU-1", "2025-01-31")).toMatchObject({ exerciseCost: null });
        const b = await staffBrowser(w, "viewer");
        const page = await (await b.b.get("/admin/securities/OPT-2?asOf=2024-09-01")).text();
        expect(page).toContain("which cost $8.638 to exercise");
    });

    it("exports outstanding SAFEs and notes with the cap table, as the page lists them", async () => {
        const w = world();
        const { vc } = await seed(w);
        await w.ok("issueConvertible", {
            date: "2024-01-01",
            holder: vc,
            instrument: "note",
            principal: "100000",
            interestRate: "6",
            cap: "4000000",
            mfn: true,
            maturity: "2026-01-01",
        });
        await w.ok("issueConvertible", {
            date: "2024-04-01",
            holder: vc,
            instrument: "safe",
            principal: "50000",
            postMoney: false,
        });
        await w.ok("authorizeShares", {
            class: "common",
            date: "2024-06-01",
            authorized: 11_000_000,
        });
        await w.ok("convertConvertible", {
            security: "SAFE-2",
            date: "2024-06-01",
            class: "common",
            quantity: 50_000,
            pricePerShare: "1",
        });
        const lines = (await w.ok("exportCapTable", { asOf: "2025-01-01" })).csv.split("\r\n");
        const at = lines.indexOf("SAFEs and convertible notes (not in the counts above)");
        expect(lines[at - 1]).toBe("");
        // 366 days of 6% on 100,000 to 2025-01-01: 6,016.43. SAFE-2 converted, so it is left out.
        expect(lines.slice(at + 1, at + 4)).toEqual([
            "ID,Holder,Issued,Amount,Interest to date,Cap,Discount %,Terms",
            'NOTE-1,Seed Fund LP,2024-01-01,100000,6016.43,4000000,,"note, 6% a year, matures 2026-01-01, MFN"',
            "SAFE-1,Seed Fund LP,2024-03-01,500000,,10000000,20,post-money SAFE",
        ]);
        expect(lines[at + 4]).toMatch(/^Ledger: 10 transactions; newest hash [0-9a-f]{64}$/);
        // Before any was issued there is no such section.
        const early = (await w.ok("exportCapTable", { asOf: "2023-12-31" })).csv;
        expect(early).not.toContain("SAFEs and convertible notes");
    });

    it("exports CSV that a spreadsheet can't turn into a formula", async () => {
        const w = world();
        const [a] = await holders(w, '=HYPERLINK("http://x.example","click")');
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: a,
            class: "common",
            quantity: 10,
            pricePerShare: "0",
        });
        const { csv, filename } = await w.ok("exportCapTable", { asOf: "2024-01-01" });
        expect(filename).toBe("cap-table-2024-01-01.csv");
        expect(csv).toContain(`"'=HYPERLINK(""http://x.example"",""click"")"`);
        expect(csv.split("\r\n")[0]).toBe(
            "Holder,Common shares,Outstanding (as converted),Outstanding %,Options and RSUs,Fully diluted,Fully diluted %",
        );
        expect(csv).toContain("Total,10,10,100.0000%,0,10,100.0000%");
        const ledger = (await w.ok("exportLedger")).csv as string;
        expect(ledger.split("\r\n")).toHaveLength(4);
    });
});
