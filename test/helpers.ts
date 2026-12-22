import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, openApp } from "../src/app.ts";
import { base32Decode, hotp, totpStep } from "../src/auth.ts";
import type { FetchLike, Principal, Settings } from "../src/core/context.ts";

export const BASE = "https://equity.example.com";
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
export type Answer = any;

export interface World {
    app: App;
    dir: string;
    now: { ms: number };
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
    ) => Promise<{ status: number; data: Answer }>;
    /** Calls as the operator (or `who`) and throws unless it worked. */
    ok: (op: string, params?: Record<string, unknown>, who?: Principal) => Promise<Answer>;
}

export function world(
    o: { settings?: Partial<Settings>; fetch?: FetchLike; baseUrl?: string } = {},
): World {
    const now = { ms: Date.parse("2025-06-01T12:00:00Z") };
    const dir = mkdtempSync(join(tmpdir(), "capledger-test-"));
    const app = openApp({
        dbPath: join(dir, "capledger.db"),
        baseUrl: o.baseUrl ?? BASE,
        now: () => now.ms,
        settings: { documentsDir: join(dir, "documents"), ...o.settings },
        ...(o.fetch ? { fetch: o.fetch } : {}),
    });
    const call: World["call"] = async (who, op, params = {}) => {
        const r = await app.api.call(who, "203.0.113.9", op, params);
        return { status: r.status, data: r.data as Answer };
    };
    const ok: World["ok"] = async (op, params = {}, who = OPERATOR) => {
        const r = await call(who, op, params);
        if (r.status >= 400)
            throw new Error(`${op} failed (${r.status}): ${JSON.stringify(r.data)}`);
        return r.data;
    };
    return { app, dir, now, call, ok };
}

/** The current code from a TOTP secret, as an authenticator app shows it. */
export const totpNow = (secret: string, ms: number) => hotp(base32Decode(secret), totpStep(ms));

/** A small company: two founders, an employee with options, a SAFE investor. */
export async function seed(w: World) {
    const holder = async (name: string, email?: string) =>
        (await w.ok("createHolder", { name, ...(email ? { email } : {}) })).holder.id as number;
    const ada = await holder("Ada Founder", "ada@example.com");
    const ben = await holder("Ben Founder", "ben@example.com");
    const cy = await holder("Cy Employee", "cy@example.com");
    const vc = await holder("Seed Fund LP", "fund@example.org");
    await w.ok("createClass", {
        date: "2024-01-01",
        name: "Common Stock",
        kind: "common",
        authorized: 10_000_000,
        class: "common",
    });
    await w.ok("issueShares", {
        date: "2024-01-01",
        holder: ada,
        class: "common",
        quantity: 4_500_000,
        pricePerShare: "0.0001",
    });
    await w.ok("issueShares", {
        date: "2024-01-01",
        holder: ben,
        class: "common",
        quantity: 4_500_000,
        pricePerShare: "0.0001",
    });
    await w.ok("createPool", {
        date: "2024-01-15",
        name: "2024 Equity Plan",
        class: "common",
        size: 1_000_000,
        pool: "plan",
    });
    await w.ok("grantAward", {
        date: "2024-02-01",
        holder: cy,
        pool: "plan",
        quantity: 48_000,
        type: "ISO",
        exercisePrice: "0.10",
        vestingMonths: 48,
        cliffMonths: 12,
        expires: "2034-01-31",
    });
    await w.ok("issueConvertible", {
        date: "2024-03-01",
        holder: vc,
        instrument: "safe",
        principal: "500000",
        cap: "10000000",
        discount: "20",
    });
    return { ada, ben, cy, vc };
}

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.lastHtml = await res.clone().text();
        return res;
    }

    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }

    /** A JSON API call with the session cookie and this page's CSRF token. */
    api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
        return this.request(path, {
            method,
            headers: {
                "content-type": "application/json",
                "x-csrf-token": this.csrf(),
                ...headers,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }
}

/** Creates an admin or viewer and signs a browser in with password and TOTP. */
export async function staffBrowser(
    w: World,
    role: "admin" | "viewer" = "admin",
    email = `${role}@example.com`,
) {
    const created = await w.ok("createUser", { email, role });
    const b = new Browser(w.app);
    await b.get("/login");
    const res = await b.post("/login", {
        _csrf: b.csrf(),
        email,
        password: created.credentials.password,
        code: totpNow(created.credentials.totpSecret, w.now.ms),
    });
    if (res.status !== 303) throw new Error(`sign-in failed: ${res.status}`);
    // The next code: a TOTP step can only be used once.
    w.now.ms += 30_000;
    await b.get("/admin");
    return { b, user: created.user, credentials: created.credentials };
}

/** Gives a holder a sign-in and signs a browser in with a one-time link. */
export async function holderBrowser(w: World, holder: number, email: string) {
    const user = (await w.ok("createUser", { email, role: "holder", holder })).user;
    const link = await w.ok("createSignInLink", { user: user.id });
    const path = new URL(link.url).pathname;
    const b = new Browser(w.app, "198.51.100.20");
    await b.get(path);
    const res = await b.post(path, { _csrf: b.csrf() });
    if (res.status !== 303)
        throw new Error(`link sign-in failed: ${res.status} ${await res.text()}`);
    await b.get("/me");
    return { b, user, path };
}
