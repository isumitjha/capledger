import { describe, expect, it } from "vitest";
import { OPERATOR, type World, world } from "./helpers.ts";

/** 9,000,000 founder shares and a 1,000,000-share pool: 10,000,000 fully diluted. */
async function company(w: World, poolSize = 1_000_000) {
    const founder = (await w.ok("createHolder", { name: "Founder" })).holder.id;
    const investor = (await w.ok("createHolder", { name: "Investor" })).holder.id;
    await w.ok("createClass", {
        date: "2023-01-01",
        name: "Common",
        kind: "common",
        authorized: 20_000_000,
        class: "common",
    });
    await w.ok("issueShares", {
        date: "2023-01-01",
        holder: founder,
        class: "common",
        quantity: 10_000_000 - poolSize,
        pricePerShare: "0.0001",
    });
    await w.ok("createPool", {
        date: "2023-01-01",
        name: "Plan",
        class: "common",
        size: poolSize,
        pool: "plan",
    });
    return { founder, investor };
}

const safe = (w: World, holder: number, o: Record<string, unknown>) =>
    w.ok("issueConvertible", { date: "2024-03-01", holder, instrument: "safe", ...o });

describe("round modeller (hand-computed)", () => {
    it("tops up the pool before the round, in the pre-money", async () => {
        const w = world();
        await company(w);
        // X = pre-money shares; pool P = 10% x X x (8M + 2M) / 8M - 1M = 0.125X - 1M;
        // X = 10M + P  =>  X = 9M / 0.875 = 10,285,714.29; P = 285,714.29 -> 285,714.
        // Price = 8M / X = 0.77777... -> 0.7777. New shares = 2M / 0.7777 = 2,571,685.74 -> 2,571,685.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8000000",
            newMoney: "2000000",
            poolTarget: "10",
        });
        expect(m).toMatchObject({
            estimate: true,
            pricePerShare: "0.7777",
            poolTopUp: 285_714,
            newMoneyShares: 2_571_685,
            after: {
                fullyDiluted: 12_857_399,
                poolAvailable: 1_285_714,
                poolPct: "9.9997%",
                impliedPostMoney: "9999199.20",
            },
        });
        expect(m.notice).toMatch(/not legal, tax or financial advice/i);
        const pcts = Object.fromEntries(
            m.rows.map((r: { name: string; afterPct: string }) => [r.name, r.afterPct]),
        );
        expect(pcts).toEqual({
            Founder: "69.9986%",
            "Series A new money": "20.0015%",
            "Available in Plan": "9.9997%",
        });
        expect(m.remainders.after).toBe("0.0002%");
        expect(m.proposals).toEqual([
            {
                op: "resizePool",
                params: { pool: "plan", size: 1_285_714, date: "2025-01-01" },
                note: expect.any(String),
            },
        ]);
    });

    it("tops up the pool after the round, so everyone shares the dilution", async () => {
        const w = world();
        await company(w);
        // Price = 8M / 10M = 0.80; new shares 2,500,000; P = (10% x 12.5M - 1M) / 0.9 = 277,777.78.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8000000",
            newMoney: "2000000",
            poolTarget: "10",
            poolTiming: "after",
        });
        expect(m).toMatchObject({
            pricePerShare: "0.8000",
            newMoneyShares: 2_500_000,
            poolTopUp: 277_777,
        });
        expect(m.after).toMatchObject({ fullyDiluted: 12_777_777, poolPct: "9.9999%" });
        expect(m.rows[0]).toMatchObject({ name: "Founder", afterPct: "70.4347%" });
    });

    it("skips the top-up when the pool already meets the target", async () => {
        const w = world();
        await company(w, 3_000_000);
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8000000",
            newMoney: "2000000",
            poolTarget: "10",
        });
        expect(m.poolTopUp).toBe(0);
        expect(m.pricePerShare).toBe("0.8000");
        expect(m.steps.join(" ")).toContain("already meets it");
    });

    it("converts a post-money SAFE at its cap, solving the capitalization that includes it", async () => {
        const w = world();
        const { founder, investor } = await company(w);
        await safe(w, investor, { principal: "1000000", cap: "10000000" });
        // The SAFE owns 1M / 10M = 10% of C = 10M + S, so C = 11,111,111.11 and S = 1,111,111.11.
        // Price = 15M / 11,111,111.11 = 1.35; cap price = 10M / C = 0.90 beats 1.35.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "15000000",
            newMoney: "3000000",
            intoClass: "common",
        });
        expect(m).toMatchObject({
            pricePerShare: "1.3500",
            newMoneyShares: 2_222_222,
            after: { fullyDiluted: 13_333_333 },
        });
        expect(m.conversions[0]).toMatchObject({
            security: "SAFE-1",
            capPrice: "0.9000",
            discountPrice: "1.3500",
            price: "0.9000",
            basis: "cap",
            shares: 1_111_111,
        });
        const pct = Object.fromEntries(
            m.rows.map((r: { name: string; afterPct: string }) => [r.name, r.afterPct]),
        );
        expect(pct).toEqual({
            Founder: "67.5000%",
            Investor: "8.3333%",
            "Series A new money": "16.6666%",
            "Available in Plan": "7.5000%",
        });
        expect(m.remainders.after).toBe("0.0001%");
        expect(m.proposals).toEqual([
            expect.objectContaining({
                op: "convertConvertible",
                params: {
                    security: "SAFE-1",
                    class: "common",
                    quantity: 1_111_111,
                    pricePerShare: "0.9000",
                    date: "2025-01-01",
                },
            }),
        ]);
        expect(founder).toBeGreaterThan(0);
    });

    it("converts at the discount when the round prices below the cap", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "1000000", cap: "10000000", discount: "20" });
        // At the cap the price would be 0.72 and the discount price 0.576 < 0.90, so the discount
        // wins: S = 1M / (p x 0.8) with p = 8M / X, X = 10M + S  =>  X = 11,851,851.85, p = 0.675.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8000000",
            newMoney: "2000000",
        });
        expect(m.pricePerShare).toBe("0.6750");
        expect(m.conversions[0]).toMatchObject({
            capPrice: "0.8437",
            discountPrice: "0.5400",
            basis: "discount",
            shares: 1_851_851,
        });
        expect(m).toMatchObject({ newMoneyShares: 2_962_962, after: { fullyDiluted: 14_814_813 } });
    });

    it("combines a pool top-up with a post-money SAFE", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "1000000", cap: "10000000" });
        // X(1 - 0.12) = 10M - 1M + 1M/0.9  =>  X = 11,489,898.99; P = 0.12X - 1M = 378,787.88;
        // price = 15M / X = 1.30549 -> 1.3054; new shares = 3M / 1.3054 = 2,298,146.16.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "15000000",
            newMoney: "3000000",
            poolTarget: "10",
        });
        expect(m).toMatchObject({
            pricePerShare: "1.3054",
            poolTopUp: 378_787,
            newMoneyShares: 2_298_146,
        });
        expect(m.conversions[0]).toMatchObject({ price: "0.9000", shares: 1_111_111 });
        expect(m.after).toMatchObject({
            fullyDiluted: 13_788_044,
            poolAvailable: 1_378_787,
            poolPct: "9.9998%",
        });
    });

    it("refuses terms that have no answer", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "10000000", cap: "10000000" });
        const r = await w.call(OPERATOR, "modelRound", {
            preMoney: "8000000",
            newMoney: "1000000",
            asOf: "2025-01-01",
        });
        expect(r.status).toBe(400);
        expect(r.data.error).toMatch(/100% or more/);
        expect(
            (await w.call(OPERATOR, "modelRound", { preMoney: "0", newMoney: "1" })).status,
        ).toBe(400);

        expect(
            (
                await w.call(OPERATOR, "modelRound", {
                    preMoney: "1",
                    newMoney: "1",
                    poolTarget: "100",
                })
            ).status,
        ).toBe(400);
    });
    it("refuses share counts too large to count exactly", async () => {
        const w = world();
        await company(w);
        const huge = await w.call(OPERATOR, "modelRound", {
            preMoney: "1",
            newMoney: "999999999999999",
            priceDecimals: 10,
            asOf: "2025-01-01",
        });
        expect(huge.data.error).toMatch(/too large to be a share count/);
        const noPool = world();
        const founder = (await noPool.ok("createHolder", { name: "F" })).holder.id;
        await noPool.ok("createClass", {
            date: "2023-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await noPool.ok("issueShares", {
            date: "2023-01-01",
            holder: founder,
            class: "common",
            quantity: 100,
            pricePerShare: "0",
        });
        const r = await noPool.call(OPERATOR, "modelRound", {
            preMoney: "100",
            newMoney: "10",
            poolTarget: "10",
        });
        expect(r.data.error).toContain("there is no option pool to top up");
    });
});

