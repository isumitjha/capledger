import { describe, expect, it } from "vitest";
import { OPERATOR, seed, world } from "./helpers.ts";

describe("ledger invariants", () => {
    it("never lets issued shares plus pool reserves exceed what is authorised", async () => {
        const w = world();
        const h = (await w.ok("createHolder", { name: "A" })).holder.id;
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 1000,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: h,
            class: "common",
            quantity: 900,
            pricePerShare: "0",
        });
        const pool = await w.call(OPERATOR, "createPool", {
            date: "2024-01-02",
            name: "Plan",
            class: "common",
            size: 200,
        });
        expect(pool.status).toBe(409);
        expect(pool.data.error).toContain(
            "would need 1,100 shares (900 outstanding + 200 reserved for option pools) but only 1,000 are authorised",
        );
        const more = await w.call(OPERATOR, "issueShares", {
            date: "2024-01-02",
            holder: h,
            class: "common",
            quantity: 101,
            pricePerShare: "0",
        });
        expect(more.status).toBe(409);
        await w.ok("authorizeShares", { class: "common", date: "2024-01-02", authorized: 1100 });
        await w.ok("createPool", {
            date: "2024-01-03",
            name: "Plan",
            class: "common",
            size: 200,
            pool: "plan",
        });
        // Shrinking authorised below what is committed is refused too.
        expect(
            (
                await w.call(OPERATOR, "authorizeShares", {
                    class: "common",
                    date: "2024-01-04",
                    authorized: 1099,
                })
            ).status,
        ).toBe(409);
        // A backdated authorisation cut that the later pool would break is refused.
        const back = await w.call(OPERATOR, "authorizeShares", {
            class: "common",
            date: "2024-01-02",
            authorized: 1000,
        });
        expect(back.status).toBe(409);
        expect(back.data.error).toMatch(/pool\.create on 2024-01-03/);
    });

    it("never lets a holding go negative, including through backdated transactions", async () => {
        const w = world();
        const a = (await w.ok("createHolder", { name: "A" })).holder.id;
        const b = (await w.ok("createHolder", { name: "B" })).holder.id;
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 10_000,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: a,
            class: "common",
            quantity: 1000,
            pricePerShare: "0.01",
        });
        expect(
            (
                await w.call(OPERATOR, "transferShares", {
                    security: "CS-1",
                    date: "2024-02-01",
                    quantity: 1001,
                    to: b,
                })
            ).status,
        ).toBe(409);
        await w.ok("transferShares", {
            security: "CS-1",
            date: "2024-06-01",
            quantity: 600,
            to: b,
        });
        // Repurchasing 500 in March would leave only 500 for June's transfer of 600.
        const r = await w.call(OPERATOR, "repurchaseShares", {
            security: "CS-1",
            date: "2024-03-01",
            quantity: 500,
            pricePerShare: "0.01",
        });
        expect(r.status).toBe(409);
        expect(r.data.error).toMatch(
            /share\.transfer on 2024-06-01.*holds 500 shares; can't transfer 600/,
        );
        // Shares can't be used before they exist.
        const early = await w.call(OPERATOR, "transferShares", {
            security: "CS-1",
            date: "2023-12-31",
            quantity: 1,
            to: b,
        });
        expect(early.status).toBe(409);
        expect(early.data.error).toContain("CS-1 does not exist yet");
        const table = (await w.ok("getCapTable", { asOf: "2024-12-31" })).capTable;
        expect(
            table.holders.map((x: { name: string; outstanding: number }) => [
                x.name,
                x.outstanding,
            ]),
        ).toEqual([
            ["B", 600],
            ["A", 400],
        ]);
    });

    it("corrects mistakes with reversals, never edits, and keeps both in the ledger", async () => {
        const w = world();
        const a = (await w.ok("createHolder", { name: "A" })).holder.id;
        const b = (await w.ok("createHolder", { name: "B" })).holder.id;
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 10_000,
            class: "common",
        });
        const issue = (
            await w.ok("issueShares", {
                date: "2024-01-01",
                holder: a,
                class: "common",
                quantity: 1000,
                pricePerShare: "0",
            })
        ).transaction;
        const transfer = (
            await w.ok("transferShares", {
                security: "CS-1",
                date: "2024-02-01",
                quantity: 300,
                to: b,
            })
        ).transaction;
        // The issuance can't go while the transfer depends on it.
        const blocked = await w.call(OPERATOR, "reverseTransaction", {
            transaction: issue.id,
            reason: "wrong holder",
        });
        expect(blocked.status).toBe(409);
        expect(blocked.data.error).toContain("CS-1 does not exist yet");
        await w.ok("reverseTransaction", { transaction: transfer.id, reason: "never happened" });
        await w.ok("reverseTransaction", { transaction: issue.id, reason: "wrong holder" });
        expect(
            (
                await w.call(OPERATOR, "reverseTransaction", {
                    transaction: issue.id,
                    reason: "again",
                })
            ).status,
        ).toBe(400);
        const list = (await w.ok("listTransactions")).transactions;
        expect(list.map((t: { kind: string }) => t.kind)).toEqual([
            "reversal",
            "reversal",
            "share.transfer",
            "share.issue",
            "class.create",
        ]);
        expect(list[3].reversedBy).toBe(list[0].id);
        expect(
            (
                await w.call(OPERATOR, "reverseTransaction", {
                    transaction: list[0].id,
                    reason: "undo",
                })
            ).status,
        ).toBe(400);
        const table = (await w.ok("getCapTable", { asOf: "2024-12-31" })).capTable;
        expect(table.holders).toEqual([]);
        expect(table.totals.outstanding).toBe(0);
        // The reversed IDs are never handed out again.
        const again = (
            await w.ok("issueShares", {
                date: "2024-01-01",
                holder: b,
                class: "common",
                quantity: 1000,
                pricePerShare: "0",
            })
        ).transaction;
        expect(again.data.security).toBe("CS-3");
        expect(
            (
                await w.call(OPERATOR, "issueShares", {
                    date: "2024-01-01",
                    holder: b,
                    class: "common",
                    quantity: 1,
                    pricePerShare: "0",
                    security: "CS-1",
                })
            ).status,
        ).toBe(400);
    });

    it("refuses UPDATE and DELETE on the ledger and the audit log at the database", async () => {
        const w = world();
        await seed(w);
        expect(() =>
            w.app.db.run("UPDATE transactions SET date = '2020-01-01' WHERE id = 1"),
        ).toThrow(/append-only/);
        expect(() => w.app.db.run("DELETE FROM transactions WHERE id = 2")).toThrow(/append-only/);
        expect(() => w.app.db.run("DELETE FROM audit")).toThrow(/append-only/);
        expect((await w.ok("verifyLedger")).ok).toBe(true);
    });

    it("detects a row changed behind its back through the hash chain", async () => {
        const w = world();
        await seed(w);
        expect(await w.ok("verifyLedger")).toMatchObject({
            ok: true,
            transactions: 6,
            rulesOk: true,
        });
        w.app.db.sql.exec("DROP TRIGGER transactions_no_update");
        w.app.db.run(
            `UPDATE transactions SET data = replace(data, '4500000', '9500000') WHERE id = 2`,
        );
        expect(await w.ok("verifyLedger")).toMatchObject({ ok: false, brokenAt: 2 });
    });

    it("leaves nothing behind after a dry run", async () => {
        const w = world();
        const h = (await w.ok("createHolder", { name: "A" })).holder.id;
        const dry = await w.ok("createClass", {
            date: "2024-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            dryRun: true,
        });
        expect(dry.dryRun).toBe(true);
        expect(dry.result.transaction.kind).toBe("class.create");
        expect((await w.ok("listTransactions")).total).toBe(0);
        expect(
            (
                await w.call(OPERATOR, "issueShares", {
                    date: "2024-01-01",
                    holder: h,
                    class: "common",
                    quantity: 1,
                    pricePerShare: "0",
                    dryRun: true,
                })
            ).status,
        ).toBe(400);
    });

    it("keeps awards within the pool and returns cancelled and expired ones to it", async () => {
        const w = world();
        const { cy } = await seed(w);
        const over = await w.call(OPERATOR, "grantAward", {
            date: "2024-03-01",
            holder: cy,
            pool: "plan",
            quantity: 952_001,
            type: "NSO",
            exercisePrice: "0.1",
        });
        expect(over.status).toBe(409);
        expect(over.data.error).toContain("has 952,000 available; can't grant 952,001");
        await w.ok("cancelSecurity", { security: "OPT-1", date: "2025-03-01", quantity: 24_000 });
        await w.ok("expireAward", { security: "OPT-1", date: "2025-06-01", quantity: 1000 });
        const pool = (await w.ok("getCapTable", { asOf: "2025-06-01" })).capTable.pools[0];
        expect(pool).toMatchObject({
            size: 1_000_000,
            outstanding: 23_000,
            exercised: 0,
            available: 977_000,
        });
        expect(
            (
                await w.call(OPERATOR, "resizePool", {
                    pool: "plan",
                    date: "2025-06-02",
                    size: 22_999,
                })
            ).status,
        ).toBe(409);
        await w.ok("resizePool", { pool: "plan", date: "2025-06-02", size: 23_000 });
    });

    it("exercises only vested options unless early exercise is allowed", async () => {
        const w = world();
        const { cy } = await seed(w);
        // 48,000 over 48 months, 12-month cliff from 1 Feb 2024: 12,000 vest on 1 Feb 2025.
        const tooEarly = await w.call(OPERATOR, "exerciseAward", {
            security: "OPT-1",
            date: "2025-01-31",
            quantity: 1,
        });
        expect(tooEarly.status).toBe(409);
        expect(tooEarly.data.error).toContain("has 0 vested and unexercised on 2025-01-31");
        expect(
            (
                await w.call(OPERATOR, "exerciseAward", {
                    security: "OPT-1",
                    date: "2025-02-01",
                    quantity: 12_001,
                })
            ).status,
        ).toBe(409);
        const ex = await w.ok("exerciseAward", {
            security: "OPT-1",
            date: "2025-02-01",
            quantity: 12_000,
        });
        expect(ex.transaction.data.newSecurity).toBe("CS-3");
        const sec = (await w.ok("getSecurity", { security: "OPT-1", asOf: "2025-03-01" })).security;
        expect(sec.vested).toMatchObject({ vested: 13_000, exercisable: 1000, unvestedShares: 0 });
        const shares = (await w.ok("getSecurity", { security: "CS-3", asOf: "2025-03-01" }))
            .security;
        expect(shares).toMatchObject({ outstanding: 12_000, pricePerShare: "0.1", from: "OPT-1" });
        // Early exercise: shares held but unvested are reported, and repurchase brings them back.
        await w.ok("grantAward", {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 4800,
            type: "NSO",
            exercisePrice: "0.10",
            vestingMonths: 48,
            cliffMonths: 12,
            earlyExercise: true,
        });
        await w.ok("exerciseAward", { security: "OPT-2", date: "2024-02-01", quantity: 4800 });
        const early = (await w.ok("getSecurity", { security: "OPT-2", asOf: "2025-02-01" }))
            .security;
        expect(early.vested).toMatchObject({ vested: 1200, exercisable: 0, unvestedShares: 3600 });
        await w.ok("repurchaseShares", {
            security: "CS-4",
            date: "2025-02-15",
            quantity: 3600,
            pricePerShare: "0.10",
        });
        const after = (await w.ok("getSecurity", { security: "OPT-2", asOf: "2026-02-01" }))
            .security;
        expect(after.vested.unvestedShares).toBe(0);
    });

    it("refuses exercise after expiry and RSUs with exercise prices", async () => {
        const w = world();
        const { cy } = await seed(w);
        await w.ok("grantAward", {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 100,
            type: "NSO",
            exercisePrice: "0.1",
            expires: "2024-12-31",
        });
        const late = await w.call(OPERATOR, "exerciseAward", {
            security: "OPT-2",
            date: "2025-01-01",
            quantity: 1,
        });
        expect(late.data.error).toContain("expired on 2024-12-31");
        expect(
            (
                await w.call(OPERATOR, "grantAward", {
                    date: "2024-02-01",
                    holder: cy,
                    pool: "plan",
                    quantity: 1,
                    type: "RSU",
                    exercisePrice: "1",
                })
            ).status,
        ).toBe(400);
        const rsu = await w.ok("grantAward", {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 10,
            type: "RSU",
        });
        expect(rsu.transaction.data.security).toBe("RSU-1");
        expect(rsu.transaction.data.exercisePrice).toBe("0");
    });

    it("converts a SAFE once, into authorised shares", async () => {
        const w = world();
        await seed(w);
        await w.ok("createClass", {
            date: "2025-01-01",
            name: "Series A Preferred",
            kind: "preferred",
            authorized: 3_000_000,
            class: "series-a",
            prefix: "PA",
            originalIssuePrice: "1.00",
        });
        const tooMany = await w.call(OPERATOR, "convertConvertible", {
            security: "SAFE-1",
            date: "2025-01-01",
            class: "series-a",
            quantity: 3_000_001,
            pricePerShare: "0.5",
        });
        expect(tooMany.status).toBe(409);
        const conv = await w.ok("convertConvertible", {
            security: "SAFE-1",
            date: "2025-01-01",
            class: "series-a",
            quantity: 1_000_000,
            pricePerShare: "0.5",
        });
        expect(conv.transaction.data.newSecurity).toBe("PA-1");
        const again = await w.call(OPERATOR, "convertConvertible", {
            security: "SAFE-1",
            date: "2025-02-01",
            class: "series-a",
            quantity: 1,
            pricePerShare: "0.5",
        });
        expect(again.data.error).toContain("SAFE-1 is already converted");
        const table = (await w.ok("getCapTable", { asOf: "2025-01-01" })).capTable;
        expect(table.convertibles).toEqual([]);
        expect(
            table.holders.find((x: { name: string }) => x.name === "Seed Fund LP").shares,
        ).toEqual({ "series-a": 1_000_000 });
        // Before the conversion date it is still a SAFE.
        expect(
            (await w.ok("getCapTable", { asOf: "2024-12-31" })).capTable.convertibles,
        ).toHaveLength(1);
    });

    it("validates inputs before anything reaches the ledger", async () => {
        const w = world();
        const h = (await w.ok("createHolder", { name: "A" })).holder.id;
        const bad = async (op: string, params: Record<string, unknown>, message: RegExp) => {
            const r = await w.call(OPERATOR, op, params);
            expect(r.status, JSON.stringify(r.data)).toBe(400);
            expect(r.data.error).toMatch(message);
        };
        await bad(
            "createClass",
            { date: "2023-02-29", name: "C", kind: "common", authorized: 1 },
            /real date/,
        );
        await bad(
            "createClass",
            { date: "2024-01-01", name: "C", kind: "common", authorized: 1.5 },
            /whole number/,
        );
        await bad(
            "createClass",
            {
                date: "2024-01-01",
                name: "C",
                kind: "common",
                authorized: 1,
                originalIssuePrice: "1",
            },
            /preferred classes only/,
        );
        await w.ok("createClass", {
            date: "2024-01-01",
            name: "C",
            kind: "common",
            authorized: 100,
            class: "c",
        });
        await bad(
            "issueShares",
            { date: "2024-01-01", holder: h, class: "c", quantity: 1, pricePerShare: "1e-4" },
            /plain decimal/,
        );
        await bad(
            "issueShares",
            { date: "2024-01-01", holder: 99, class: "c", quantity: 1, pricePerShare: "0" },
            /no holder 99/,
        );
        await bad(
            "issueShares",
            {
                date: "2024-01-01",
                holder: h,
                class: "c",
                quantity: 1,
                pricePerShare: "0",
                vestingMonths: 50,
                vestingFrequency: "quarterly",
            },
            /multiple of 3/,
        );
        await bad(
            "issueShares",
            {
                date: "2024-01-01",
                holder: h,
                class: "c",
                quantity: 1,
                pricePerShare: "0",
                security: "x y",
            },
            /security IDs/,
        );
        await bad(
            "issueConvertible",
            {
                date: "2024-01-01",
                holder: h,
                instrument: "safe",
                principal: "100",
                interestRate: "5",
            },
            /notes only/,
        );
        await bad(
            "issueConvertible",
            {
                date: "2024-01-01",
                holder: h,
                instrument: "safe",
                principal: "100",
                discount: "120",
            },
            /above 100/,
        );
        await bad(
            "issueConvertible",
            { date: "2024-01-01", holder: h, instrument: "note", principal: "0" },
            /above zero/,
        );
        await bad("reverseTransaction", { transaction: 1, reason: "   " }, /reason is required/);
        await bad(
            "createClass",
            { date: "2024-01-01", name: "C", kind: "common", authorized: 1, unknown: 1 },
            /unknown parameter/,
        );
        const ratio = await w.call(OPERATOR, "createClass", {
            date: "2024-01-01",
            name: "P",
            kind: "preferred",
            authorized: 1,
            conversionRatio: "1001",
        });
        expect(ratio.status).toBe(409);
        expect(ratio.data.error).toContain("at most 1000");
    });
});

