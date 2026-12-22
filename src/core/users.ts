import {
    checkPassword,
    checkTotp,
    dummyHash,
    hashPassword,
    newSecret,
    newTotpSecret,
    otpauthUri,
} from "../auth.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { company, holderRow } from "./company.ts";
import {
    audit,
    type Ctx,
    email,
    iso,
    line,
    type P,
    type Role,
    type UserRow,
    type Viewer,
} from "./context.ts";

// Admins and viewers sign in with a password and a code from an authenticator app (TOTP); the
// first admin is made on the server with the CLI, which prints the password and the TOTP secret
// once. Holders sign in with one-time links that an admin creates and sends them.

export function userById(ctx: Ctx, id: number): UserRow | null {
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) ?? null;
}

const userJson = (u: UserRow & { holder_name?: string | null }) => ({
    id: u.id,
    email: u.email,
    role: u.role,
    holder: u.holder_id,
    holderName: u.holder_name ?? null,
    disabled: u.disabled === 1,
    createdAt: iso(u.created_at),
});

function credentials(ctx: Ctx, address: string) {
    const password = newSecret(18);
    const totp = newTotpSecret();
    return {
        email: address,
        password,
        totpSecret: totp,
        otpauth: otpauthUri(totp, address, `capledger ${company(ctx).name}`),
        hash: hashPassword(password),
    };
}

export function listUsers(ctx: Ctx) {
    return {
        users: ctx.db
            .all<UserRow & { holder_name: string | null }>(
                `SELECT u.*, h.name AS holder_name FROM users u LEFT JOIN holders h ON h.id = u.holder_id
                 ORDER BY u.role, u.email`,
            )
            .map(userJson),
    };
}

export function createUser(ctx: Ctx, _v: Viewer, p: P) {
    const address = email(p.email);
    const role = p.role as Role;
    if (ctx.db.get("SELECT 1 FROM users WHERE email = $e", { e: address }))
        throw conflict("a user with that email exists already");
    if (role === "holder") {
        if (p.holder === undefined) throw badRequest("holder is required for a holder's sign-in");
        const h = holderRow(ctx, Number(p.holder));
        const id = ctx.db.run(
            "INSERT INTO users (email, role, holder_id, created_at) VALUES ($e, 'holder', $h, $now)",
            { e: address, h: h.id, now: ctx.now() },
        ).id;
        return { user: userJson(userById(ctx, id) as UserRow), credentials: null };
    }
    if (p.holder !== undefined) throw badRequest("only holder users belong to a holder");
    const c = credentials(ctx, address);
    const id = ctx.db.run(
        "INSERT INTO users (email, role, password_hash, totp_secret, created_at) VALUES ($e, $r, $h, $t, $now)",
        { e: address, r: role, h: c.hash, t: c.totpSecret, now: ctx.now() },
    ).id;
    return {
        user: userJson(userById(ctx, id) as UserRow),
        credentials: { password: c.password, totpSecret: c.totpSecret, otpauth: c.otpauth },
    };
}

export function updateUser(ctx: Ctx, v: Viewer, p: P) {
    const u = userById(ctx, Number(p.user));
    if (u === null) throw notFound("no such user");
    if (v.user?.id === u.id) throw badRequest("you can't disable yourself");
    const disabled = p.disabled === true;
    if (disabled && u.role === "admin") {
        const admins = ctx.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != $id",
            { id: u.id },
        );
        if ((admins?.n ?? 0) === 0) throw badRequest("this is the last admin");
    }
    ctx.db.run("UPDATE users SET disabled = $d WHERE id = $id", { d: disabled ? 1 : 0, id: u.id });
    if (disabled) ctx.auth.endAll(u.id);
    return { user: userJson(userById(ctx, u.id) as UserRow) };
}

export function createSignInLink(ctx: Ctx, _v: Viewer, p: P) {
    const u = userById(ctx, Number(p.user));
    if (u === null) throw notFound("no such user");
    if (u.role !== "holder")
        throw badRequest(
            "sign-in links are for holders; admins and viewers use a password and a code",
        );
    if (u.disabled) throw badRequest("the user is disabled");
    const { token, expiresAt } = ctx.auth.createLink(u.id);
    return { url: `${ctx.baseUrl}/link/${token}`, expiresAt: iso(expiresAt) };
}

/** New password and TOTP secret; every session and API token of the user stops working. */
export function resetUser(ctx: Ctx, _v: Viewer, p: P) {
    const address = email(p.email);
    const row = ctx.db.get<UserRow>("SELECT * FROM users WHERE email = $e", { e: address });
    if (row === undefined) throw notFound("no such user");
    if (row.role === "holder")
        throw badRequest("holders sign in with links; create a new link instead");
    const c = credentials(ctx, address);
    ctx.db.run(
        "UPDATE users SET password_hash = $h, totp_secret = $t, totp_last_step = 0 WHERE id = $id",
        {
            h: c.hash,
            t: c.totpSecret,
            id: row.id,
        },
    );
    ctx.auth.endAll(row.id);
    return { email: c.email, password: c.password, totpSecret: c.totpSecret, otpauth: c.otpauth };
}