describe("conversion calculator (hand-computed)", () => {
    it("picks the cap or the discount, whichever gives more shares", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "500000", cap: "5000000", discount: "20" });
        // At the cap the SAFE owns 500,000 / 5M = 10% of C = 10M / 0.9 = 11,111,111.11, so
        // 1,111,111 shares (a Safe Price of 5M / C = 0.45); the discount price is 0.80: cap.
        const atCap = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.00",
            intoClass: "common",
        });
        expect(atCap.conversion).toMatchObject({
            capPrice: "0.4500",
            discountPrice: "0.8000",
            basis: "cap",
            shares: 1_111_111,
        });
        expect(atCap.capitalization).toBe("11111111.11");
        expect(atCap.proposal).toEqual({
            op: "convertConvertible",
            params: {
                security: "SAFE-1",
                class: "common",
                quantity: 1_111_111,
                pricePerShare: "0.4500",
                date: "2025-01-01",
            },
        });
        // Round at 0.50: the discount price 0.40 beats a cap price of 5M / 11,250,000 = 0.444.
        const atDiscount = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "0.50",
        });
        expect(atDiscount.conversion).toMatchObject({
            price: "0.4000",
            basis: "discount",
            shares: 1_250_000,
        });
        // An entered capitalization: 500,000 x 9,999,999 / 6M = 833,333.25 -> 833,333.
        await safe(w, investor, { principal: "500000", cap: "6000000" });
        const odd = await w.ok("proposeConversion", {
            security: "SAFE-2",
            date: "2025-01-01",
            roundPrice: "1",
            capitalization: 9_999_999,
        });
        expect(odd.conversion).toMatchObject({
            capPrice: "0.6000",
            discountPrice: "1.0000",
            shares: 833_333,
        });
        expect(odd.steps.join(" ")).toContain("capitalization you entered");
    });

    it("solves a post-money SAFE's capitalization with the others converting (YC guide, Appendix II, Example 1)", async () => {
        const w = world();
        const founders = (await w.ok("createHolder", { name: "Founders" })).holder.id;
        const a = (await w.ok("createHolder", { name: "Investor A" })).holder.id;
        const b = (await w.ok("createHolder", { name: "Investor B" })).holder.id;
        await w.ok("createClass", {
            date: "2023-01-01",
            name: "Common",
            kind: "common",
            authorized: 20_000_000,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2023-01-01",
            holder: founders,
            class: "common",
            quantity: 10_000_000,
            pricePerShare: "0.0001",
        });
        await safe(w, a, { principal: "200000", cap: "4000000" });
        await safe(w, b, { principal: "800000", cap: "8000000" });
        // C = 10,000,000 / (1 - 200,000/4M - 800,000/8M) = 10,000,000 / 0.85 = 11,764,705.88.
        // Safe A: 200,000 x C / 4M = 588,235.29 -> 588,235 at $0.34; Safe B: 1,176,470.58 -> 1,176,470 at $0.68.
        const A = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.1144",
        });
        expect(A.conversion).toMatchObject({ capPrice: "0.3400", basis: "cap", shares: 588_235 });
        expect(A.capitalization).toBe("11764705.88");
        expect(A.steps.join(" ")).toContain(
            "(existing 10,000,000 + other conversions 0) / (1 - 0.15",
        );
        const B = await w.ok("proposeConversion", {
            security: "SAFE-2",
            date: "2025-01-01",
            roundPrice: "1.1144",
        });
        expect(B.conversion).toMatchObject({ capPrice: "0.6800", shares: 1_176_470 });
        // The same with the capitalization entered.
        const entered = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.1144",
            capitalization: 11_764_705,
        });
        expect(entered.conversion.shares).toBe(588_235);
        // And in a modelled round, whatever its price.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "15000000",
            newMoney: "5000000",
        });
        expect(m.conversions.map((c: { shares: number }) => c.shares)).toEqual([
            588_235, 1_176_470,
        ]);
    });

    it("counts other conversions in whole shares and never rounds the Safe Price before dividing", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "200000", cap: "4000000" });
        await safe(w, investor, { principal: "100001", discount: "20" });
        // The discount SAFE gets 100,001 / 0.80 = 125,001.25 -> 125,001 shares. Then
        // C = (10,000,000 + 125,001) / (1 - 0.05) and the capped SAFE gets
        // 200,000 x C / 4M = 10,125,001 / 19 = 532,894.79 -> 532,894. Rounding its price down to
        // 0.3753 first would give 532,906; leaving the 0.25 share in C would change nothing here,
        // but it is never counted.
        const p = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.00",
        });
        expect(p.conversion).toMatchObject({ shares: 532_894, capPrice: "0.3753" });
        expect(p.capitalization).toBe("10657895.78");
        const d = await w.ok("proposeConversion", {
            security: "SAFE-2",
            date: "2025-01-01",
            roundPrice: "1.00",
        });
        // In a modelled round too, C is built from the discount SAFE's issued count n:
        // floor(200,000 x (10,000,000 + n) / 0.95 / 4M) = floor((10,000,000 + n) / 19).
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "9500000",
            newMoney: "1000000",
        });
        const [capped, discounted] = m.conversions;
        expect(discounted.basis).toBe("discount");
        expect(capped.shares).toBe(Math.floor((10_000_000 + discounted.shares) / 19));
        expect(d.conversion).toMatchObject({
            basis: "discount",
            discountPrice: "0.8000",
            shares: 125_001,
        });
    });

    it("applies MFN terms only from convertibles issued later", async () => {
        const w = world();
        const { investor } = await company(w);
        await w.ok("issueConvertible", {
            date: "2022-12-01",
            holder: investor,
            instrument: "safe",
            principal: "50000",
            cap: "4000000",
        });
        await w.ok("issueConvertible", {
            date: "2023-01-01",
            holder: investor,
            instrument: "safe",
            principal: "100000",
            mfn: true,
        });
        await w.ok("issueConvertible", {
            date: "2023-06-01",
            holder: investor,
            instrument: "safe",
            principal: "200000",
            cap: "8000000",
            discount: "10",
        });
        // SAFE-2 takes SAFE-3's 8M cap and 10% discount, not SAFE-1's earlier 4M cap. All three
        // then convert at their caps: C = 10M / (1 - 0.0125 - 0.0125 - 0.025) = 10,526,315.79,
        // and SAFE-2 gets 100,000 x C / 8M = 131,578.95 -> 131,578 at 8M / C = 0.76.
        const p = await w.ok("proposeConversion", {
            security: "SAFE-2",
            date: "2025-01-01",
            roundPrice: "1.00",
        });
        expect(p.conversion).toMatchObject({
            mfnFrom: ["SAFE-3"],
            cap: "8000000",
            discount: "10",
            capPrice: "0.7600",
            discountPrice: "0.9000",
            shares: 131_578,
        });
        expect(p.steps.join(" ")).toMatch(/Confirm the holder elected them/);
    });

    it("takes one later SAFE's terms as a whole, never a cap from one and a discount from another", async () => {
        const w = world();
        const { investor } = await company(w);
        await w.ok("issueConvertible", {
            date: "2023-01-01",
            holder: investor,
            instrument: "safe",
            principal: "100000",
            mfn: true,
        });
        await w.ok("issueConvertible", {
            date: "2023-06-01",
            holder: investor,
            instrument: "safe",
            principal: "200000",
            cap: "8000000",
        });
        await w.ok("issueConvertible", {
            date: "2023-09-01",
            holder: investor,
            instrument: "safe",
            principal: "100000",
            discount: "30",
        });
        // At a round price of 1.00, SAFE-3's terms give about 0.76 and SAFE-4's 0.70: SAFE-2 takes
        // SAFE-4's (no cap, 30% discount), so 100,000 / 0.70 = 142,857 shares.
        const p = await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.00",
        });
        expect(p.conversion).toMatchObject({
            mfnFrom: ["SAFE-3"],
            cap: null,
            discount: "30",
            basis: "discount",
            shares: 142_857,
        });
    });

    it("adds a note's interest to the amount it converts", async () => {
        const w = world();
        const { investor } = await company(w);
        await w.ok("issueConvertible", {
            date: "2024-01-01",
            holder: investor,
            instrument: "note",
            principal: "100000",
            interestRate: "6",
            cap: "4000000",
            discount: "20",
            maturity: "2026-01-01",
        });
        // 366 days of 6% on 100,000: 6,016.43. Cap price 4M / 10M = 0.40 = discount price 0.50 x 0.8.
        const p = await w.ok("proposeConversion", {
            security: "NOTE-1",
            date: "2025-01-01",
            roundPrice: "0.50",
        });
        expect(p.conversion).toMatchObject({
            amount: "106016.43",
            capPrice: "0.4000",
            discountPrice: "0.4000",
            basis: "cap",
            shares: 265_041,
        });
        const t = (await w.ok("getCapTable", { asOf: "2025-01-01" })).capTable;
        expect(t.convertibles[0].accruedInterest).toBe("6016.43");
    });

    it("never records anything", async () => {
        const w = world();
        const { investor } = await company(w);
        await safe(w, investor, { principal: "500000", cap: "5000000" });
        const before = (await w.ok("listTransactions")).total;
        await w.ok("proposeConversion", {
            security: "SAFE-1",
            date: "2025-01-01",
            roundPrice: "1.00",
        });
        await w.ok("modelRound", { preMoney: "8000000", newMoney: "2000000", asOf: "2025-01-01" });
        expect((await w.ok("listTransactions")).total).toBe(before);
    });
});