describe("vesting after termination", () => {
    it("stops vesting when it ends and never counts cancelled awards as vested", async () => {
        const w = world();
        const { cy } = await seed(w);
        const grant = {
            date: "2024-02-01",
            holder: cy,
            pool: "plan",
            quantity: 4800,
            type: "NSO",
            exercisePrice: "0.10",
            vestingMonths: 48,
            cliffMonths: 12,
        };
        await w.ok("grantAward", grant); // OPT-2
        // Terminated at 12 months, with 1,200 vested: the 3,600 unvested are cancelled.
        await w.ok("cancelSecurity", { security: "OPT-2", date: "2025-02-01", quantity: 3600 });
        const later = (await w.ok("getSecurity", { security: "OPT-2", asOf: "2026-02-01" }))
            .security;
        expect(later.vested).toMatchObject({
            quantity: 4800,
            vested: 1200,
            unvested: 0,
            exercisable: 1200,
            vestingEnded: "2025-02-01",
        });
        await w.ok("exerciseAward", { security: "OPT-2", date: "2026-02-01", quantity: 1200 });
        // A cancellation while the holder keeps vesting: capped, not stopped.
        await w.ok("grantAward", grant); // OPT-3
        await w.ok("cancelSecurity", {
            security: "OPT-3",
            date: "2024-08-01",
            quantity: 1000,
            stopsVesting: false,
        });
        const kept = (await w.ok("getSecurity", { security: "OPT-3", asOf: "2026-02-01" }))
            .security;
        expect(kept.vested).toMatchObject({ vested: 2400, unvested: 1400, vestingEnded: null });
        expect(
            (await w.ok("getSecurity", { security: "OPT-3", asOf: "2028-02-01" })).security.vested
                .vested,
        ).toBe(3800);
        // Terminated at 12 months but only 1,000 cancelled: 3,800 stay outstanding, and only the
        // 1,200 vested by then can be exercised, however late.
        await w.ok("grantAward", grant); // OPT-4
        await w.ok("cancelSecurity", { security: "OPT-4", date: "2025-02-01", quantity: 1000 });
        const over = await w.call(OPERATOR, "exerciseAward", {
            security: "OPT-4",
            date: "2027-02-01",
            quantity: 1201,
        });
        expect(over.data.error).toContain("OPT-4 has 1,200 vested and unexercised on 2027-02-01");
    });

    it("stops restricted shares vesting at a repurchase", async () => {
        const w = world();
        const { cy } = await seed(w);
        await w.ok("authorizeShares", {
            class: "common",
            date: "2024-01-01",
            authorized: 11_000_000,
        });
        await w.ok("issueShares", {
            date: "2024-02-01",
            holder: cy,
            class: "common",
            quantity: 4800,
            pricePerShare: "0.0001",
            vestingMonths: 48,
            cliffMonths: 12,
        });
        await w.ok("repurchaseShares", {
            security: "CS-3",
            date: "2025-02-01",
            quantity: 3600,
            pricePerShare: "0.0001",
        });
        const sec = (await w.ok("getSecurity", { security: "CS-3", asOf: "2026-02-01" })).security;
        expect(sec.vested).toMatchObject({
            vested: 1200,
            unvested: 0,
            unvestedShares: 0,
            vestingEnded: "2025-02-01",
        });
    });
});