const WRONG = "wrong email, password or code";

/**
 * Checks an admin's or viewer's sign-in. Limited per address and per IP; the same answer, after
 * the same amount of work, whichever part was wrong; each TOTP code works only once.
 */
export function signIn(
    ctx: Ctx,
    ip: string,
    address: string,
    password: string,
    code: string,
): number {
    ctx.limiter.take("loginIp", ipKey(ip));
    const normal = address.trim().toLowerCase().slice(0, 254);
    // Per address and source, so someone guessing from elsewhere can't lock the real user out.
    ctx.limiter.take("loginEmail", `${normal}\u0000${ipKey(ip)}`);
    const row = ctx.db.get<UserRow>("SELECT * FROM users WHERE email = $e AND role != 'holder'", {
        e: normal,
    });
    const passwordOk = checkPassword(password.slice(0, 1000), row?.password_hash ?? dummyHash());
    const step =
        row === undefined || row.totp_secret === null
            ? null
            : checkTotp(row.totp_secret, code.trim(), ctx.now(), row.totp_last_step);
    if (row === undefined || !passwordOk || step === null || row.disabled) {
        audit(ctx, `ip:${ip}`, "signin.failed", normal);
        throw new ApiError(401, WRONG);
    }
    // Only one sign-in can use a step, even if two arrive at once.
    const used = ctx.db.run(
        "UPDATE users SET totp_last_step = $s WHERE id = $id AND totp_last_step < $s",
        {
            s: step,
            id: row.id,
        },
    );
    if (used.changes !== 1) throw new ApiError(401, WRONG);
    audit(ctx, `${row.role}:${row.email}`, "signin", "", { ip });
    return row.id;
}

/** Uses a holder's one-time link; returns the user, or throws. */
export function signInWithLink(ctx: Ctx, ip: string, token: string): number {
    ctx.limiter.take("linkIp", ipKey(ip));
    const id = ctx.auth.consumeLink(token);
    const u = id === null ? null : userById(ctx, id);
    if (u === null || u.disabled) {
        audit(ctx, `ip:${ip}`, "signin.link_failed");
        throw new ApiError(
            401,
            "this sign-in link has expired or was already used; ask for a new one",
        );
    }
    audit(ctx, `holder:${u.email}`, "signin.link", "", { ip });
    return u.id;
}

// --- API tokens and the audit log ------------------------------------------------------------

export function listApiTokens(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<{
        id: number;
        label: string;
        email: string;
        created_at: number;
        last_used_at: number | null;
    }>(
        `SELECT t.id, t.label, u.email, t.created_at, t.last_used_at FROM api_tokens t
         JOIN users u ON u.id = t.user_id WHERE $u IS NULL OR t.user_id = $u ORDER BY t.id`,
        { u: v.user?.id ?? null },
    );
    return {
        tokens: rows.map((t) => ({
            id: t.id,
            label: t.label,
            owner: t.email,
            createdAt: iso(t.created_at),
            lastUsedAt: iso(t.last_used_at),
        })),
    };
}

export function createApiToken(ctx: Ctx, v: Viewer, p: P) {
    const label = line(p.label, "label", 1, 80);
    let userId = v.user?.id ?? null;
    if (userId === null) {
        const owner = ctx.db.get<{ id: number }>(
            "SELECT id FROM users WHERE email = $e AND role != 'holder'",
            {
                e: email(p.email),
            },
        );
        if (owner === undefined)
            throw notFound("no such admin or viewer; create one with create-user");
        userId = owner.id;
    } else if (p.email !== undefined)
        throw forbidden("only the local CLI makes tokens for someone else");
    const { id, token } = ctx.auth.createApiToken(userId, label);
    return { id, label, token };
}

export function revokeApiToken(ctx: Ctx, v: Viewer, p: P) {
    const r = ctx.db.run("DELETE FROM api_tokens WHERE id = $id AND ($u IS NULL OR user_id = $u)", {
        id: Number(p.token),
        u: v.user?.id ?? null,
    });
    if (r.changes === 0) throw notFound("no such token");
    return { removed: Number(p.token) };
}

export function listAudit(ctx: Ctx, _v: Viewer, p: P) {
    const rows = ctx.db.all<{
        id: number;
        at: number;
        actor: string;
        action: string;
        subject: string;
        detail: string;
    }>(
        `SELECT * FROM audit WHERE ($action IS NULL OR substr(action, 1, length($action)) = $action)
         ORDER BY id DESC LIMIT $limit OFFSET $offset`,
        {
            action: (p.action as string | undefined) ?? null,
            limit: (p.limit as number | undefined) ?? 100,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    const total = ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit")?.n ?? 0;
    return {
        total,
        entries: rows.map((r) => ({
            id: r.id,
            at: iso(r.at),
            actor: r.actor,
            action: r.action,
            subject: r.subject,
            detail: r.detail,
        })),
    };
}