/**
 * The cap table before the round in Appendix II of YC's post-money SAFE user guide: founders
 * 9,250,000, options outstanding 300,000, promised options 350,000 and 100,000 still available,
 * 10,000,000 fully diluted. Promised options are recorded here as grants, which count the same.
 */
async function ycCompany(w: World) {
    const id = async (name: string) => (await w.ok("createHolder", { name })).holder.id as number;
    const founders = await id("Founders");
    const options = await id("Options outstanding");
    const promised = await id("Promised options");
    const a = await id("Investor A");
    const b = await id("Investor B");
    await w.ok("createClass", {
        date: "2023-01-01",
        name: "Common",
        kind: "common",
        authorized: 30_000_000,
        class: "common",
    });
    await w.ok("issueShares", {
        date: "2023-01-01",
        holder: founders,
        class: "common",
        quantity: 9_250_000,
        pricePerShare: "0.0001",
    });
    await w.ok("createPool", {
        date: "2023-01-01",
        name: "Plan",
        class: "common",
        size: 750_000,
        pool: "plan",
    });
    for (const [holder, quantity] of [
        [options, 300_000],
        [promised, 350_000],
    ] as const)
        await w.ok("grantAward", {
            date: "2023-06-01",
            holder,
            pool: "plan",
            quantity,
            type: "NSO",
            exercisePrice: "0.10",
        });
    return { a, b };
}

