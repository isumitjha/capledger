import type { Auth } from "../auth.ts";
import type { S3Config } from "../config.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest } from "../errors.ts";
import type { Limiter } from "../limits.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";
import { parseDate, today } from "./dates.ts";
import { parseDecimal, type Ratio } from "./decimal.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Settings {
    documentsDir: string;
    s3: S3Config | null;
    timeZone: string;
}

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for sign-in links and document links. */
    baseUrl: string;
    now: () => number;
    settings: Settings;
    /** For S3 uploads; tests replace it. */
    fetch: FetchLike;
    log: (message: string) => void;
}

/** Who is calling. The local CLI is the operator and may do anything an admin can. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; via: "session" | "token" };

export type Role = "admin" | "viewer" | "holder";

export interface UserRow {
    id: number;
    email: string;
    role: Role;
    holder_id: number | null;
    password_hash: string | null;
    totp_secret: string | null;
    totp_last_step: number;
    disabled: number;
    created_at: number;
}

export interface Viewer {
    principal: Principal;
    /** The signed-in user, or null for the operator and anonymous callers. */
    user: UserRow | null;
    ip: string;
}

export type P = Record<string, unknown>;

/** The caller's role: the operator acts as an admin; disabled users have none. */
export function roleOf(v: Viewer): Role | null {
    if (v.principal.kind === "operator") return "admin";
    if (v.user === null || v.user.disabled) return null;
    return v.user.role;
}

export const isAdmin = (v: Viewer) => roleOf(v) === "admin";
export const isStaff = (v: Viewer) => roleOf(v) === "admin" || roleOf(v) === "viewer";

/** The holder a holder-role user is, or null for everyone else. */
export function holderOf(v: Viewer): number | null {
    return roleOf(v) === "holder" ? (v.user?.holder_id ?? null) : null;
}

/** Who did it, for the audit log and the ledger's recorded_by. */
export function actor(v: Viewer): string {
    if (v.principal.kind === "operator") return "operator";
    if (v.user) return `${v.user.role}:${v.user.email}`;
    return "anonymous";
}

export function audit(ctx: Ctx, who: string, action: string, subject = "", detail: unknown = "") {
    ctx.db.run(
        "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $actor, $action, $subject, $detail)",
        {
            at: ctx.now(),
            actor: who,
            action,
            subject,
            detail: typeof detail === "string" ? detail : JSON.stringify(detail),
        },
    );
}

export const iso = (ms: number | null | undefined) =>
    ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** Today in the company's time zone. */
export const todayFor = (ctx: Ctx) => today(ctx.now(), ctx.settings.timeZone);

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number): string {
    const s = cleanText(String(value ?? ""));
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

export function date(value: unknown, field = "date"): string {
    const d = parseDate(String(value ?? ""));
    if (d === null) throw badRequest(`${field} must be a real date written YYYY-MM-DD`);
    return d;
}

/** An optional date; today when it is left out. */
export function dateOr(ctx: Ctx, value: unknown, field = "asOf"): string {
    return value === undefined ? todayFor(ctx) : date(value, field);
}

/** A decimal amount, as a normalized exact string. */
export function decimal(
    value: unknown,
    field: string,
    o: { positive?: boolean; maxDp?: number } = {},
): string {
    const r = parseDecimal(String(value ?? ""), o.maxDp ?? 10);
    if (r === null)
        throw badRequest(`${field} must be a plain decimal number such as 1250000 or 0.0001`);
    if (o.positive && r.sign <= 0) throw badRequest(`${field} must be above zero`);
    return r.toString();
}

export function ratio(value: unknown, field: string): Ratio {
    return parseDecimal(decimal(value, field)) as Ratio;
}

/** A percentage from 0 to 100, such as "20" for 20%. */
export function percent(value: unknown, field: string): string {
    const s = decimal(value, field);
    if ((parseDecimal(s) as Ratio).cmp(parseDecimal("100") as Ratio) > 0)
        throw badRequest(`${field} is a percentage and can't be above 100`);
    return s;
}

export const unauthorized = () => new ApiError(401, "sign in first");
