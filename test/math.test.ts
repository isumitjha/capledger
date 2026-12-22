import { describe, expect, it } from "vitest";
import { accruedInterest } from "../src/core/captable.ts";
import { addMonths, daysBetween, monthsBetween, parseDate } from "../src/core/dates.ts";
import {
    formatMoney,
    formatPct,
    PCT_UNITS,
    parseDecimal,
    pctUnits,
    Ratio,
} from "../src/core/decimal.ts";
import type { ConvertibleSecurity } from "../src/core/ledger.ts";
import { type Vesting, vestedOn, vestingEvents, vestingProblem } from "../src/core/vesting.ts";

const d = (t: string) => parseDecimal(t) as Ratio;

describe("exact decimals", () => {
    it("adds 0.1 and 0.2 to exactly 0.3", () => {
        expect(d("0.1").add(d("0.2")).cmp(d("0.3"))).toBe(0);
        expect(d("0.1").add(d("0.2")).toString()).toBe("0.3");
    });

    it("parses only plain decimals", () => {
        for (const bad of ["1e5", "-1", "1,000", "", ".5", "1.", "0x10", "Infinity", "NaN"])
            expect(parseDecimal(bad)).toBeNull();
        expect(parseDecimal("0.00010")?.toString()).toBe("0.0001");
        expect(parseDecimal("1.123456789012", 10)).toBeNull();
    });

    it("rounds only as told", () => {
        expect(Ratio.of(2, 3).toFixed(4)).toBe("0.6666");
        expect(Ratio.of(2, 3).toFixed(4, "half-up")).toBe("0.6667");
        expect(d("0.125").toFixed(2, "half-up")).toBe("0.13");
        expect(d("0.125").toFixed(2, "down")).toBe("0.12");
        expect(Ratio.of(-7, 2).floor()).toBe(-4n);
        expect(Ratio.of(7, 2).ceil()).toBe(4n);
        expect(Ratio.of(1, 3).toDecimal()).toBeNull();
        expect(Ratio.of(1, 3).toString()).toBe("1/3");
    });

    it("formats money without losing digits", () => {
        expect(formatMoney("1234567.5", "USD")).toBe("$1,234,567.50");
        expect(formatMoney("0.0001", "USD")).toBe("$0.0001");
        // 17 significant digits: more than a binary float holds.
        expect(formatMoney("999999999999999.99", "EUR")).toBe("€999,999,999,999,999.99");
        expect(formatMoney("not a number", "USD")).toBe("$not a number");
        expect(formatMoney("12", "CHF")).toBe("CHF 12.00");
    });

    it("counts percentages in millionths, rounded down", () => {
        expect(pctUnits(1, 3)).toBe(333_333n);
        expect(formatPct(333_333n)).toBe("33.3333%");
        expect(PCT_UNITS - 3n * pctUnits(1, 3)).toBe(1n);
        expect(formatPct(1n)).toBe("0.0001%");
        expect(pctUnits(5, 0)).toBe(0n);
        // Beyond 2^53: still exact.
        expect(pctUnits(9_000_000_000_000_001n, 18_000_000_000_000_002n)).toBe(500_000n);
    });
});

describe("calendar dates", () => {
    it("accepts only real dates", () => {
        expect(parseDate("2024-02-29")).toBe("2024-02-29");
        expect(parseDate("2023-02-29")).toBeNull();
        expect(parseDate("1900-02-29")).toBeNull();
        expect(parseDate("2000-02-29")).toBe("2000-02-29");
        expect(parseDate("2024-04-31")).toBeNull();
        expect(parseDate("2024-1-5")).toBeNull();
    });

    it("adds months from the original day, clamping to month ends", () => {
        expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
        expect(addMonths("2023-01-31", 1)).toBe("2023-02-28");
        expect(addMonths("2024-01-31", 2)).toBe("2024-03-31");
        expect(addMonths("2024-01-31", 3)).toBe("2024-04-30");
        expect(addMonths("2024-02-29", 12)).toBe("2025-02-28");
        expect(addMonths("2024-02-29", 48)).toBe("2028-02-29");
        expect(addMonths("2024-11-30", 3)).toBe("2025-02-28");
        expect(addMonths("2024-03-31", -1)).toBe("2024-02-29");
    });

    it("counts whole months and days", () => {
        expect(monthsBetween("2024-01-31", "2024-02-28")).toBe(0);
        expect(monthsBetween("2024-01-31", "2024-02-29")).toBe(1);
        expect(monthsBetween("2024-01-31", "2024-03-30")).toBe(1);
        expect(monthsBetween("2024-01-31", "2024-03-31")).toBe(2);
        expect(monthsBetween("2024-02-29", "2025-02-28")).toBe(12);
        expect(daysBetween("2024-01-01", "2025-01-01")).toBe(366);
        expect(daysBetween("2023-01-01", "2024-01-01")).toBe(365);
        expect(daysBetween("2024-02-28", "2024-03-01")).toBe(2);
    });
});

const schedule = (o: Partial<Vesting> = {}): Vesting => ({
    start: "2024-01-31",
    months: 48,
    cliffMonths: 12,
    frequency: "monthly",
    rounding: "down",
    ...o,
});