const afterPcts = (m: { rows: { name: string; afterPct: string }[] }) =>
    Object.fromEntries(m.rows.map((r) => [r.name, r.afterPct]));

describe("YC post-money SAFE user guide, Appendix II, with the pool increase the term sheet gives", () => {
    it("Example 1, question 2: two post-money SAFEs and a $5M Series A at $15M pre-money", async () => {
        const w = world();
        const { a, b } = await ycCompany(w);
        await safe(w, a, { principal: "200000", cap: "4000000" });
        await safe(w, b, { principal: "800000", cap: "8000000" });
        // C = 10,000,000 / (1 - 5% - 10%) = 11,764,705.88: 588,235 and 1,176,470 shares at $0.34
        // and $0.68. Price = 15M / (11,764,705.88 + 1,695,000) = 1.11443... -> $1.1144, and
        // 5M / 1.1144 = 4,486,719.3 -> 4,486,719 new shares. All as in the guide.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "15000000",
            newMoney: "5000000",
            poolIncrease: 1_695_000,
        });
        expect(m).toMatchObject({
            pricePerShare: "1.1144",
            poolTopUp: 1_695_000,
            newMoneyShares: 4_486_719,
            after: { fullyDiluted: 17_946_424, poolAvailable: 1_795_000, poolPct: "10.0019%" },
        });
        expect(m.conversions).toMatchObject([
            { security: "SAFE-1", capPrice: "0.3400", basis: "cap", shares: 588_235 },
            { security: "SAFE-2", capPrice: "0.6800", basis: "cap", shares: 1_176_470 },
        ]);
        // The guide's table, to two places: 51.54%, 1.67%, 1.95%, 3.28%, 10.00%. Investor B's
        // 9.06% there includes its pro rata purchase, which is part of the new money here.
        expect(afterPcts(m)).toEqual({
            Founders: "51.5423%",
            "Promised options": "1.9502%",
            "Options outstanding": "1.6716%",
            "Investor A": "3.2777%",
            "Investor B": "6.5554%",
            "Series A new money": "25.0006%",
            "Available in Plan": "10.0019%",
        });
        expect(m.steps.join(" ")).toContain("as entered: 1,695,000 new pool shares");
        expect(m.proposals[0]).toMatchObject({
            op: "resizePool",
            params: { pool: "plan", size: 2_445_000 },
        });
    });

    it("Example 1, question 5: a round priced below one SAFE's Safe Price", async () => {
        const w = world();
        const { a, b } = await ycCompany(w);
        await safe(w, a, { principal: "200000", cap: "4000000" });
        await safe(w, b, { principal: "800000", cap: "8000000" });
        // $2.2M at $8.8M pre-money with 1,573,000 new pool shares. Investor B converts at the
        // round price: 800,000 / 0.6577 = 1,216,360.04 -> 1,216,360. Investor A's C is then
        // (10,000,000 + 1,216,360) / 95% = 11,806,694.74, so 590,334.74 -> 590,334 shares.
        // Price = 8.8M / 13,379,666.67 (solved exactly) = 0.65771... -> $0.6577; the guide's
        // 8.8M / (11,806,694 + 1,573,000) gives the same. 2.2M / 0.6577 = 3,344,990.1 -> 3,344,990.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8800000",
            newMoney: "2200000",
            poolIncrease: 1_573_000,
            seriesName: "Series Seed",
        });
        expect(m).toMatchObject({
            pricePerShare: "0.6577",
            newMoneyShares: 3_344_990,
            after: { fullyDiluted: 16_724_684, poolAvailable: 1_673_000 },
        });
        expect(m.conversions).toMatchObject([
            { capPrice: "0.3387", basis: "cap", shares: 590_334 },
            { capPrice: "0.6775", discountPrice: "0.6577", basis: "round", shares: 1_216_360 },
        ]);
        expect(afterPcts(m)).toMatchObject({
            "Investor A": "3.5297%",
            "Series Seed new money": "20.0003%",
            "Available in Plan": "10.0031%",
        });
    });

    it("Example 2: a pre-money and a post-money SAFE, where the guide rounds prices first", async () => {
        const w = world();
        const { a, b } = await ycCompany(w);
        await safe(w, a, { principal: "200000", cap: "3800000", postMoney: false });
        await safe(w, b, { principal: "800000", cap: "8000000" });
        // Investor A's pre-money cap counts the pool increase: 200,000 x 11,700,000 / 3,800,000 =
        // 615,789.47 -> 615,789 (a Safe Price of 0.324786...). The guide divides by that price
        // rounded first, 200,000 / $0.3248 = 615,763.05, and so gets 615,763.
        // Investor B: C = (10,000,000 + 615,789) / 90% = 11,795,321.11 -> 1,179,532.11 ->
        // 1,179,532 (the guide's 615,763 gives 11,795,292 and 1,179,529).
        // Price = 15M / 13,495,321.64 = 1.111496... -> $1.1114, rounded down; the guide rounds
        // 15M / 13,495,292 = 1.111498... to the nearest, $1.1115, and 5M / 1.1115 = 4,498,425.55
        // to the nearest, 4,498,426. Here: 5M / 1.1114 = 4,498,830.30 -> 4,498,830.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "15000000",
            newMoney: "5000000",
            poolIncrease: 1_700_000,
        });
        expect(m.conversions).toMatchObject([
            { capBasis: "pre-money", capPrice: "0.3247", basis: "cap", shares: 615_789 },
            { capBasis: "post-money", capPrice: "0.6782", basis: "cap", shares: 1_179_532 },
        ]);
        expect(m).toMatchObject({
            pricePerShare: "1.1114",
            poolTopUp: 1_700_000,
            newMoneyShares: 4_498_830,
            after: { fullyDiluted: 17_994_151, poolAvailable: 1_800_000, poolPct: "10.0032%" },
        });
        // With the guide's own capitalization entered, Investor B gets the guide's 1,179,529.
        const entered = await w.ok("proposeConversion", {
            security: "SAFE-2",
            date: "2025-01-01",
            roundPrice: "1.1115",
            capitalization: 11_795_292,
        });
        expect(entered.conversion.shares).toBe(1_179_529);
    });

    it("refuses a pool target and a pool increase together, and an increase without a pool", async () => {
        const w = world();
        await ycCompany(w);
        const both = await w.call(OPERATOR, "modelRound", {
            preMoney: "15000000",
            newMoney: "5000000",
            poolTarget: "10",
            poolIncrease: 1_000,
        });
        expect(both.status).toBe(400);
        expect(both.data.error).toMatch(/not both/);
        const none = world();
        const founder = (await none.ok("createHolder", { name: "F" })).holder.id;
        await none.ok("createClass", {
            date: "2023-01-01",
            name: "Common",
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await none.ok("issueShares", {
            date: "2023-01-01",
            holder: founder,
            class: "common",
            quantity: 100,
            pricePerShare: "0",
        });
        const r = await none.call(OPERATOR, "modelRound", {
            preMoney: "100",
            newMoney: "10",
            poolIncrease: 5,
        });
        expect(r.data.error).toContain("there is no option pool to top up");
    });

    it("adds a pool increase after the round without changing the price", async () => {
        const w = world();
        await ycCompany(w);
        // Price = 8M / 10M = 0.80 and 2.5M new shares, as with no top-up; then 500,000 pool shares.
        const m = await w.ok("modelRound", {
            asOf: "2025-01-01",
            preMoney: "8000000",
            newMoney: "2000000",
            poolIncrease: 500_000,
            poolTiming: "after",
        });
        expect(m).toMatchObject({
            pricePerShare: "0.8000",
            newMoneyShares: 2_500_000,
            poolTopUp: 500_000,
            after: { fullyDiluted: 13_000_000, poolAvailable: 600_000, poolPct: "4.6153%" },
        });
    });
});
