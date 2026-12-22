import * as companies from "./core/company.ts";
import {
    actor,
    audit,
    type Ctx,
    type P,
    type Principal,
    roleOf,
    type Viewer,
} from "./core/context.ts";
import * as documents from "./core/documents.ts";
import * as transactions from "./core/transactions.ts";
import * as users from "./core/users.ts";
import * as views from "./core/views.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import { BY_NAME, isChange, type Operation, type OpName, type Param } from "./operations.ts";
import { VERSION } from "./version.ts";

export type { Principal } from "./core/context.ts";

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;
type AsyncHandler = (ctx: Ctx, v: Viewer, p: P, dryRun: boolean) => Promise<unknown>;
type AsyncName = "uploadDocument" | "deleteDocument";

const HANDLERS: Record<Exclude<OpName, "health" | AsyncName>, Handler> = {
    getMe: (ctx, v) => ({
        user: v.user
            ? { id: v.user.id, email: v.user.email, role: v.user.role, holder: v.user.holder_id }
            : { id: null, email: null, role: "admin", holder: null },
        company: companies.company(ctx).name,
    }),
    myHoldings: views.myHoldings,
    getCompany: companies.getCompany,
    updateCompany: companies.updateCompany,
    getCapTable: views.getCapTable,
    listHolders: companies.listHolders,
    getHolder: views.getHolder,
    createHolder: companies.createHolder,
    updateHolder: companies.updateHolder,
    listTransactions: transactions.listTransactions,
    getTransaction: transactions.getTransaction,
    verifyLedger: transactions.verifyLedger,
    getSecurity: views.getSecurity,
    createClass: transactions.createClass,
    authorizeShares: transactions.authorizeShares,
    createPool: transactions.createPool,
    resizePool: transactions.resizePool,
    issueShares: transactions.issueShares,
    transferShares: transactions.transferShares,
    repurchaseShares: transactions.repurchaseShares,
    cancelSecurity: transactions.cancelSecurity,
    grantAward: transactions.grantAward,
    exerciseAward: transactions.exerciseAward,
    expireAward: transactions.expireAward,
    issueConvertible: transactions.issueConvertible,
    convertConvertible: transactions.convertConvertible,
    reverseTransaction: transactions.reverseTransaction,
    proposeConversion: views.proposeConversion,
    modelRound: views.modelRound,
    listDocuments: documents.listDocuments,
    getDocumentLink: documents.getDocumentLink,
    exportCapTable: views.exportCapTable,
    exportLedger: views.exportLedger,
    listAudit: users.listAudit,
    listUsers: users.listUsers,
    createUser: users.createUser,
    updateUser: users.updateUser,
    createSignInLink: users.createSignInLink,
    resetUser: users.resetUser,
    listApiTokens: users.listApiTokens,
    createApiToken: users.createApiToken,
    revokeApiToken: users.revokeApiToken,
};

const ASYNC: Record<AsyncName, AsyncHandler> = {
    uploadDocument: documents.uploadDocument,
    deleteDocument: documents.deleteDocument,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/** Checks one value against its declared type. `loose` accepts the strings URLs and forms carry. */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("a whole number");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    label: "",
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    }
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        if (value === null || (loose && value === "")) value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

/** What the audit log keeps of a call's parameters: everything but file contents, kept short. */
function auditDetail(params: P): string {
    const { content: _content, ...rest } = params;
    const text = JSON.stringify(rest);
    return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
}

function subjectOf(op: Operation, params: P, data: unknown): string {
    const created = (data as { transaction?: { id?: number } } | null)?.transaction?.id;
    if (created !== undefined) return `transaction:${created}`;
    for (const k of ["security", "holder", "transaction", "document", "user"])
        if (params[k] !== undefined) return `${k}:${String(params[k])}`;
    return op.path;
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

/** The JSON API: every operation, with its access rules, dry runs and audit trail. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        this.routes = [...BY_NAME.values()].map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path and its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    viewer(principal: Principal, ip: string): Viewer {
        const user = principal.kind === "user" ? users.userById(this.ctx, principal.userId) : null;
        return { principal, user, ip };
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        const v = this.viewer(principal, ip);
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            this.authorize(op, v);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, v, params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                if ((err.status === 401 || err.status === 403) && principal.kind !== "anonymous")
                    audit(this.ctx, actor(v), `denied.${name}`, "", err.message);
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private authorize(op: Operation, v: Viewer): void {
        if (op.access === "public") return;
        if (op.access === "operator") {
            if (v.principal.kind !== "operator")
                throw forbidden("only the capledger CLI on the server can do this");
            return;
        }
        const role = roleOf(v);
        if (role === null) throw new ApiError(401, "sign in first");
        if (op.access === "staff" && role === "holder") throw forbidden();
        if (op.access === "admin" && role !== "admin") throw forbidden();
    }

    private async run(op: Operation, v: Viewer, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return { status: 200, data: { status: "ok", name: "capledger", version: VERSION } };
        }
        const created = isChange(op) && /^(create|issue|grant|upload)/.test(op.name) ? 201 : 200;
        if (op.name in ASYNC) {
            const data = await ASYNC[op.name as AsyncName](ctx, v, params, dryRun);
            if (dryRun)
                audit(
                    ctx,
                    actor(v),
                    `dryrun.${op.name}`,
                    subjectOf(op, params, null),
                    auditDetail(params),
                );
            return { status: dryRun ? 200 : created, data };
        }
        const handler = HANDLERS[op.name as keyof typeof HANDLERS];
        if (!isChange(op)) {
            const data = handler(ctx, v, params);
            if (!op.quiet)
                audit(
                    ctx,
                    actor(v),
                    `view.${op.name}`,
                    subjectOf(op, params, data),
                    auditDetail(params),
                );
            return { status: 200, data };
        }
        if (dryRun) {
            const data = ctx.db.rollback(() => handler(ctx, v, params));
            audit(
                ctx,
                actor(v),
                `dryrun.${op.name}`,
                subjectOf(op, params, null),
                auditDetail(params),
            );
            return { status: 200, data: { dryRun: true, result: data } };
        }
        const data = ctx.db.tx(() => {
            const result = handler(ctx, v, params);
            audit(ctx, actor(v), op.name, subjectOf(op, params, result), auditDetail(params));
            return result;
        });
        return { status: created, data };
    }
}
