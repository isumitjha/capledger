import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { Api, CallResult } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import { company } from "./core/company.ts";
import type { P, Principal } from "./core/context.ts";
import { download } from "./core/documents.ts";
import { signIn, signInWithLink } from "./core/users.ts";
import { ApiError } from "./errors.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS } from "./operations.ts";
import * as pages from "./pages.ts";
import { STYLE } from "./style.ts";

// No scripts at all; styles only from this server; forms post only here.
const SECURITY_HEADERS: Record<string, string> = {
    "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
};

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://equity.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
    principal: Principal;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string, status = 303) =>
    new Response(null, { status, headers: { location: to } });

const notAllowed = (allow: string) =>
    new Response("Method not allowed", { status: 405, headers: { allow } });

const errorOf = (r: CallResult) => (r.data as { error?: string }).error ?? `error ${r.status}`;

/** Thrown inside a page handler to answer with a message page. */
class PageError extends Error {
    readonly status: number;
    readonly title: string;

    constructor(status: number, title: string, message: string) {
        super(message);
        this.status = status;
        this.title = title;
    }
}

const LEDGER_OPS = OPERATIONS.filter((o) => o.ledger);

/**
 * Every route: the JSON API, document downloads, sign-in, the holder portal and the admin pages.
 * Pages and forms call the same API operations as any other client, as the signed-in user.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("cl_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
            principal: { kind: "anonymous" },
        };
        const user = this.ctx.auth.sessionUser(this.sessionToken(visit));
        if (user !== null) visit.principal = { kind: "user", userId: user, via: "session" };
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof PageError || err instanceof ApiError) {
                const status = err.status;
                const title = err instanceof PageError ? err.title : "That didn't work";
                res = page(status, pages.messagePage(this.chrome(visit), title, err.message));
                if (err instanceof ApiError && err.retryAfter !== null)
                    res.headers.set("retry-after", String(err.retryAfter));
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        for (const [k, val] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, val);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css")
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            throw new PageError(400, "Bad request", "That address is malformed.");
        }
        const [first, second, third, ...more] = segments;
        if (first === "documents" && second && third === "download" && more.length === 0)
            return method === "GET" ? this.download(v, second) : notAllowed("GET");
        if (first === "login" && !second) return this.login(v, method);
        if (first === "logout" && !second)
            return method === "POST" ? this.logout(v) : notAllowed("POST");
        if (first === "link" && second && !third) return this.link(v, method, second);
        if (first === "me" && !second) return method === "GET" ? this.me(v) : notAllowed("GET");
        if (first === "admin") return this.admin(v, method, segments.slice(1));
        if (segments.length === 0) {
            if (method !== "GET") return notAllowed("GET");
            const role = this.role(v);
            return redirect(role === null ? "/login" : role === "holder" ? "/me" : "/admin");
        }
        throw new PageError(404, "Not found", "There is no such page.");
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF ---------------------------------------------------------------------

    private sessionToken = (v: Visit) => v.cookies.get(this.cookieName("cl_session"));

    private role(v: Visit) {
        if (v.principal.kind !== "user") return null;
        const viewer = this.api.viewer(v.principal, v.ip);
        return viewer.user && !viewer.user.disabled ? viewer.user.role : null;
    }

    private csrfData(v: Visit): string {
        return `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`;
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("cl_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", this.csrfData(v));
    }

    private csrfValid(v: Visit, token: string | null): boolean {
        return (
            v.csrfSeed !== "" &&
            token !== null &&
            this.ctx.auth.checkSigned("csrf", this.csrfData(v), token)
        );
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        return origin === null || origin === this.origin;
    }

    private chrome(v: Visit): pages.Chrome {
        const viewer = v.principal.kind === "user" ? this.api.viewer(v.principal, v.ip) : null;
        const user = viewer?.user && !viewer.user.disabled ? viewer.user : null;
        const co = company(this.ctx);
        return {
            company: co.name,
            currency: co.currency,
            csrf: this.csrf(v),
            email: user?.email ?? null,
            role: user?.role ?? null,
            path: v.url.pathname + v.url.search,
        };
    }

    private call(v: Visit, op: string, params: P, fromStrings = true): Promise<CallResult> {
        return this.api.call(v.principal, v.ip, op, params, fromStrings);
    }

    /** Calls an operation for a page; anything but success becomes the error page. */
    private async need<T>(v: Visit, op: string, params: P = {}): Promise<T> {
        const r = await this.call(v, op, params);
        if (r.status >= 400)
            throw new PageError(
                r.status,
                r.status === 404 ? "Not found" : "That didn't work",
                errorOf(r),
            );
        return r.data as T;
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    /** A form from one of this site's pages: same origin and a valid CSRF token, or null. */
    private async trustedForm(v: Visit): Promise<URLSearchParams | null> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return null;
        return form;
    }

    private expired(): never {
        throw new PageError(403, "Form expired", "Reload the page and try again.");
    }

    // --- the JSON API -------------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: P = { ...params };
        let principal = v.principal;
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const id = auth.startsWith("Bearer ")
                ? this.ctx.auth.apiTokenUser(auth.slice(7).trim())
                : null;
            if (id === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = { kind: "user", userId: id, via: "token" };
        }
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are never sent by browsers.
            if (
                principal.kind !== "anonymous" &&
                auth === null &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = await this.api.call(principal, v.ip, op.name, raw);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- documents ----------------------------------------------------------------------------

    private download(v: Visit, id: string): Response {
        let principal = v.principal;
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const user = auth.startsWith("Bearer ")
                ? this.ctx.auth.apiTokenUser(auth.slice(7).trim())
                : null;
            if (user === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = { kind: "user", userId: user, via: "token" };
        }
        if (principal.kind === "anonymous")
            return redirect(`/login?next=${encodeURIComponent(v.url.pathname)}`);
        const target = download(
            this.ctx,
            this.api.viewer(principal, v.ip),
            Number(/^\d{1,12}$/.test(id) ? id : 0),
        );
        if (target.kind === "redirect") return redirect(target.url, 302);
        const ascii = target.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        return new Response(Readable.toWeb(createReadStream(target.path)) as ReadableStream, {
            headers: {
                "content-type": "application/octet-stream",
                "content-length": String(target.size),
                "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(target.name)}`,
            },
        });
    }

    // --- signing in ---------------------------------------------------------------------------

    private async login(v: Visit, method: string): Promise<Response> {
        const next = localPath(v.url.searchParams.get("next"), "/");
        if (method === "GET") return page(200, pages.loginPage(this.chrome(v), next, null));
        if (method !== "POST") return notAllowed("GET, POST");
        const form = await this.trustedForm(v);
        if (form === null) this.expired();
        try {
            const id = signIn(
                this.ctx,
                v.ip,
                form.get("email") ?? "",
                form.get("password") ?? "",
                form.get("code") ?? "",
            );
            this.startSession(v, id);
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            const res = page(err.status, pages.loginPage(this.chrome(v), next, err.message));
            if (err.retryAfter !== null) res.headers.set("retry-after", String(err.retryAfter));
            return res;
        }
        return redirect(localPath(form.get("next"), "/"));
    }

    private startSession(v: Visit, userId: number): void {
        this.ctx.auth.endSession(this.sessionToken(v));
        const token = this.ctx.auth.createSession(userId);
        v.cookies.set(this.cookieName("cl_session"), token);
        v.setCookies.push(this.cookie("cl_session", token, 12 * 3600));
        v.principal = { kind: "user", userId, via: "session" };
    }

    private async logout(v: Visit): Promise<Response> {
        if ((await this.trustedForm(v)) === null) this.expired();
        this.ctx.auth.endSession(this.sessionToken(v));
        v.setCookies.push(this.cookie("cl_session", "", 0));
        return redirect("/login");
    }

    /** One-time links: opening one only shows a button, so link previewers can't use it up. */
    private async link(v: Visit, method: string, token: string): Promise<Response> {
        if (method === "GET")
            return page(200, pages.linkPage(this.chrome(v), this.ctx.auth.peekLink(token)));
        if (method !== "POST") return notAllowed("GET, POST");
        if ((await this.trustedForm(v)) === null) this.expired();
        this.startSession(v, signInWithLink(this.ctx, v.ip, token));
        return redirect("/me");
    }

    // --- the holder portal --------------------------------------------------------------------

    private async me(v: Visit): Promise<Response> {
        if (v.principal.kind === "anonymous")
            return redirect(`/login?next=${encodeURIComponent(v.url.pathname)}`);
        if (this.role(v) !== "holder") return redirect("/admin");
        const asOf = v.url.searchParams.get("asOf") ?? undefined;
        const data = await this.need<pages.MyHoldings>(v, "myHoldings", { asOf });
        return page(200, pages.mePage(this.chrome(v), data));
    }

    // --- admin pages --------------------------------------------------------------------------

    private async admin(v: Visit, method: string, s: string[]): Promise<Response> {
        if (v.principal.kind === "anonymous")
            return redirect(`/login?next=${encodeURIComponent(v.url.pathname + v.url.search)}`);
        const role = this.role(v);
        if (role === null) return redirect("/login");
        if (role === "holder") return redirect("/me");
        const q = Object.fromEntries(v.url.searchParams);
        const c = this.chrome(v);
        const [a, b, d, ...rest] = s;
        if (method === "POST") return this.adminPost(v, s);
        if (method !== "GET") return notAllowed("GET, POST");
        if (a === undefined) {
            const data = await this.need<pages.CapTableData>(v, "getCapTable", {
                asOf: q.asOf,
                knownOn: q.knownOn,
            });
            return page(200, pages.capTablePage(c, data));
        }
        if (a === "print" && !b) {
            const data = await this.need<pages.CapTableData>(v, "getCapTable", { asOf: q.asOf });
            return page(200, pages.printPage(c, data));
        }
        if (a === "export" && b && !d) {
            const op =
                b === "captable.csv"
                    ? "exportCapTable"
                    : b === "ledger.csv"
                      ? "exportLedger"
                      : null;
            if (op === null) throw new PageError(404, "Not found", "There is no such export.");
            const out = await this.need<{ filename: string; csv: string }>(
                v,
                op,
                op === "exportCapTable" ? { asOf: q.asOf } : {},
            );
            return new Response(out.csv, {
                headers: {
                    "content-type": "text/csv; charset=utf-8",
                    "content-disposition": `attachment; filename="${out.filename}"`,
                },
            });
        }
        if (a === "holders" && !b) {
            const data = await this.need<{ holders: pages.HolderJson[] }>(v, "listHolders");
            return page(200, pages.holdersPage(c, data.holders, null));
        }
        if (a === "holders" && b && !d) {
            const data = await this.need<pages.HolderDetail>(v, "getHolder", {
                holder: b,
                asOf: q.asOf,
            });
            return page(200, pages.holderPage(c, data, null));
        }
        if (a === "securities" && b && !d) {
            const data = await this.need<pages.SecurityData>(v, "getSecurity", {
                security: b,
                asOf: q.asOf,
            });
            return page(200, pages.securityPage(c, data));
        }
        if (a === "securities" && b && d === "conversion" && rest.length === 0) {
            const sec = await this.need<pages.SecurityData>(v, "getSecurity", { security: b });
            let result: pages.ConversionData | null = null;
            let error: string | null = null;
            if (q.roundPrice) {
                const r = await this.call(v, "proposeConversion", { ...q, security: b });
                if (r.status >= 400) error = errorOf(r);
                else result = r.data as pages.ConversionData;
            }
            const options = await this.options(v);
            return page(200, pages.conversionPage(c, sec, q, result, error, options));
        }
        if (a === "ledger" && !b) {
            const list = await this.need<pages.TxnList>(v, "listTransactions", {
                kind: q.kind,
                security: q.security,
                offset: q.offset,
                limit: "100",
            });
            const verify = await this.need<pages.VerifyData>(v, "verifyLedger");
            return page(200, pages.ledgerPage(c, list, verify, q));
        }
        if (a === "ledger" && b && !d) {
            const t = await this.need<{ transaction: pages.TxnJson & { hash: string } }>(
                v,
                "getTransaction",
                { transaction: b },
            );
            const docs = await this.need<{ documents: pages.DocumentJson[] }>(v, "listDocuments", {
                transaction: b,
            });
            return page(200, pages.txnPage(c, t.transaction, docs.documents, null));
        }
        if (a === "record" && !b) return page(200, pages.recordIndex(c, LEDGER_OPS));
        if (a === "record" && b && !d) {
            const op = LEDGER_OPS.find((o) => o.name === b);
            if (!op) throw new PageError(404, "Not found", "There is no such form.");
            return page(200, pages.recordPage(c, op, q, await this.options(v), null));
        }
        if (a === "model" && !b) {
            let result: pages.RoundData | null = null;
            let error: string | null = null;
            if (q.preMoney) {
                const r = await this.call(v, "modelRound", q);
                if (r.status >= 400) error = errorOf(r);
                else result = r.data as pages.RoundData;
            }
            return page(200, pages.modelPage(c, q, result, error, await this.options(v)));
        }
        if (a === "users" && !b) return this.usersPage(v, null, null);
        if (a === "audit" && !b) {
            const data = await this.need<pages.AuditData>(v, "listAudit", {
                action: q.action,
                offset: q.offset,
                limit: "200",
            });
            return page(200, pages.auditPage(c, data, q));
        }
        if (a === "company" && !b) {
            const data = await this.need<{ company: pages.CompanyJson }>(v, "getCompany");
            return page(200, pages.companyPage(c, data.company, null));
        }
        if (a === "api" && !b) return page(200, pages.apiPage(c));
        throw new PageError(404, "Not found", "There is no such page.");
    }

    /** Holders, classes and pools for the choices in forms. */
    private async options(v: Visit): Promise<pages.FormOptions> {
        const holders = await this.need<{ holders: pages.HolderJson[] }>(v, "listHolders");
        const table = await this.need<pages.CapTableData>(v, "getCapTable", {});
        return {
            holders: holders.holders.map((h) => [String(h.id), h.name]),
            classes: table.capTable.classes.map((c) => [c.key, c.name]),
            pools: table.capTable.pools.map((p) => [p.key, p.name]),
        };
    }

    private async usersPage(
        v: Visit,
        notice: pages.Notice | null,
        error: string | null,
    ): Promise<Response> {
        const c = this.chrome(v);
        const usersData = await this.need<{ users: pages.UserJson[] }>(v, "listUsers");
        const tokens = await this.need<{ tokens: pages.TokenJson[] }>(v, "listApiTokens");
        const holders = await this.need<{ holders: pages.HolderJson[] }>(v, "listHolders");
        return page(
            error ? 400 : 200,
            pages.usersPage(c, usersData.users, tokens.tokens, holders.holders, notice, error),
        );
    }

    private async adminPost(v: Visit, s: string[]): Promise<Response> {
        const [a, b, d, ...rest] = s;
        if (a === "ledger" && b && d === "documents" && rest.length === 0) return this.upload(v, b);
        const form = await this.trustedForm(v);
        if (form === null) this.expired();
        const fields: P = {};
        for (const [k, val] of form) if (k !== "_csrf" && k !== "_action") fields[k] = val;
        const c = this.chrome(v);
        if (a === "record" && b && !d) {
            const op = LEDGER_OPS.find((o) => o.name === b);
            if (!op) throw new PageError(404, "Not found", "There is no such form.");
            const preview = form.get("_action") !== "record";
            const r = await this.call(v, op.name, {
                ...fields,
                dryRun: preview ? "true" : "false",
            });
            if (r.status >= 400)
                return page(
                    r.status,
                    pages.recordPage(c, op, fields, await this.options(v), { error: errorOf(r) }),
                );
            if (preview)
                return page(
                    200,
                    pages.recordPage(c, op, fields, await this.options(v), { preview: r.data }),
                );
            const id = (r.data as { transaction: { id: number } }).transaction.id;
            return redirect(`/admin/ledger/${id}`);
        }
        if (a === "holders" && !b) {
            const r = await this.call(v, "createHolder", fields);
            if (r.status >= 400) {
                const data = await this.need<{ holders: pages.HolderJson[] }>(v, "listHolders");
                return page(r.status, pages.holdersPage(c, data.holders, errorOf(r)));
            }
            return redirect(`/admin/holders/${(r.data as { holder: { id: number } }).holder.id}`);
        }
        if (a === "holders" && b && !d) {
            const r = await this.call(v, "updateHolder", { ...fields, holder: b });
            if (r.status >= 400) {
                const data = await this.need<pages.HolderDetail>(v, "getHolder", { holder: b });
                return page(r.status, pages.holderPage(c, data, errorOf(r)));
            }
            return redirect(`/admin/holders/${b}`);
        }
        if (a === "documents" && b && d === "delete" && rest.length === 0) {
            const r = await this.call(v, "deleteDocument", { document: b });
            if (r.status >= 400) throw new PageError(r.status, "That didn't work", errorOf(r));
            return redirect(localPath(form.get("back"), "/admin/ledger"));
        }
        if (a === "users" && !b) {
            const r = await this.call(v, "createUser", fields);
            if (r.status >= 400) return this.usersPage(v, null, errorOf(r));
            const data = r.data as { user: pages.UserJson; credentials: pages.Credentials | null };
            return this.usersPage(
                v,
                { kind: "user", user: data.user, credentials: data.credentials },
                null,
            );
        }
        if (
            a === "users" &&
            b &&
            (d === "link" || d === "disable" || d === "enable") &&
            rest.length === 0
        ) {
            const r =
                d === "link"
                    ? await this.call(v, "createSignInLink", { user: b })
                    : await this.call(v, "updateUser", {
                          user: b,
                          disabled: d === "disable" ? "true" : "false",
                      });
            if (r.status >= 400) return this.usersPage(v, null, errorOf(r));
            return this.usersPage(
                v,
                d === "link"
                    ? { kind: "link", ...(r.data as { url: string; expiresAt: string }) }
                    : null,
                null,
            );
        }
        if (a === "tokens" && !b) {
            const r = await this.call(v, "createApiToken", { label: fields.label });
            if (r.status >= 400) return this.usersPage(v, null, errorOf(r));
            return this.usersPage(
                v,
                { kind: "token", ...(r.data as { label: string; token: string }) },
                null,
            );
        }
        if (a === "tokens" && b && d === "revoke" && rest.length === 0) {
            const r = await this.call(v, "revokeApiToken", { token: b });
            if (r.status >= 400) return this.usersPage(v, null, errorOf(r));
            return redirect("/admin/users");
        }
        if (a === "company" && !b) {
            const r = await this.call(v, "updateCompany", {
                ...fields,
                holdersSeeTotals: fields.holdersSeeTotals ?? "false",
            });
            if (r.status >= 400) {
                const data = await this.need<{ company: pages.CompanyJson }>(v, "getCompany");
                return page(r.status, pages.companyPage(c, data.company, errorOf(r)));
            }
            return redirect("/admin/company");
        }
        throw new PageError(404, "Not found", "There is no such page.");
    }

    /** A document uploaded from a transaction's page: multipart form, then the same API call. */
    private async upload(v: Visit, transaction: string): Promise<Response> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith("multipart/form-data") ||
            !this.sameOrigin(v)
        )
            this.expired();
        let form: FormData;
        try {
            form = await v.req.formData();
        } catch {
            throw new PageError(400, "Bad request", "The upload could not be read.");
        }
        const token = form.get("_csrf");
        if (!this.csrfValid(v, typeof token === "string" ? token : null)) this.expired();
        const file = form.get("file");
        if (!(file instanceof File) || file.size === 0)
            throw new PageError(400, "No file", "Choose a file to attach.");
        const r = await this.call(
            v,
            "uploadDocument",
            {
                transaction: Number(transaction),
                name: file.name || "document",
                content: Buffer.from(await file.arrayBuffer()).toString("base64"),
                holderVisible: form.get("holderVisible") === "true",
            },
            false,
        );
        if (r.status >= 400) throw new PageError(r.status, "Upload failed", errorOf(r));
        return redirect(`/admin/ledger/${transaction}`);
    }
}