describe("no certificate or award below zero", () => {
    it("refuses taking back more than is held or outstanding", async () => {
        const w = world();
        await seed(w);
        const no = async (op: string, params: Record<string, unknown>, message: string) => {
            const r = await w.call(OPERATOR, op, params);
            expect(r.status, JSON.stringify(r.data)).toBe(409);
            expect(r.data.error).toContain(message);
        };
        await no(
            "repurchaseShares",
            { security: "CS-1", date: "2025-01-01", quantity: 4_500_001, pricePerShare: "0" },
            "CS-1 holds 4,500,000 shares; can't take back 4,500,001",
        );
        await no(
            "cancelSecurity",
            { security: "CS-1", date: "2025-01-01", quantity: 4_500_001 },
            "can't take back 4,500,001",
        );
        await w.ok("grantAward", {
            date: "2024-02-01",
            holder: 3,
            pool: "plan",
            quantity: 100,
            type: "NSO",
            exercisePrice: "0.1",
            earlyExercise: true,
        });
        await no(
            "exerciseAward",
            { security: "OPT-2", date: "2024-03-01", quantity: 101 },
            "OPT-2 has 100 outstanding; can't exercise 101",
        );
        await no(
            "cancelSecurity",
            { security: "OPT-1", date: "2025-01-01", quantity: 48_001 },
            "OPT-1 has 48,000 outstanding; can't remove 48,001",
        );
        await no(
            "expireAward",
            { security: "OPT-1", date: "2025-01-01", quantity: 48_001 },
            "can't remove 48,001",
        );
    });
});

describe("the ledger head", () => {
    it("shows the count and newest hash, so rows lost from the end can be detected", async () => {
        const w = world();
        await seed(w);
        const before = await w.ok("verifyLedger");
        expect(before).toMatchObject({ ok: true, transactions: 6 });
        expect(before.head).toMatch(/^[0-9a-f]{64}$/);
        const ledger = await w.ok("exportLedger");
        expect(ledger.ledger).toEqual({ transactions: 6, head: before.head });
        expect(ledger.csv.trimEnd().endsWith(before.head)).toBe(true);
        const table = await w.ok("exportCapTable", { asOf: "2025-01-01" });
        expect(table.csv).toContain(`Ledger: 6 transactions; newest hash ${before.head}`);
        expect((await w.ok("getCapTable")).ledger).toEqual({ transactions: 6, head: before.head });
        // Deleting the newest row leaves a chain that still verifies; only the head shows it.
        w.app.db.sql.exec("DROP TRIGGER transactions_no_delete");
        w.app.db.run("DELETE FROM transactions WHERE id = 6");
        const after = await w.ok("verifyLedger");
        expect(after.ok).toBe(true);
        expect(after.transactions).toBe(5);
        expect(after.head).not.toBe(before.head);
    });
});