describe("vesting (hand-computed)", () => {
    it("vests nothing before the cliff and the cliff's share on the cliff date", () => {
        const v = schedule();
        const at = (date: string) => vestedOn(4800, v, date, "2024-01-31");
        expect(at("2024-01-30")).toBe(0);
        expect(at("2025-01-30")).toBe(0);
        expect(at("2025-01-31")).toBe(1200); // 12 of 48 months
        expect(at("2025-02-27")).toBe(1200);
        expect(at("2025-02-28")).toBe(1300); // 31 Jan + 13 months is 28 Feb 2025
        expect(at("2028-01-30")).toBe(4700);
        expect(at("2028-01-31")).toBe(4800);
        expect(at("2040-01-01")).toBe(4800);
    });

    it("vests on month ends without drifting (start on the 31st, no cliff)", () => {
        const v = schedule({ cliffMonths: 0 });
        const at = (date: string) => vestedOn(480, v, date, "2024-01-31");
        expect(at("2024-02-28")).toBe(0);
        expect(at("2024-02-29")).toBe(10); // leap year
        expect(at("2024-03-30")).toBe(10);
        expect(at("2024-03-31")).toBe(20); // back to the 31st
        expect(at("2024-04-30")).toBe(30); // April has 30 days
    });

    it("vests a 29 February start on 28 February except in leap years", () => {
        const v = schedule({ start: "2024-02-29", frequency: "annually" });
        expect(vestingEvents(1000, v)).toEqual([
            { date: "2025-02-28", vests: 250, total: 250 },
            { date: "2026-02-28", vests: 250, total: 500 },
            { date: "2027-02-28", vests: 250, total: 750 },
            { date: "2028-02-29", vests: 250, total: 1000 },
        ]);
        expect(vestedOn(1000, v, "2028-02-28", "2024-02-29")).toBe(750);
    });

    it("rounds the running total, so the last period takes the remainder", () => {
        const down = schedule({ start: "2023-03-15" });
        const nearest = schedule({ start: "2023-03-15", rounding: "nearest" });
        const at = (v: Vesting, date: string) => vestedOn(1000, v, date, "2023-03-15");
        expect(at(down, "2024-03-15")).toBe(250);
        expect(at(down, "2024-04-15")).toBe(270); // 13000/48 = 270.83
        expect(at(nearest, "2024-04-15")).toBe(271);
        expect(at(down, "2024-05-15")).toBe(291); // 14000/48 = 291.67
        expect(at(nearest, "2024-05-15")).toBe(292);
        expect(at(down, "2024-09-15")).toBe(375); // 18000/48 exactly
        expect(at(down, "2027-02-15")).toBe(979); // 47000/48 = 979.17
        expect(at(down, "2027-03-15")).toBe(1000);
        for (const v of [down, nearest]) {
            const events = vestingEvents(1000, v);
            expect(events.reduce((a, e) => a + e.vests, 0)).toBe(1000);
            expect(events).toHaveLength(37); // the cliff, then 36 months
        }
        const half = schedule({ months: 4, cliffMonths: 0, rounding: "nearest" });
        expect(vestedOn(2, half, "2024-02-29", "2024-01-31")).toBe(1); // 0.5 rounds up
        expect(vestedOn(2, { ...half, rounding: "down" }, "2024-02-29", "2024-01-31")).toBe(0);
    });

    it("vests quarterly across a leap day", () => {
        const v = schedule({ start: "2022-11-30", months: 36, frequency: "quarterly" });
        expect(vestedOn(1200, v, "2023-11-29", "2022-11-30")).toBe(0);
        expect(vestedOn(1200, v, "2023-11-30", "2022-11-30")).toBe(400);
        expect(vestedOn(1200, v, "2024-02-28", "2022-11-30")).toBe(400);
        expect(vestedOn(1200, v, "2024-02-29", "2022-11-30")).toBe(500);
    });

    it("refuses schedules that don't divide into periods", () => {
        expect(vestingProblem(schedule())).toBeNull();
        expect(vestingProblem(schedule({ months: 50, frequency: "quarterly" }))).toMatch(
            /multiple of 3/,
        );
        expect(vestingProblem(schedule({ cliffMonths: 60 }))).toMatch(/cliff/);
        expect(vestingProblem(schedule({ start: "2023-02-29" }))).toMatch(/date/);
        expect(vestingProblem(schedule({ cliffMonths: 6, frequency: "annually" }))).toMatch(
            /multiple of 12/,
        );
    });

    it("vests everything on the issue date without a schedule", () => {
        expect(vestedOn(500, null, "2024-01-01", "2024-01-02")).toBe(0);
        expect(vestedOn(500, null, "2024-01-02", "2024-01-02")).toBe(500);
    });
});

describe("note interest (simple, actual/365, truncated to cents)", () => {
    const note = (date: string): ConvertibleSecurity => ({
        type: "convertible",
        id: "NOTE-1",
        holder: 1,
        date,
        txn: 1,
        history: [],
        instrument: "note",
        principal: "100000",
        cap: null,
        discount: null,
        mfn: false,
        postMoney: false,
        interestRate: "6",
        maturity: null,
        status: "outstanding",
        convertedInto: null,
    });

    it("earns 366/365 of a year's interest across a leap year", () => {
        expect(accruedInterest(note("2023-01-01"), "2024-01-01").toFixed(2)).toBe("6000.00");
        // 100000 x 6% x 366 / 365 = 6016.438356...
        expect(accruedInterest(note("2024-01-01"), "2025-01-01").toFixed(2)).toBe("6016.43");
        // Two days including 29 February: 32.876... truncated.
        expect(accruedInterest(note("2024-02-28"), "2024-03-01").toFixed(2)).toBe("32.87");
        expect(accruedInterest(note("2024-02-28"), "2024-01-01").toFixed(2)).toBe("0.00");
    });
});
