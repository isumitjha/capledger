import type { Company, listHolders } from "./core/company.ts";
import { formatMoney, shares } from "./core/decimal.ts";
import type { DocumentJson } from "./core/documents.ts";
import type { ConversionProposal, RoundModel } from "./core/model.ts";
import type { listTransactions, TxnJson, verifyLedger } from "./core/transactions.ts";
import type { listApiTokens, listAudit, listUsers } from "./core/users.ts";
import type {
    getCapTable,
    getHolder,
    getSecurity,
    myHoldings,
    SecurityJson,
} from "./core/views.ts";
import { Html, html } from "./html.ts";
import type { Operation, Param } from "./operations.ts";
import { VERSION } from "./version.ts";

// Server-rendered pages, each drawn from JSON API answers. Every value goes through the
// escaping `html` tag. No scripts: forms and links only.

export type { DocumentJson, TxnJson };
export type CapTableData = ReturnType<typeof getCapTable>;
export type HolderDetail = ReturnType<typeof getHolder>;
export type SecurityData = ReturnType<typeof getSecurity>;
export type MyHoldings = ReturnType<typeof myHoldings>;
export type RoundData = RoundModel;
export type ConversionData = ConversionProposal;
export type TxnList = ReturnType<typeof listTransactions>;
export type VerifyData = ReturnType<typeof verifyLedger>;
export type AuditData = ReturnType<typeof listAudit>;
export type CompanyJson = Company;
export type UserJson = ReturnType<typeof listUsers>["users"][number];
export type TokenJson = ReturnType<typeof listApiTokens>["tokens"][number];
export type HolderJson = ReturnType<typeof listHolders>["holders"][number];
export interface Credentials {
    password: string;
    totpSecret: string;
    otpauth: string;
}
export type Notice =
    | { kind: "user"; user: UserJson; credentials: Credentials | null }
    | { kind: "link"; url: string; expiresAt: string }
    | { kind: "token"; label: string; token: string };
export interface FormOptions {
    holders: [string, string][];
    classes: [string, string][];
    pools: [string, string][];
}

export interface Chrome {
    company: string;
    currency: string;
    csrf: string;
    email: string | null;
    role: "admin" | "viewer" | "holder" | null;
    path: string;
}

export const DISCLAIMER =
    "capledger keeps records and does arithmetic. It is not legal, tax or financial advice; your documents and your advisers decide.";

const n = (x: number) => shares(x);
const csrfField = (c: Chrome) => html`<input type="hidden" name="_csrf" value="${c.csrf}">`;
const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
const isAdmin = (c: Chrome) => c.role === "admin";
const q = (params: Record<string, string | number | null | undefined>) => {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
        if (v !== null && v !== undefined && v !== "") s.set(k, String(v));
    const text = s.toString();
    return text ? `?${text}` : "";
};

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const staff = c.role === "admin" || c.role === "viewer";
    const nav = staff
        ? html`<nav>
              <a href="/admin" ${current(section === "captable")}>Cap table</a>
              <a href="/admin/holders" ${current(section === "holders")}>Holders</a>
              <a href="/admin/ledger" ${current(section === "ledger")}>Ledger</a>
              ${isAdmin(c) ? html`<a href="/admin/record" ${current(section === "record")}>Record</a>` : ""}
              <a href="/admin/model" ${current(section === "model")}>Round modeller</a>
              ${isAdmin(c) ? html`<a href="/admin/users" ${current(section === "users")}>Users</a>` : ""}
              ${isAdmin(c) ? html`<a href="/admin/audit" ${current(section === "audit")}>Audit log</a>` : ""}
              ${isAdmin(c) ? html`<a href="/admin/company" ${current(section === "company")}>Company</a>` : ""}
              <a href="/admin/api" ${current(section === "api")}>API</a>
          </nav>`
        : c.role === "holder"
          ? html`<nav><a href="/me" ${current(section === "me")}>My equity</a></nav>`
          : html`<nav></nav>`;
    const who = c.email
        ? html`<span class="muted small">${c.email}</span>
              <form method="post" action="/logout" class="inline">${csrfField(c)}<button class="secondary small" type="submit">Sign out</button></form>`
        : "";
    return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title} · ${c.company}</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header class="top"><div class="bar">
<a class="brand" href="/">${c.company}</a>
${nav}
${who}
</div></header>
<main>
${body}
</main>
<footer>${DISCLAIMER} capledger ${VERSION}.</footer>
</body>
</html>`}`;
}

export function messagePage(c: Chrome, title: string, message: string): string {
    return layout(
        title,
        c,
        html`<div class="narrow stack"><h1>${title}</h1><p>${message}</p><p><a href="/">Back</a></p></div>`,
    );
}

// --- signing in ---------------------------------------------------------------------------------

export function loginPage(c: Chrome, next: string, error: string | null): string {
    return layout(
        "Sign in",
        c,
        html`<div class="narrow stack">
            <h1>Sign in</h1>
            ${error ? html`<p class="error">${error}</p>` : ""}
            <form method="post" action="/login" class="card">
                ${csrfField(c)}<input type="hidden" name="next" value="${next}">
                <label for="email">Email</label><input type="email" id="email" name="email" autocomplete="username" required>
                <label for="password">Password</label><input type="password" id="password" name="password" autocomplete="current-password" required>
                <label for="code">Code from your authenticator app</label><input type="text" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required>
                <button type="submit">Sign in</button>
            </form>
            <p class="muted small">Holders: open the sign-in link your company sent you.</p>
        </div>`,
    );
}

export function linkPage(c: Chrome, valid: boolean): string {
    return layout(
        "Sign in",
        c,
        valid
            ? html`<div class="narrow stack"><h1>Sign in to see your equity</h1>
                  <p>This link works once.</p>
                  <form method="post" class="card">${csrfField(c)}<button type="submit">Sign in</button></form></div>`
            : html`<div class="narrow stack"><h1>This link has expired</h1>
                  <p>It was already used or is more than three days old. Ask the company for a new one.</p></div>`,
    );
}

// --- shared pieces ------------------------------------------------------------------------------

