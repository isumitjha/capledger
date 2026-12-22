// Exact arithmetic for money, prices, ratios and percentages. Every value is a fraction of two
// BigInts, so 0.1 + 0.2 is exactly 0.3 and nothing is ever a binary floating-point number.
// Rounding happens only where a documented rule says so, and always through `round`.

const abs = (x: bigint) => (x < 0n ? -x : x);

function gcd(a: bigint, b: bigint): bigint {
    let x = abs(a);
    let y = abs(b);
    while (y !== 0n) [x, y] = [y, x % y];
    return x;
}

export type Rounding = "down" | "half-up";

export class Ratio {
    readonly n: bigint;
    readonly d: bigint;

    private constructor(n: bigint, d: bigint) {
        this.n = n;
        this.d = d;
    }

    static of(n: bigint | number, d: bigint | number = 1n): Ratio {
        let num = BigInt(n);
        let den = BigInt(d);
        if (den === 0n) throw new RangeError("division by zero");
        if (den < 0n) {
            num = -num;
            den = -den;
        }
        const g = gcd(num, den) || 1n;
        return new Ratio(num / g, den / g);
    }

    add(o: Ratio): Ratio {
        return Ratio.of(this.n * o.d + o.n * this.d, this.d * o.d);
    }

    sub(o: Ratio): Ratio {
        return Ratio.of(this.n * o.d - o.n * this.d, this.d * o.d);
    }

    mul(o: Ratio): Ratio {
        return Ratio.of(this.n * o.n, this.d * o.d);
    }

    div(o: Ratio): Ratio {
        return Ratio.of(this.n * o.d, this.d * o.n);
    }

    cmp(o: Ratio): -1 | 0 | 1 {
        const l = this.n * o.d;
        const r = o.n * this.d;
        return l < r ? -1 : l > r ? 1 : 0;
    }

    get sign(): -1 | 0 | 1 {
        return this.n < 0n ? -1 : this.n > 0n ? 1 : 0;
    }

    /** The largest integer not above this value. */
    floor(): bigint {
        const q = this.n / this.d;
        return this.n < 0n && q * this.d !== this.n ? q - 1n : q;
    }

    ceil(): bigint {
        return -Ratio.of(-this.n, this.d).floor();
    }

    /**
     * Rounded to `dp` decimal places: "down" truncates toward zero, "half-up" rounds halves
     * away from zero.
     */
    round(dp: number, mode: Rounding): Ratio {
        const scale = 10n ** BigInt(dp);
        const scaled = this.n * scale;
        let q = scaled / this.d;
        if (mode === "half-up") {
            const rem = abs(scaled - q * this.d);
            if (rem * 2n >= this.d) q += this.n < 0n ? -1n : 1n;
        }
        return Ratio.of(q, scale);
    }

    /** Exactly `dp` decimal places, rounded by `mode`: Ratio.of(1, 3).toFixed(4) is "0.3333". */
    toFixed(dp: number, mode: Rounding = "down"): string {
        const r = this.round(dp, mode);
        const scaled = (r.n * 10n ** BigInt(dp)) / r.d;
        const digits = abs(scaled)
            .toString()
            .padStart(dp + 1, "0");
        const sign = scaled < 0n ? "-" : "";
        if (dp === 0) return sign + digits;
        return `${sign}${digits.slice(0, -dp)}.${digits.slice(-dp)}`;
    }

    /** The exact decimal if it has at most `maxDp` places ("0.25"), else null (1/3). */
    toDecimal(maxDp = 20): string | null {
        for (let dp = 0; dp <= maxDp; dp++) {
            if ((this.n * 10n ** BigInt(dp)) % this.d === 0n) return this.toFixed(dp);
        }
        return null;
    }

    /** A JSON-friendly form: the exact decimal when there is one, else "n/d". */
    toString(): string {
        return this.toDecimal() ?? `${this.n}/${this.d}`;
    }
}

export const ZERO = Ratio.of(0);
export const ONE = Ratio.of(1);
export const HUNDRED = Ratio.of(100);

export const int = (n: number | bigint) => Ratio.of(n);

/**
 * A plain decimal number as people type it: "1250000", "0.0001", "12.5". No exponents,
 * thousands separators or signs (negative amounts never appear in a cap table).
 */
export function parseDecimal(text: string, maxDp = 10): Ratio | null {
    const m = /^(\d{1,15})(?:\.(\d{1,30}))?$/.exec(text.trim());
    if (!m) return null;
    const frac = (m[2] ?? "").replace(/0+$/, "");
    if (frac.length > maxDp) return null;
    return Ratio.of(BigInt((m[1] as string) + frac), 10n ** BigInt(frac.length));
}

export function minRatio(a: Ratio, b: Ratio): Ratio {
    return a.cmp(b) <= 0 ? a : b;
}

/** 1234567 as "1,234,567". */
export function groupDigits(digits: string): string {
    const neg = digits.startsWith("-");
    const body = neg ? digits.slice(1) : digits;
    const grouped = body.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return neg ? `-${grouped}` : grouped;
}

/** A share count with separators. */
export const shares = (n: number | bigint) => groupDigits(String(n));

/**
 * Money for people: at least two decimal places, more only when the amount has them
 * ($0.0001 stays $0.0001), with thousands separators.
 */
export function formatMoney(value: Ratio | string, currency: string): string {
    const symbol = SYMBOLS[currency] ?? `${currency} `;
    const r = typeof value === "string" ? parseDecimal(value, 30) : value;
    if (r === null) return `${symbol}${value}`;
    const exact = r.toDecimal(10) ?? r.toFixed(10);
    const [whole = "0", frac = ""] = exact.split(".");
    return `${symbol}${groupDigits(whole)}.${frac.padEnd(2, "0")}`;
}

const SYMBOLS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", CAD: "CA$", AUD: "A$" };

/** Percentages are counted in millionths of the whole: 1,000,000 units is 100.0000%. */
export const PCT_UNITS = 1_000_000n;

/** A share of a total in percentage units, rounded down. */
export function pctUnits(part: number | bigint, total: number | bigint): bigint {
    const t = BigInt(total);
    if (t === 0n) return 0n;
    return (BigInt(part) * PCT_UNITS) / t;
}

/** 123456 units as "12.3456%". */
export function formatPct(units: bigint): string {
    return `${Ratio.of(units, 10_000n).toFixed(4)}%`;
}