function asOfForm(action: string, asOf: string, extra: Html | string = ""): Html {
    return html`<form method="get" action="${action}" class="row noprint">
        <div><label for="asOf">As of</label><input type="date" id="asOf" name="asOf" value="${asOf}"></div>
        ${extra}
        <button type="submit" class="secondary">Show</button>
    </form>`;
}

const kindBadge = (t: { kind: string; label: string }) =>
    html`<span title="${t.kind}">${t.label}</span>`;

function historyTable(sec: SecurityJson, links: boolean): Html {
    return html`<div class="table"><table>
        <tr><th>Date</th><th>Transaction</th><th>What happened</th><th class="n">Change</th></tr>
        ${sec.history.map(
            (
                e,
            ) => html`<tr><td>${e.date}</td><td>${links ? html`<a href="/admin/ledger/${e.txn}">#${e.txn}</a>` : html`#${e.txn}`}</td>
                <td>${e.label}: ${e.note}</td><td class="n">${e.delta === 0 ? "" : e.delta > 0 ? `+${n(e.delta)}` : `−${n(-e.delta)}`}</td></tr>`,
        )}
    </table></div>`;
}

function vestingBlock(sec: SecurityJson, currency: string): Html | string {
    if (sec.type === "convertible") return "";
    const v = sec.vested;
    const sched = sec.vesting;
    const status = v
        ? html`<p>Vested <strong>${n(v.vested)}</strong> of ${n(v.quantity)}; unvested ${n(v.unvested)}.
              ${v.vestingEnded ? html` Vesting ended on ${v.vestingEnded}.` : ""}
              ${v.exercisable !== null ? html` Vested and not yet exercised: <strong>${n(v.exercisable)}</strong>${v.exerciseCost !== null && v.exercisable > 0 ? html`, which cost ${formatMoney(v.exerciseCost, currency)} to exercise` : ""}.` : ""}
              ${v.unvestedShares > 0 ? html` Shares held that are still unvested (subject to the company's repurchase right): ${n(v.unvestedShares)}.` : ""}</p>`
        : "";
    if (!sched)
        return html`${status}<p class="muted small">No vesting schedule: vested in full on ${sec.issued}.</p>`;
    return html`${status}
        <p class="small">Schedule: ${sched.months} months from ${sched.start}, ${sched.frequency},
        ${sched.cliffMonths ? `${sched.cliffMonths}-month cliff` : "no cliff"}, running total rounded ${sched.rounding}; fully vested on ${sched.fullyVestedOn}.
        ${sec.type === "grant" && sec.acceleration !== "none" ? html`Acceleration: ${sec.acceleration} trigger (recorded only; never applied automatically).` : ""}</p>
        <details><summary class="small">Every vesting date</summary><div class="table"><table>
            <tr><th>Date</th><th class="n">Vests</th><th class="n">Total vested</th></tr>
            ${sched.events.map((e) => html`<tr><td>${e.date}</td><td class="n">${n(e.vests)}</td><td class="n">${n(e.total)}</td></tr>`)}
        </table></div></details>`;
}

function securitySummary(sec: SecurityJson, currency: string): Html {
    const money = (s: string | null) => (s === null ? "—" : formatMoney(s, currency));
    if (sec.type === "convertible") {
        return html`<p>${sec.instrument === "safe" ? "SAFE" : "Convertible note"} for ${money(sec.principal)}, issued ${sec.issued}.
            Cap ${money(sec.cap)}; discount ${sec.discount ? `${sec.discount}%` : "none"}; MFN ${sec.mfn ? "yes" : "no"}${sec.instrument === "safe" ? `; ${sec.postMoney ? "post-money" : "pre-money"} cap` : html`; interest ${sec.interestRate ?? "0"}% a year (accrued ${money(sec.accruedInterest)}); maturity ${sec.maturity ?? "—"}`}.
            Status: ${sec.status}${sec.convertedInto ? html` into <a href="/admin/securities/${sec.convertedInto}">${sec.convertedInto}</a>` : ""}.</p>`;
    }
    if (sec.type === "share") {
        return html`<p>${n(sec.outstanding)} ${sec.className} shares outstanding of ${n(sec.quantity)} issued on ${sec.issued} at ${money(sec.pricePerShare)} a share.
            ${sec.transferred ? `Transferred ${n(sec.transferred)}. ` : ""}${sec.repurchased ? `Repurchased ${n(sec.repurchased)}. ` : ""}${sec.cancelled ? `Cancelled ${n(sec.cancelled)}. ` : ""}
            ${sec.from ? html`From ${sec.from}.` : ""}</p>`;
    }
    return html`<p>${sec.grantType} award of ${n(sec.quantity)} ${sec.className} granted ${sec.issued}${sec.grantType === "RSU" ? "" : html` at ${money(sec.exercisePrice)} a share`}.
        Outstanding ${n(sec.outstanding)}; exercised ${n(sec.exercised)}; cancelled ${n(sec.cancelled)}; expired ${n(sec.expired)}.
        ${sec.expires ? html`Expires ${sec.expires}.` : ""} ${sec.earlyExercise ? "Early exercise allowed." : ""}
        ${sec.pastExpiration ? html`<span class="badge s-warn">past its expiration date: record the expiry if it lapsed</span>` : ""}</p>`;
}

// --- the holder portal --------------------------------------------------------------------------

export function mePage(c: Chrome, d: MyHoldings): string {
    return layout(
        "My equity",
        c,
        html`<h1>${d.holder.name}</h1>
        <p class="muted">Your equity in ${d.company.name} as of ${d.asOf}.</p>
        ${asOfForm("/me", d.asOf)}
        ${
            d.ownership
                ? html`<div class="grid"><div class="card stat"><div class="muted small">Your fully diluted shares</div><div class="value">${n(d.ownership.yours)}</div></div>
            <div class="card stat"><div class="muted small">Of the company, fully diluted</div><div class="value">${d.ownership.percent}</div><div class="muted small">of ${n(d.ownership.fullyDiluted)} shares, rounded down</div></div></div>`
                : ""
        }
        ${d.securities.length === 0 ? html`<p>Nothing is recorded for you on this date.</p>` : ""}
        ${d.securities.map(
            (
                sec,
            ) => html`<section class="card stack"><h2>${sec.id}</h2>${securitySummary(sec, d.company.currency)}${vestingBlock(sec, d.company.currency)}
                <details><summary class="small">How this was calculated</summary>${historyTable(sec, false)}</details></section>`,
        )}
        ${d.documents.length ? html`<h2>Documents</h2><ul class="plain">${d.documents.map((doc) => html`<li><a href="/documents/${doc.id}/download">${doc.name}</a> <span class="muted small">${n(doc.size)} bytes</span></li>`)}</ul>` : ""}
        <p class="muted small">Figures are computed from the company's ledger. Questions about them go to the company.</p>`,
        "me",
    );
}

// --- the cap table ------------------------------------------------------------------------------

function capTableBody(d: CapTableData, links: boolean): Html {
    const t = d.capTable;
    const money = (s: string | null) => (s === null ? "—" : formatMoney(s, d.company.currency));
    const holderCell = (r: (typeof t.holders)[number]) =>
        links
            ? html`<a href="/admin/holders/${r.holder}${q({ asOf: t.asOf })}">${r.name}</a>`
            : html`${r.name}`;
    return html`<div class="table"><table>
        <tr><th>Holder</th>${t.classes.map((cl) => html`<th class="n">${cl.name}</th>`)}<th class="n">Outstanding</th><th class="n">%</th><th class="n">Options and RSUs</th><th class="n">Fully diluted</th><th class="n">%</th></tr>
        ${t.holders.map(
            (
                r,
            ) => html`<tr><td>${holderCell(r)}</td>${t.classes.map((cl) => html`<td class="n">${r.shares[cl.key] ? n(r.shares[cl.key] as number) : ""}</td>`)}
                <td class="n">${n(r.outstanding)}</td><td class="n">${r.outstandingPct.text}</td><td class="n">${r.awards ? n(r.awards) : ""}</td>
                <td class="n">${n(r.fullyDiluted)}</td><td class="n">${r.fullyDilutedPct.text}</td></tr>`,
        )}
        ${t.pools.map(
            (p) =>
                html`<tr class="sub"><td>Available in ${p.name}</td>${t.classes.map(() => html`<td></td>`)}<td></td><td></td><td></td><td class="n">${n(p.available)}</td><td class="n">${p.fullyDilutedPct.text}</td></tr>`,
        )}
        <tr class="sub"><td>Rounding remainder</td>${t.classes.map(() => html`<td></td>`)}<td></td><td class="n">${t.totals.outstandingRemainder.text}</td><td></td><td></td><td class="n">${t.totals.fullyDilutedRemainder.text}</td></tr>
        <tr class="total"><td>Total</td>${t.classes.map((cl) => html`<td class="n">${n(cl.outstanding)}</td>`)}<td class="n">${n(t.totals.outstanding)}</td><td class="n">${t.totals.outstanding ? "100.0000%" : ""}</td>
            <td class="n">${n(t.holders.reduce((a, r) => a + r.awards, 0))}</td><td class="n">${n(t.totals.fullyDiluted)}</td><td class="n">${t.totals.fullyDiluted ? "100.0000%" : ""}</td></tr>
    </table></div>
    <h2>Share classes and pools</h2>
    <div class="table"><table>
        <tr><th>Class</th><th>Kind</th><th class="n">Authorised</th><th class="n">Outstanding</th><th class="n">Conversion ratio</th><th class="n">As converted</th></tr>
        ${t.classes.map((cl) => html`<tr><td>${cl.name} <span class="muted small">${cl.key}</span></td><td>${cl.kind}</td><td class="n">${n(cl.authorized)}</td><td class="n">${n(cl.outstanding)}</td><td class="n">${cl.conversionRatio}</td><td class="n">${n(cl.asConverted)}</td></tr>`)}
    </table></div>
    ${
        t.pools.length
            ? html`<div class="table"><table>
        <tr><th>Pool</th><th>Class</th><th class="n">Size</th><th class="n">Outstanding awards</th><th class="n">Exercised</th><th class="n">Available</th></tr>
        ${t.pools.map((p) => html`<tr><td>${p.name} <span class="muted small">${p.key}</span></td><td>${p.class}</td><td class="n">${n(p.size)}</td><td class="n">${n(p.outstanding)}</td><td class="n">${n(p.exercised)}</td><td class="n">${n(p.available)}</td></tr>`)}
    </table></div>`
            : ""
    }
    ${
        t.convertibles.length
            ? html`<h2>SAFEs and convertible notes (not in the counts above)</h2><div class="table"><table>
        <tr><th>ID</th><th>Holder</th><th>Issued</th><th class="n">Amount</th><th class="n">Interest to date</th><th class="n">Cap</th><th class="n">Discount</th><th>Terms</th></tr>
        ${t.convertibles.map(
            (
                cv,
            ) => html`<tr><td>${links ? html`<a href="/admin/securities/${cv.security}">${cv.security}</a>` : cv.security}</td><td>${cv.name}</td><td>${cv.issued}</td>
            <td class="n">${money(cv.principal)}</td><td class="n">${cv.instrument === "note" ? money(cv.accruedInterest) : ""}</td><td class="n">${money(cv.cap)}</td>
            <td class="n">${cv.discount ? `${cv.discount}%` : "—"}</td><td>${cv.instrument === "safe" ? (cv.postMoney ? "post-money SAFE" : "pre-money SAFE") : `note, ${cv.interestRate ?? "0"}%`}${cv.mfn ? ", MFN" : ""}</td></tr>`,
        )}
    </table></div>`
            : ""
    }
    <h2>How these numbers are calculated</h2>
    <ul class="small">${t.rules.map((r) => html`<li>${r}</li>`)}</ul>
    ${links ? html`<p class="small muted">Open a holder to see every transaction behind their row.</p>` : ""}`;
}

export function capTablePage(c: Chrome, d: CapTableData): string {
    const t = d.capTable;
    return layout(
        "Cap table",
        c,
        html`<h1>Cap table</h1>
        <p class="muted">As of ${t.asOf}${d.knownOn ? html`, as recorded by the end of ${d.knownOn}` : ""}.
            <a href="/admin/print${q({ asOf: t.asOf })}">Printable</a> · <a href="/admin/export/captable.csv${q({ asOf: t.asOf })}">CSV</a></p>
        ${asOfForm("/admin", t.asOf, html`<div><label for="knownOn">As recorded on <span class="hint">optional</span></label><input type="date" id="knownOn" name="knownOn" value="${d.knownOn ?? ""}"></div>`)}
        <div class="grid">
            <div class="card stat"><div class="muted small">Outstanding (as converted)</div><div class="value">${n(t.totals.outstanding)}</div></div>
            <div class="card stat"><div class="muted small">Fully diluted</div><div class="value">${n(t.totals.fullyDiluted)}</div></div>
            <div class="card stat"><div class="muted small">Holders</div><div class="value">${n(t.holders.length)}</div></div>
        </div>
        <h2>By holder</h2>
        ${t.holders.length === 0 && t.classes.length === 0 ? html`<p>Nothing recorded yet. ${isAdmin(c) ? html`Start by <a href="/admin/record/createClass">creating a share class</a>, or import from another tool with <code>capledger import</code>.` : ""}</p>` : capTableBody(d, true)}`,
        "captable",
    );
}

export function printPage(c: Chrome, d: CapTableData): string {
    return layout(
        "Cap table",
        c,
        html`<h1>${d.company.name}: capitalization table</h1>
        <p>As of ${d.capTable.asOf}. Printed from capledger ${VERSION}, from a ledger of ${n(d.ledger.transactions)} transactions whose newest hash is <code>${d.ledger.head ?? "none"}</code>. Use your browser's Print command.</p>
        ${capTableBody(d, false)}
        <p class="small">${DISCLAIMER}</p>`,
        "captable",
    );
}

// --- holders and securities ---------------------------------------------------------------------

export function holdersPage(c: Chrome, holders: HolderJson[], error: string | null): string {
    return layout(
        "Holders",
        c,
        html`<h1>Holders</h1>
        <div class="table"><table><tr><th>Name</th><th>Kind</th><th>Email</th><th>Added</th></tr>
            ${holders.map((h) => html`<tr><td><a href="/admin/holders/${h.id}">${h.name}</a></td><td>${h.kind}</td><td>${h.email ?? ""}</td><td>${(h.createdAt ?? "").slice(0, 10)}${h.source !== "capledger" ? html` <span class="muted small">imported</span>` : ""}</td></tr>`)}
        </table></div>
        ${
            isAdmin(c)
                ? html`<h2>Add a holder</h2>${error ? html`<p class="error">${error}</p>` : ""}
            <form method="post" action="/admin/holders" class="card narrow">${csrfField(c)}
                <label for="name">Name</label><input type="text" id="name" name="name" required maxlength="200">
                <label for="email">Email <span class="hint">optional</span></label><input type="email" id="email" name="email">
                <label for="kind">Kind</label><select id="kind" name="kind"><option value="individual">individual</option><option value="entity">entity</option></select>
                <button type="submit">Add holder</button></form>`
                : ""
        }`,
        "holders",
    );
}

export function holderPage(c: Chrome, d: HolderDetail, error: string | null): string {
    const h = d.holder;
    return layout(
        h.name,
        c,
        html`<h1>${h.name}</h1>
        <p class="muted">${h.kind}${h.email ? html` · ${h.email}` : ""} · holder ${h.id}</p>
        ${asOfForm(`/admin/holders/${h.id}`, d.asOf)}
        ${d.securities.length === 0 ? html`<p>Nothing recorded for this holder on ${d.asOf}.</p>` : ""}
        ${d.securities.map(
            (
                sec,
            ) => html`<section class="card stack"><h2><a href="/admin/securities/${sec.id}${q({ asOf: d.asOf })}">${sec.id}</a></h2>
                ${securitySummary(sec, c.currency)}${vestingBlock(sec, c.currency)}${historyTable(sec, true)}</section>`,
        )}
        <h2>Portal sign-in</h2>
        ${d.users.length ? html`<p>${d.users.map((u) => html`${u.email}${u.disabled ? " (disabled)" : ""} `)} · <a href="/admin/users">manage</a></p>` : html`<p class="muted">No sign-in yet. ${isAdmin(c) ? html`<a href="/admin/users">Add one</a> to let them see their own holdings.` : ""}</p>`}
        ${
            isAdmin(c)
                ? html`<h2>Edit details</h2><p class="muted small">Names and emails are not part of the ledger; holdings change only through transactions.</p>
            ${error ? html`<p class="error">${error}</p>` : ""}
            <form method="post" action="/admin/holders/${h.id}" class="card narrow">${csrfField(c)}
                <label for="name">Name</label><input type="text" id="name" name="name" value="${h.name}" required>
                <label for="email">Email</label><input type="email" id="email" name="email" value="${h.email ?? ""}">
                <button type="submit">Save</button></form>`
                : ""
        }`,
        "holders",
    );
}

const ACTIONS: Record<string, [string, string][]> = {
    share: [
        ["transferShares", "Transfer"],
        ["repurchaseShares", "Repurchase"],
        ["cancelSecurity", "Cancel"],
    ],
    grant: [
        ["exerciseAward", "Exercise or settle"],
        ["cancelSecurity", "Cancel"],
        ["expireAward", "Expire"],
    ],
    convertible: [
        ["convertConvertible", "Record a conversion"],
        ["cancelSecurity", "Cancel"],
    ],
};

export function securityPage(c: Chrome, d: SecurityData): string {
    const sec = d.security;
    return layout(
        sec.id,
        c,
        html`<h1>${sec.id} <span class="muted small">${sec.holderName}</span></h1>
        ${asOfForm(`/admin/securities/${sec.id}`, d.asOf)}
        ${securitySummary(sec, c.currency)}
        ${vestingBlock(sec, c.currency)}
        <h2>Every transaction behind it</h2>
        ${historyTable(sec, true)}
        ${sec.type === "convertible" && sec.status === "outstanding" ? html`<p><a class="button" href="/admin/securities/${sec.id}/conversion">Calculate a conversion</a></p>` : ""}
        ${isAdmin(c) ? html`<h2>Record</h2><p>${(ACTIONS[sec.type] ?? []).map(([op, label]) => html`<a class="button secondary" href="/admin/record/${op}${q({ security: sec.id })}">${label}</a> `)}</p>` : ""}
        ${d.documents.length ? html`<h2>Documents</h2>${docList(c, d.documents, `/admin/securities/${sec.id}`)}` : ""}`,
        "holders",
    );
}

function docList(c: Chrome, docs: DocumentJson[], back: string): Html {
    return html`<ul class="plain">${docs.map(
        (doc) => html`<li><a href="/documents/${doc.id}/download">${doc.name}</a>
            <span class="muted small">${n(doc.size)} bytes · SHA-256 ${doc.sha256.slice(0, 12)}… · ${doc.holderVisible ? "holder can see it" : "admins and viewers only"}</span>
            ${isAdmin(c) ? html`<form method="post" action="/admin/documents/${doc.id}/delete" class="inline">${csrfField(c)}<input type="hidden" name="back" value="${back}"><button class="small secondary" type="submit">Delete</button></form>` : ""}</li>`,
    )}</ul>`;
}

// --- the ledger ---------------------------------------------------------------------------------

function dataTable(data: Record<string, unknown>): Html {
    return html`<div class="table"><table>${Object.entries(data).map(
        ([k, v]) =>
            html`<tr><th>${k}</th><td>${v !== null && typeof v === "object" ? html`<code>${JSON.stringify(v)}</code>` : String(v)}</td></tr>`,
    )}</table></div>`;
}

export function ledgerPage(
    c: Chrome,
    d: TxnList,
    verify: VerifyData,
    filters: Record<string, string>,
): string {
    const offset = Number(filters.offset ?? 0);
    return layout(
        "Ledger",
        c,
        html`<h1>Ledger</h1>
        <p class="${verify.ok && verify.rulesOk ? "notice" : "error"}">${
            verify.ok && verify.rulesOk
                ? `${n(verify.transactions)} transactions; the hash chain is intact and every rule holds. Newest hash: ${verify.head ?? "none"}.`
                : verify.ok
                  ? `The rules don't hold: ${verify.problem ?? ""}`
                  : `The hash chain breaks at transaction ${verify.brokenAt ?? "?"}: a row was changed outside capledger. Restore a backup.`
        }</p>
        <p class="muted small">Transactions are never edited or deleted. A reversal takes a transaction out of every calculation; both stay here. The chain shows a changed row, but not rows lost from the end: keep the count and newest hash above somewhere else (exports and backups print them too) and compare. <a href="/admin/export/ledger.csv">Export CSV</a></p>
        <form method="get" action="/admin/ledger" class="row noprint">
            <div><label for="security">Security</label><input type="text" id="security" name="security" value="${filters.security ?? ""}"></div>
            <div><label for="kind">Kind</label><input type="text" id="kind" name="kind" value="${filters.kind ?? ""}" placeholder="share.issue"></div>
            <button type="submit" class="secondary">Filter</button>
        </form>
        <div class="table"><table>
            <tr><th>#</th><th>Effective</th><th>Kind</th><th>Detail</th><th>Recorded</th></tr>
            ${d.transactions.map(
                (
                    t,
                ) => html`<tr class="${t.reversedBy !== null ? "reversed" : ""}"><td><a href="/admin/ledger/${t.id}">${t.id}</a></td><td>${t.date}</td><td>${kindBadge(t)}</td>
                    <td class="small">${summary(t)}${t.reversedBy !== null ? html` <span class="badge s-bad">reversed by #${t.reversedBy}</span>` : ""}${t.documents ? html` <span class="badge">${t.documents} doc</span>` : ""}</td>
                    <td class="small muted">${(t.recordedAt ?? "").slice(0, 16).replace("T", " ")} ${t.recordedBy}</td></tr>`,
            )}
        </table></div>
        <p>${offset > 0 ? html`<a href="/admin/ledger${q({ ...filters, offset: Math.max(0, offset - 100) })}">Newer</a> ` : ""}${offset + 100 < d.total ? html`<a href="/admin/ledger${q({ ...filters, offset: offset + 100 })}">Older</a>` : ""}</p>`,
        "ledger",
    );
}

function summary(t: TxnJson): string {
    const d = t.data as Record<string, string | number | boolean | null>;
    const parts: string[] = [];
    for (const k of [
        "security",
        "newSecurity",
        "class",
        "pool",
        "quantity",
        "authorized",
        "size",
        "principal",
        "reverses",
        "reason",
    ]) {
        if (d[k] !== undefined && d[k] !== null) parts.push(`${k} ${d[k]}`);
    }
    return parts.join(" · ");
}

export function txnPage(
    c: Chrome,
    t: TxnJson & { hash: string },
    docs: DocumentJson[],
    error: string | null,
): string {
    return layout(
        `Transaction ${t.id}`,
        c,
        html`<h1>#${t.id}: ${t.label}</h1>
        <p class="muted">Effective ${t.date}; recorded ${t.recordedAt ?? ""} by ${t.recordedBy}.</p>
        ${t.reversedBy !== null ? html`<p class="error">Reversed by <a href="/admin/ledger/${t.reversedBy}">#${t.reversedBy}</a>: it counts in no calculation.</p>` : ""}
        ${t.reverses !== null ? html`<p class="notice">This reverses <a href="/admin/ledger/${t.reverses}">#${t.reverses}</a>.</p>` : ""}
        ${dataTable(t.data)}
        ${t.memo ? html`<h2>Memo</h2><p style="white-space: pre-wrap">${t.memo}</p>` : ""}
        <p class="muted small">Hash <code>${t.hash}</code></p>
        <h2>Documents</h2>
        ${docs.length ? docList(c, docs, `/admin/ledger/${t.id}`) : html`<p class="muted">None attached.</p>`}
        ${error ? html`<p class="error">${error}</p>` : ""}
        ${
            isAdmin(c)
                ? html`<form method="post" action="/admin/ledger/${t.id}/documents" enctype="multipart/form-data" class="card narrow">${csrfField(c)}
            <label for="file">Attach a document <span class="hint">board consent, grant agreement, SAFE; at most 20 MB</span></label><input type="file" id="file" name="file" required>
            <label><input type="checkbox" name="holderVisible" value="true"> The holder in this transaction may download it</label>
            <button type="submit">Attach</button></form>`
                : ""
        }
        ${
            isAdmin(c) && t.kind !== "reversal" && t.reversedBy === null
                ? html`<h2>Correct a mistake</h2>
            <p class="small">A reversal takes this transaction out of every calculation, on every date. It stays in the ledger, marked reversed. Anything recorded later that depends on it must be reversed first.</p>
            <form method="post" action="/admin/record/reverseTransaction" class="card narrow">${csrfField(c)}
                <input type="hidden" name="transaction" value="${t.id}">
                <label for="reason">Reason</label><textarea id="reason" name="reason" required maxlength="2000"></textarea>
                <button type="submit" name="_action" value="preview" class="secondary">Preview the reversal</button></form>`
                : ""
        }`,
        "ledger",
    );
}

// --- record forms -------------------------------------------------------------------------------

export function recordIndex(c: Chrome, ops: Operation[]): string {
    return layout(
        "Record",
        c,
        html`<h1>Record a transaction</h1>
        <p>Every form shows a preview first: the transaction exactly as it would be recorded, checked against the whole ledger. Nothing is saved until you confirm.</p>
        <ul class="plain">${ops.filter((o) => o.name !== "reverseTransaction").map((o) => html`<li><a href="/admin/record/${o.name}">${o.summary}</a></li>`)}</ul>
        <p class="muted small">To correct a mistake, open the transaction in the ledger and reverse it.</p>`,
        "record",
    );
}

function field(p: Param, value: string, options: FormOptions): Html {
    const id = `f-${p.name}`;
    const label = html`<label for="${id}">${p.label}${p.required ? "" : html` <span class="hint">optional</span>`}<span class="hint">${p.description}</span></label>`;
    const choices =
        p.name === "holder" || p.name === "to"
            ? options.holders
            : p.name === "class" || p.name === "intoClass"
              ? options.classes
              : p.name === "pool" && p.in !== "path"
                ? options.pools
                : null;
    if (choices && p.type !== "boolean" && (choices.length > 0 || p.name !== "class")) {
        return html`${label}<select id="${id}" name="${p.name}" ${p.required ? new Html("required") : ""}>
            <option value="">—</option>${choices.map(([k, name]) => html`<option value="${k}" ${k === value ? new Html("selected") : ""}>${name} (${k})</option>`)}</select>`;
    }
    if (p.enum || p.type === "boolean") {
        const opts: [string, string][] = p.enum
            ? p.enum.map((e) => [e, e])
            : [
                  ["true", "yes"],
                  ["false", "no"],
              ];
        return html`${label}<select id="${id}" name="${p.name}" ${p.required ? new Html("required") : ""}>
            ${p.required && !p.type.startsWith("bool") ? "" : html`<option value="">${p.type === "boolean" ? "default" : "—"}</option>`}
            ${opts.map(([k, text]) => html`<option value="${k}" ${k === value ? new Html("selected") : ""}>${text}</option>`)}</select>`;
    }
    if (p.name === "memo" || p.name === "reason")
        return html`${label}<textarea id="${id}" name="${p.name}" maxlength="${p.max ?? 2000}" ${p.required ? new Html("required") : ""}>${value}</textarea>`;
    const type = p.date ? "date" : p.type === "integer" ? "number" : "text";
    return html`${label}<input type="${type}" id="${id}" name="${p.name}" value="${value}" ${p.decimal ? new Html('inputmode="decimal"') : ""} ${p.required ? new Html("required") : ""}>`;
}

export function recordPage(
    c: Chrome,
    op: Operation,
    values: Record<string, unknown>,
    options: FormOptions,
    result: { error: string } | { preview: unknown } | null,
): string {
    const val = (name: string) => (values[name] === undefined ? "" : String(values[name]));
    const preview =
        result && "preview" in result
            ? (result.preview as { result: { transaction: TxnJson } }).result.transaction
            : null;
    return layout(
        op.summary,
        c,
        html`<h1>${op.summary}</h1>
        ${result && "error" in result ? html`<p class="error">${result.error}</p>` : ""}
        ${
            preview
                ? html`<div class="notice stack"><p><strong>Preview.</strong> Checked against the whole ledger; nothing is saved yet. It would be recorded as:</p>
            ${dataTable({ kind: preview.kind, date: preview.date, ...preview.data, memo: preview.memo })}</div>`
                : ""
        }
        <form method="post" action="/admin/record/${op.name}" class="card narrow">${csrfField(c)}
            ${op.params.map((p) => field(p, val(p.name), options))}
            <button type="submit" name="_action" value="preview" class="${preview ? "secondary" : ""}">Preview</button>
            ${preview ? html` <button type="submit" name="_action" value="record">Record it</button>` : ""}
        </form>`,
        "record",
    );
}

// --- calculators --------------------------------------------------------------------------------

function selectOf(
    name: string,
    label: string,
    choices: [string, string][],
    value: string | undefined,
): Html {
    return html`<div><label for="f-${name}">${label} <span class="hint">optional</span></label><select id="f-${name}" name="${name}"><option value="">—</option>
        ${choices.map(([k, text]) => html`<option value="${k}" ${k === value ? new Html("selected") : ""}>${text}</option>`)}</select></div>`;
}

function input(
    name: string,
    label: string,
    value: string | undefined,
    hint = "",
    type = "text",
): Html {
    return html`<div><label for="f-${name}">${label}${hint ? html` <span class="hint">${hint}</span>` : ""}</label><input type="${type}" id="f-${name}" name="${name}" value="${value ?? ""}"></div>`;
}

export function conversionPage(
    c: Chrome,
    sec: SecurityData,
    query: Record<string, string>,
    result: ConversionData | null,
    error: string | null,
    options: FormOptions,
): string {
    const s = sec.security;
    const money = (x: string) => formatMoney(x, c.currency);
    return layout(
        `Convert ${s.id}`,
        c,
        html`<h1>Conversion of ${s.id} <span class="muted small">${s.holderName}</span></h1>
        <p>A calculator: it proposes the numbers, and nothing is recorded until you review them and record the conversion yourself.</p>
        <form method="get" class="card"><div class="row">
            ${input("date", "Financing date", query.date, "", "date")}
            ${input("roundPrice", "Round price per share", query.roundPrice)}
            ${input("capitalization", "Capitalization (shares)", query.capitalization, "fully diluted total when empty", "number")}
            ${selectOf("intoClass", "Into class", options.classes, query.intoClass)}
            ${input("priceDecimals", "Price decimals", query.priceDecimals, "default 4", "number")}
            <button type="submit">Calculate</button></div></form>
        ${error ? html`<p class="error">${error}</p>` : ""}
        ${
            result
                ? html`<div class="estimate"><strong>${result.notice}</strong></div>
            <h2>${n(result.conversion.shares)} shares at ${money(result.conversion.price)}</h2>
            <ol class="steps">${result.steps.map((st) => html`<li>${st}</li>`)}</ol>
            ${isAdmin(c) ? html`<p><a class="button" href="/admin/record/convertConvertible${q(result.proposal.params as Record<string, string>)}">Review and record this conversion</a></p>` : ""}`
                : ""
        }`,
        "holders",
    );
}

export function modelPage(
    c: Chrome,
    query: Record<string, string>,
    result: RoundData | null,
    error: string | null,
    options: FormOptions,
): string {
    const money = (x: string) => formatMoney(x, c.currency);
    return layout(
        "Round modeller",
        c,
        html`<h1>Round modeller</h1>
        <p>Pro forma ownership after a priced round: the price per share, an option pool top-up, SAFE and note conversions and the new money. Results are estimates; nothing is recorded.</p>
        <form method="get" class="card"><div class="row">
            ${input("preMoney", "Pre-money valuation", query.preMoney)}
            ${input("newMoney", "New money", query.newMoney)}
            ${input("asOf", "As of", query.asOf, "today when empty", "date")}
            ${input("poolTarget", "Pool target %", query.poolTarget, "of post-money; empty for no top-up")}
            ${input("poolIncrease", "Pool increase", query.poolIncrease, "new pool shares, instead of a target", "number")}
            <div><label for="f-poolTiming">Pool top-up</label><select id="f-poolTiming" name="poolTiming">
                <option value="before" ${query.poolTiming !== "after" ? new Html("selected") : ""}>before the round (in the pre-money)</option>
                <option value="after" ${query.poolTiming === "after" ? new Html("selected") : ""}>after the round</option></select></div>
            ${selectOf("pool", "Pool", options.pools, query.pool)}
            ${selectOf("intoClass", "Convertibles into", options.classes, query.intoClass)}
            ${input("seriesName", "Series", query.seriesName, "default Series A")}
            ${input("priceDecimals", "Price decimals", query.priceDecimals, "default 4", "number")}
            <button type="submit">Model it</button></div></form>
        ${error ? html`<p class="error">${error}</p>` : ""}
        ${
            result
                ? html`<div class="estimate"><strong>${result.notice}</strong></div>
            <div class="grid">
                <div class="card stat"><div class="muted small">Price per share</div><div class="value">${money(result.pricePerShare)}</div></div>
                <div class="card stat"><div class="muted small">New money shares</div><div class="value">${n(result.newMoneyShares)}</div></div>
                <div class="card stat"><div class="muted small">Pool top-up</div><div class="value">${n(result.poolTopUp)}</div><div class="muted small">pool after: ${result.after.poolPct}</div></div>
                <div class="card stat"><div class="muted small">Post-money fully diluted</div><div class="value">${n(result.after.fullyDiluted)}</div></div>
            </div>
            <h2>Pro forma (fully diluted)</h2>
            <div class="table"><table><tr><th>Holder</th><th class="n">Before</th><th class="n">%</th><th class="n">After</th><th class="n">%</th></tr>
                ${result.rows.map((r) => html`<tr class="${r.kind === "holder" ? "" : "sub"}"><td>${r.name}</td><td class="n">${n(r.before)}</td><td class="n">${r.beforePct}</td><td class="n">${n(r.after)}</td><td class="n">${r.afterPct}</td></tr>`)}
                <tr class="sub"><td>Rounding remainder</td><td></td><td class="n">${result.remainders.before}</td><td></td><td class="n">${result.remainders.after}</td></tr>
                <tr class="total"><td>Total</td><td class="n">${n(result.before.fullyDiluted)}</td><td class="n">100.0000%</td><td class="n">${n(result.after.fullyDiluted)}</td><td class="n">100.0000%</td></tr>
            </table></div>
            ${
                result.conversions.length
                    ? html`<h2>Conversions</h2><div class="table"><table>
                <tr><th>ID</th><th>Holder</th><th class="n">Amount</th><th class="n">Cap price</th><th class="n">Discount price</th><th>Uses</th><th class="n">Shares</th></tr>
                ${result.conversions.map((cv) => html`<tr><td>${cv.security}</td><td>${cv.name}</td><td class="n">${money(cv.amount)}</td><td class="n">${cv.capPrice ? money(cv.capPrice) : "—"}</td><td class="n">${money(cv.discountPrice)}</td><td>${cv.basis}${cv.mfnFrom.length ? " (MFN)" : ""}</td><td class="n">${n(cv.shares)}</td></tr>`)}
            </table></div>`
                    : ""
            }
            <h2>The calculation, step by step</h2>
            <ol class="steps">${result.steps.map((st) => html`<li>${st}</li>`)}</ol>
            ${
                isAdmin(c) && result.proposals.length
                    ? html`<h2>Proposed transactions</h2><p class="small">Record them only once the round has closed and the numbers match the closing documents.</p>
                <ul class="plain">${result.proposals.map((p) => html`<li><a href="/admin/record/${p.op}${q(p.params as Record<string, string>)}">${p.op}</a> <span class="muted small">${p.note}</span></li>`)}</ul>`
                    : ""
            }
            <p class="small muted">Liquidation preference waterfalls are not modelled in this version.</p>`
                : ""
        }`,
        "model",
    );
}

// --- users, audit, company ----------------------------------------------------------------------

export function usersPage(
    c: Chrome,
    users: UserJson[],
    tokens: TokenJson[],
    holders: HolderJson[],
    notice: Notice | null,
    error: string | null,
): string {
    return layout(
        "Users",
        c,
        html`<h1>Users</h1>
        ${error ? html`<p class="error">${error}</p>` : ""}
        ${
            notice?.kind === "user" && notice.credentials
                ? html`<div class="notice stack"><p><strong>Send these to ${notice.user.email} privately. They are not shown again.</strong></p>
            <p>Password: <span class="key">${notice.credentials.password}</span></p>
            <p>TOTP secret for their authenticator app: <span class="key">${notice.credentials.totpSecret}</span></p>
            <p class="small">Or as a link: <code>${notice.credentials.otpauth}</code></p></div>`
                : ""
        }
        ${notice?.kind === "user" && !notice.credentials ? html`<p class="notice">Added ${notice.user.email}. Create a sign-in link below and send it to them.</p>` : ""}
        ${notice?.kind === "link" ? html`<div class="notice stack"><p><strong>Send this one-time link to the holder.</strong> It works once, until ${notice.expiresAt}, and replaces earlier unused links.</p><p><span class="key">${notice.url}</span></p></div>` : ""}
        ${notice?.kind === "token" ? html`<div class="notice stack"><p><strong>API token "${notice.label}". It is not shown again.</strong></p><p><span class="key">${notice.token}</span></p></div>` : ""}
        <div class="table"><table><tr><th>Email</th><th>Role</th><th>Holder</th><th></th></tr>
            ${users.map(
                (
                    u,
                ) => html`<tr><td>${u.email}${u.disabled ? html` <span class="badge s-bad">disabled</span>` : ""}</td><td>${u.role}</td><td>${u.holderName ?? ""}</td><td>
                    ${u.role === "holder" && !u.disabled ? html`<form method="post" action="/admin/users/${u.id}/link" class="inline">${csrfField(c)}<button class="small secondary" type="submit">Sign-in link</button></form> ` : ""}
                    <form method="post" action="/admin/users/${u.id}/${u.disabled ? "enable" : "disable"}" class="inline">${csrfField(c)}<button class="small secondary" type="submit">${u.disabled ? "Enable" : "Disable"}</button></form></td></tr>`,
            )}
        </table></div>
        <h2>Add a user</h2>
        <form method="post" action="/admin/users" class="card narrow">${csrfField(c)}
            <label for="email">Email</label><input type="email" id="email" name="email" required>
            <label for="role">Role <span class="hint">admin: everything; viewer: reads everything, changes nothing; holder: only their own holdings</span></label>
            <select id="role" name="role"><option value="viewer">viewer</option><option value="holder">holder</option><option value="admin">admin</option></select>
            <label for="holder">Holder <span class="hint">for the holder role</span></label>
            <select id="holder" name="holder"><option value="">—</option>${holders.map((h) => html`<option value="${h.id}">${h.name}</option>`)}</select>
            <button type="submit">Add user</button></form>
        <h2>Your API tokens</h2>
        <p class="small">For the CLI and the MCP server. A token has your role.</p>
        ${
            tokens.length
                ? html`<div class="table"><table><tr><th>Label</th><th>Created</th><th>Last used</th><th></th></tr>
            ${tokens.map(
                (
                    t,
                ) => html`<tr><td>${t.label}</td><td>${(t.createdAt ?? "").slice(0, 10)}</td><td>${(t.lastUsedAt ?? "never").slice(0, 10)}</td>
                <td><form method="post" action="/admin/tokens/${t.id}/revoke" class="inline">${csrfField(c)}<button class="small secondary" type="submit">Revoke</button></form></td></tr>`,
            )}</table></div>`
                : ""
        }
        <form method="post" action="/admin/tokens" class="row narrow">${csrfField(c)}
            <div><label for="label">Label</label><input type="text" id="label" name="label" required maxlength="80"></div>
            <button type="submit">Create token</button></form>`,
        "users",
    );
}

export function auditPage(c: Chrome, d: AuditData, filters: Record<string, string>): string {
    const offset = Number(filters.offset ?? 0);
    return layout(
        "Audit log",
        c,
        html`<h1>Audit log</h1>
        <p class="muted small">Every change, every sign-in and every view of equity data. Entries are never edited or deleted.</p>
        <form method="get" action="/admin/audit" class="row noprint"><div><label for="action">Action starts with</label><input type="text" id="action" name="action" value="${filters.action ?? ""}" placeholder="view."></div><button type="submit" class="secondary">Filter</button></form>
        <div class="table"><table><tr><th>When</th><th>Who</th><th>Action</th><th>Subject</th><th>Detail</th></tr>
            ${d.entries.map((e) => html`<tr><td class="small">${(e.at ?? "").replace("T", " ").slice(0, 19)}</td><td class="small">${e.actor}</td><td>${e.action}</td><td class="small">${e.subject}</td><td class="small"><code>${e.detail}</code></td></tr>`)}
        </table></div>
        <p>${offset > 0 ? html`<a href="/admin/audit${q({ ...filters, offset: Math.max(0, offset - 200) })}">Newer</a> ` : ""}${d.entries.length === 200 ? html`<a href="/admin/audit${q({ ...filters, offset: offset + 200 })}">Older</a>` : ""}</p>`,
        "audit",
    );
}

export function companyPage(c: Chrome, co: CompanyJson, error: string | null): string {
    return layout(
        "Company",
        c,
        html`<h1>Company</h1>
        ${error ? html`<p class="error">${error}</p>` : ""}
        <form method="post" action="/admin/company" class="card narrow">${csrfField(c)}
            <label for="name">Name</label><input type="text" id="name" name="name" value="${co.name}" required>
            <label for="currency">Currency <span class="hint">every amount is in this currency</span></label><input type="text" id="currency" name="currency" value="${co.currency}" maxlength="3" required>
            <label><input type="checkbox" name="holdersSeeTotals" value="true" ${co.holdersSeeTotals ? new Html("checked") : ""}> Holders see the fully diluted total and their own percentage (never other holders)</label>
            <button type="submit">Save</button></form>`,
        "company",
    );
}

export function apiPage(c: Chrome): string {
    return layout(
        "API",
        c,
        html`<h1>API, CLI and MCP</h1>
        <p>Every page here uses the JSON API described in <a href="/openapi.json">openapi.json</a>. Send an API token as <code>Authorization: Bearer cl_…</code>; create one on the <a href="/admin/users">Users</a> page. Every change accepts <code>?dryRun=true</code>.</p>
        <pre>export CAPLEDGER_URL=https://equity.example.com CAPLEDGER_TOKEN=cl_...
capledger get-cap-table --as-of 2025-01-31
capledger model-round --pre-money 8000000 --new-money 2000000 --pool-target 10
capledger mcp     # a read-only MCP server for agents</pre>`,
        "api",
    );
}
