import { describe, expect, it } from "vitest";
import { signIn, signInWithLink } from "../src/core/users.ts";
import {
    ANON,
    type Answer,
    BASE,
    Browser,
    holderBrowser,
    OPERATOR,
    seed,
    staffBrowser,
    totpNow,
    world,
} from "./helpers.ts";

describe("signing in", () => {
    it("needs the password and a fresh TOTP code, each code once", async () => {
        const w = world();
        const { credentials } = await w.ok("createUser", {
            email: "admin@example.com",
            role: "admin",
        });
        const b = new Browser(w.app);
        await b.get("/login");
        const attempt = (password: string, code: string) =>
            b.post("/login", { _csrf: b.csrf(), email: "admin@example.com", password, code });
        const code = totpNow(credentials.totpSecret, w.now.ms);
        expect((await attempt("wrong", code)).status).toBe(401);
        expect((await attempt(credentials.password, "000000")).status).toBe(401);
        expect((await attempt(credentials.password, code)).status).toBe(303);
        // The same code can't be used again.
        const again = new Browser(w.app);
        await again.get("/login");
        const reuse = await again.post("/login", {
            _csrf: again.csrf(),
            email: "admin@example.com",
            password: credentials.password,
            code,
        });
        expect(reuse.status).toBe(401);
        expect((await b.get("/admin")).status).toBe(200);
        const failures = await w.ok("listAudit", { action: "signin.failed" });
        expect(failures.entries).toHaveLength(3);
    });

    it("limits guessing per address", async () => {
        const w = world();
        const { credentials } = await w.ok("createUser", {
            email: "admin@example.com",
            role: "admin",
        });
        const b = new Browser(w.app);
        await b.get("/login");
        let last = 0;
        for (let i = 0; i < 6; i++)
            last = (
                await b.post("/login", {
                    _csrf: b.csrf(),
                    email: "admin@example.com",
                    password: "x",
                    code: "123456",
                })
            ).status;
        expect(last).toBe(429);
        // Someone guessing from elsewhere doesn't lock the real admin out.
        const real = new Browser(w.app, "203.0.113.77");
        await real.get("/login");
        const ok = await real.post("/login", {
            _csrf: real.csrf(),
            email: "admin@example.com",
            password: credentials.password,
            code: totpNow(credentials.totpSecret, w.now.ms),
        });
        expect(ok.status).toBe(303);
    });

    it("signs holders in with one-time links that previews can't use up", async () => {
        const w = world();
        const { cy } = await seed(w);
        const { b, path } = await holderBrowser(w, cy, "cy@example.com");
        expect((await b.get("/me")).status).toBe(200);
        // Used once: it no longer works, from any browser.
        const other = new Browser(w.app, "198.51.100.30");
        await other.get(path);
        expect(other.lastHtml).toContain("This link has expired");
        await other.get("/login");
        const r = await other.post(path, { _csrf: other.csrf() });
        expect(r.status).toBe(401);
        // Links expire after three days.
        const user = (await w.ok("listUsers")).users.find(
            (u: { email: string }) => u.email === "cy@example.com",
        );
        const link = await w.ok("createSignInLink", { user: user.id });
        w.now.ms += 72 * 3_600_000 + 1;
        const late = new Browser(w.app);
        const lp = new URL(link.url).pathname;
        await late.get("/login");
        expect((await late.post(lp, { _csrf: late.csrf() })).status).toBe(401);
        // Holders have no password, so the password form never signs them in.
        const pw = await late.post("/login", {
            _csrf: late.csrf(),
            email: "cy@example.com",
            password: "",
            code: "000000",
        });
        expect(pw.status).toBe(401);
        // Only holders get links.
        const admin = (await w.ok("createUser", { email: "a@example.com", role: "admin" })).user;
        expect((await w.call(OPERATOR, "createSignInLink", { user: admin.id })).status).toBe(400);
    });

    it("signs a disabled user out everywhere", async () => {
        const w = world();
        await w.ok("createUser", { email: "boss@example.com", role: "admin" });
        const { b, user } = await staffBrowser(w, "viewer");
        await w.ok("updateUser", { user: user.id, disabled: true });
        const r = await b.get("/admin");
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toBe("/login?next=%2Fadmin");
    });
});

describe("CSRF and cross-origin requests", () => {
    it("refuses forms without this site's token", async () => {
        const w = world();
        const { b } = await staffBrowser(w);
        const forged = await b.post("/admin/holders", { _csrf: "forged", name: "Mallory" });
        expect(forged.status).toBe(403);
        const missing = await b.post("/admin/holders", { name: "Mallory" });
        expect(missing.status).toBe(403);
        const crossSite = await b.post(
            "/admin/holders",
            { _csrf: b.csrf(), name: "Mallory" },
            { origin: "https://evil.example" },
        );
        expect(crossSite.status).toBe(403);
        expect((await w.ok("listHolders")).holders).toEqual([]);
        const good = await b.post("/admin/holders", { _csrf: b.csrf(), name: "Real Person" });
        expect(good.status).toBe(303);
    });

    it("needs the CSRF header for API changes made with a browser session", async () => {
        const w = world();
        const { b } = await staffBrowser(w);
        const noHeader = await b.request("/api/holders", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "X" }),
        });
        expect(noHeader.status).toBe(403);
        const textPlain = await b.request("/api/holders", {
            method: "POST",
            headers: { "content-type": "text/plain", "x-csrf-token": b.csrf() },
            body: JSON.stringify({ name: "X" }),
        });
        expect(textPlain.status).toBe(415);
        expect((await b.api("POST", "/api/holders", { name: "X" })).status).toBe(201);
        expect(
            (await b.api("POST", "/api/holders", { name: "Y" }, { origin: "https://evil.example" }))
                .status,
        ).toBe(403);
    });

    it("accepts API tokens without CSRF, and refuses bad ones", async () => {
        const w = world();
        const { user } = await staffBrowser(w);
        const { token } = await w.ok("createApiToken", { label: "ci", email: user.email });
        const call = (auth: string) =>
            w.app.web.handle(
                new Request(`${BASE}/api/holders`, {
                    method: "POST",
                    headers: { authorization: auth, "content-type": "application/json" },
                    body: JSON.stringify({ name: "Via token" }),
                }),
                "192.0.2.1",
            );
        expect((await call(`Bearer ${token}`)).status).toBe(201);
        expect((await call("Bearer cl_nope")).status).toBe(401);
        expect((await call("Basic abc")).status).toBe(401);
    });
});

describe("escaping", () => {
    it("never lets a name become markup", async () => {
        const w = world();
        const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'`;
        const h = (await w.ok("createHolder", { name: evil })).holder.id;
        await w.ok("createClass", {
            date: "2024-01-01",
            name: `<b>Common</b>`,
            kind: "common",
            authorized: 100,
            class: "common",
        });
        await w.ok("issueShares", {
            date: "2024-01-01",
            holder: h,
            class: "common",
            quantity: 1,
            pricePerShare: "0",
            memo: "</textarea><script>x</script>",
        });
        await w.ok("updateCompany", { name: "<i>Acme</i>" });
        const { b } = await staffBrowser(w);
        for (const path of [
            "/admin?asOf=2024-01-01",
            `/admin/holders/${h}?asOf=2024-01-01`,
            "/admin/holders",
            "/admin/ledger",
            "/admin/ledger/2",
            "/admin/print?asOf=2024-01-01",
            "/admin/securities/CS-1?asOf=2024-01-01",
        ]) {
            const res = await b.get(path);
            expect(res.status, path).toBe(200);
            expect(b.lastHtml, path).not.toContain("<script>");
            expect(b.lastHtml, path).not.toContain("<img src=x");
            expect(b.lastHtml, path).not.toContain("<b>Common");
            expect(b.lastHtml, path).not.toContain("<i>Acme");
        }
        expect(b.lastHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    });

    it("sends a policy that allows no scripts and no framing", async () => {
        const w = world();
        const res = await w.app.web.handle(new Request(`${BASE}/login`), "192.0.2.1");
        expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
        expect(res.headers.get("content-security-policy")).not.toContain("script-src");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
        expect(res.headers.get("set-cookie")).toMatch(
            /^__Host-cl_csrf=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/,
        );
    });
});

describe("roles and the holder portal", () => {
    it("shows a holder their own holdings and nothing else", async () => {
        const w = world();
        const { cy, ada } = await seed(w);
        const { b } = await holderBrowser(w, cy, "cy@example.com");
        const page = (await (await b.get("/me?asOf=2025-06-01")).text()) as string;
        expect(page).toContain("OPT-1");
        expect(page).toContain("Vested <strong>16,000</strong> of 48,000");
        // 16,000 vested and unexercised options at $0.10.
        expect(page).toContain("which cost $1,600.00 to exercise");
        for (const other of [
            "Ada Founder",
            "Ben Founder",
            "Seed Fund LP",
            "SAFE-1",
            "CS-1",
            "10,000,000",
            "4,500,000",
        ])
            expect(page, other).not.toContain(other);
        const mine: Answer = await (await b.request("/api/me/holdings?asOf=2025-06-01")).json();
        expect(mine.securities.map((s: { id: string }) => s.id)).toEqual(["OPT-1"]);
        expect(mine.securities[0].vested.exerciseCost).toBe("1600");
        expect(mine.ownership).toBeNull();
        expect(JSON.stringify(mine)).not.toMatch(/Ada|Ben|Seed Fund|SAFE-1|CS-1/);
        // Every staff route is closed to holders, through the API and the pages.
        for (const path of [
            "/api/captable",
            `/api/holders/${ada}`,
            "/api/holders",
            "/api/transactions",
            "/api/securities/CS-1",
            "/api/export/captable",
            "/api/model/round?preMoney=1&newMoney=1",
            "/api/audit",
            "/api/company",
        ]) {
            const r = await b.request(path);
            expect(r.status, path).toBe(403);
        }
        expect((await b.get("/admin")).headers.get("location")).toBe("/me");
        expect((await b.get("/admin/holders/1")).headers.get("location")).toBe("/me");
        const denied = await w.ok("listAudit", { action: "denied." });
        expect(denied.entries.length).toBeGreaterThanOrEqual(9);
    });

    it("shows a holder the total and their percentage only when the company allows it", async () => {
        const w = world();
        const { cy } = await seed(w);
        await w.ok("updateCompany", { holdersSeeTotals: true });
        const { b } = await holderBrowser(w, cy, "cy@example.com");
        const mine: Answer = await (await b.request("/api/me/holdings?asOf=2025-06-01")).json();
        expect(mine.ownership).toEqual({
            fullyDiluted: 10_000_000,
            yours: 48_000,
            percent: "0.4800%",
        });
        expect(JSON.stringify(mine)).not.toMatch(/Ada|Ben|Seed Fund/);
    });

    it("lets viewers read everything and change nothing", async () => {
        const w = world();
        await seed(w);
        const { b } = await staffBrowser(w, "viewer");
        expect((await b.get("/admin")).status).toBe(200);
        expect(b.lastHtml).toContain("Ada Founder");
        expect(b.lastHtml).not.toContain('href="/admin/record"');
        expect((await b.api("POST", "/api/holders", { name: "X" })).status).toBe(403);
        await b.get("/admin/record/issueShares");
        const r = await b.post("/admin/record/issueShares", {
            _csrf: b.csrf(),
            date: "2024-01-01",
        });
        expect(r.status).toBe(403);
        expect((await b.request("/api/users")).status).toBe(403);
        expect((await b.request("/api/audit")).status).toBe(403);
    });

    it("refuses anonymous callers", async () => {
        const w = world();
        await seed(w);
        expect((await w.call(ANON, "getCapTable")).status).toBe(401);
        expect((await w.call(ANON, "myHoldings")).status).toBe(401);
        expect((await w.call(ANON, "health")).status).toBe(200);
        const res = await w.app.web.handle(new Request(`${BASE}/admin`), "192.0.2.1");
        expect(res.status).toBe(303);
        expect(
            (await w.app.web.handle(new Request(`${BASE}/api/captable`), "192.0.2.1")).status,
        ).toBe(401);
    });
});

describe("documents", () => {
    it("are uploaded on a transaction and opened by members only", async () => {
        const w = world();
        const { cy, ada } = await seed(w);
        const { b } = await staffBrowser(w);
        await b.get("/admin/ledger/5");
        const form = new FormData();
        form.set("_csrf", b.csrf());
        form.set("file", new File(["%PDF-1.4 grant agreement"], "grant.pdf"));
        form.set("holderVisible", "true");
        const up = await b.request("/admin/ledger/5/documents", { method: "POST", body: form });
        expect(up.status).toBe(303);
        const board = await w.ok("uploadDocument", {
            transaction: 2,
            name: "board-consent.pdf",
            content: Buffer.from("board consent naming everyone").toString("base64"),
        });
        expect(board.document).toMatchObject({
            name: "board-consent.pdf",
            holderVisible: false,
            storage: "disk",
        });
        const download = await b.request("/documents/1/download");
        expect(download.status).toBe(200);
        expect(download.headers.get("content-type")).toBe("application/octet-stream");
        expect(download.headers.get("content-disposition")).toContain(
            'attachment; filename="grant.pdf"',
        );
        expect(await download.text()).toBe("%PDF-1.4 grant agreement");
        // Cy may open the grant agreement on their own grant, not Ada's board consent.
        const { b: holder } = await holderBrowser(w, cy, "cy@example.com");
        expect(holder.lastHtml).toContain("grant.pdf");
        expect((await holder.request("/documents/1/download")).status).toBe(200);
        expect((await holder.request(`/documents/${board.document.id}/download`)).status).toBe(404);
        expect((await w.ok("listAudit", { action: "denied.document" })).entries).toHaveLength(1);
        // A document on Cy's own grant that isn't marked for holders stays hidden from Cy.
        const internal = await w.ok("uploadDocument", {
            transaction: 5,
            name: "board-notes.pdf",
            content: Buffer.from("notes").toString("base64"),
        });
        expect((await holder.request(`/documents/${internal.document.id}/download`)).status).toBe(
            404,
        );
        const own: Answer = await (await holder.request("/api/transactions/5/documents")).json();
        expect(own.documents.map((d: { name: string }) => d.name)).toEqual(["grant.pdf"]);
        const mine: Answer = await (await holder.request("/api/me/holdings")).json();
        expect(mine.documents).toEqual([
            { id: 1, transaction: 5, name: "grant.pdf", size: 24, createdAt: expect.any(String) },
        ]);
        expect((await holder.request("/api/transactions/2/documents")).status).toBe(200);
        const docs: Answer = await (await holder.request("/api/transactions/2/documents")).json();
        expect(docs.documents).toEqual([]);
        // Ada, a holder too, can't open Cy's grant agreement.
        const { b: other } = await holderBrowser(w, ada, "ada@example.com");
        expect((await other.request("/documents/1/download")).status).toBe(404);
        // Nobody signed in: sent to sign in.
        const anon = await w.app.web.handle(
            new Request(`${BASE}/documents/1/download`),
            "192.0.2.1",
        );
        expect(anon.status).toBe(303);
        const downloads = await w.ok("listAudit", { action: "document.download" });
        expect(downloads.entries.length).toBe(2);
    });

    it("refuses bad uploads", async () => {
        const w = world();
        await seed(w);
        const bad = async (params: Record<string, unknown>, message: RegExp) => {
            const r = await w.call(OPERATOR, "uploadDocument", {
                transaction: 1,
                name: "a.pdf",
                content: "aGVsbG8=",
                ...params,
            });
            expect(r.status).toBeGreaterThanOrEqual(400);
            expect(r.data.error).toMatch(message);
        };
        await bad({ content: "not base64!" }, /base64/);
        await bad({ content: "" }, /required|empty/);
        await bad({ transaction: 99 }, /no transaction 99/);
        const traversal = await w.ok("uploadDocument", {
            transaction: 1,
            name: "../../etc/passwd",
            content: "aGVsbG8=",
        });
        expect(traversal.document.name).toBe(".._.._etc_passwd");
    });

    it("go to S3 through presigned requests and come back through short-lived links", async () => {
        const requests: { method: string; url: string; body: string }[] = [];
        const w = world({
            settings: {
                s3: {
                    endpoint: "https://s3.example.com",
                    region: "us-east-1",
                    bucket: "cap-docs",
                    accessKeyId: "AKIDEXAMPLE",
                    secretAccessKey: "secret-for-tests",
                    pathStyle: true,
                },
            },
            fetch: async (url, init) => {
                requests.push({
                    method: init.method ?? "GET",
                    url,
                    body: init.body ? Buffer.from(init.body as Uint8Array).toString() : "",
                });
                return new Response(null, { status: 200 });
            },
        });
        await seed(w);
        const doc = (
            await w.ok("uploadDocument", {
                transaction: 2,
                name: "safe.pdf",
                content: Buffer.from("SAFE").toString("base64"),
            })
        ).document;
        expect(doc.storage).toBe("s3");
        expect(requests[0]?.method).toBe("PUT");
        expect(requests[0]?.url).toMatch(
            /^https:\/\/s3\.example\.com\/cap-docs\/documents\/[0-9a-f]{64}\?X-Amz-Algorithm=AWS4-HMAC-SHA256/,
        );
        expect(requests[0]?.body).toBe("SAFE");
        const { b } = await staffBrowser(w);
        const res = await b.request(`/documents/${doc.id}/download`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toMatch(/X-Amz-Expires=300/);
        await w.ok("deleteDocument", { document: doc.id });
        expect(requests.at(-1)?.method).toBe("DELETE");
    });
});

describe("the audit log", () => {
    it("records every change and every view of equity data", async () => {
        const w = world();
        await seed(w);
        const { b } = await staffBrowser(w, "viewer", "auditor@example.com");
        await b.get("/admin");
        await b.get("/admin/securities/OPT-1");
        await b.request("/api/export/captable");
        const log = (await w.ok("listAudit", { limit: 200 })).entries as {
            actor: string;
            action: string;
            subject: string;
        }[];
        const byViewer = log
            .filter((e) => e.actor === "viewer:auditor@example.com")
            .map((e) => e.action);
        expect(byViewer).toEqual(
            expect.arrayContaining([
                "view.getCapTable",
                "view.getSecurity",
                "view.exportCapTable",
                "signin",
            ]),
        );
        const changes = log.filter((e) => e.actor === "operator").map((e) => e.action);
        expect(changes).toEqual(
            expect.arrayContaining([
                "createClass",
                "issueShares",
                "createPool",
                "grantAward",
                "issueConvertible",
                "createHolder",
            ]),
        );
        expect(log.find((e) => e.action === "grantAward")?.subject).toBe("transaction:5");
    });
});

describe("record forms", () => {
    it("preview a transaction against the whole ledger, then record it", async () => {
        const w = world();
        const { ada } = await seed(w);
        const { b } = await staffBrowser(w);
        await b.get("/admin/record/transferShares?security=CS-1");
        expect(b.lastHtml).toContain('value="CS-1"');
        const fields = { security: "CS-1", date: "2025-02-01", quantity: "100", to: String(ada) };
        const preview = await b.post("/admin/record/transferShares", {
            _csrf: b.csrf(),
            _action: "preview",
            ...fields,
        });
        expect(preview.status).toBe(200);
        const html = await preview.text();
        expect(html).toContain("Preview.");
        expect(html).toContain("Record it");
        expect((await w.ok("listTransactions")).total).toBe(6);
        const tooMany = await b.post("/admin/record/transferShares", {
            _csrf: b.csrf(),
            _action: "preview",
            ...fields,
            quantity: "4500001",
        });
        expect(tooMany.status).toBe(409);
        expect(await tooMany.text()).toContain("holds 4,500,000 shares");
        const done = await b.post("/admin/record/transferShares", {
            _csrf: b.csrf(),
            _action: "record",
            ...fields,
        });
        expect(done.status).toBe(303);
        expect(done.headers.get("location")).toBe("/admin/ledger/7");
    });

    it("models a round in the browser and marks it as an estimate", async () => {
        const w = world();
        await seed(w);
        const { b } = await staffBrowser(w);
        const res = await b.get(
            "/admin/model?preMoney=8000000&newMoney=2000000&poolTarget=10&asOf=2025-06-01",
        );
        expect(res.status).toBe(200);
        expect(b.lastHtml).toContain("Estimate only");
        expect(b.lastHtml).toContain("The calculation, step by step");
        const conv = await b.get(
            "/admin/securities/SAFE-1/conversion?date=2025-06-01&roundPrice=1.25",
        );
        expect(conv.status).toBe(200);
        expect(b.lastHtml).toContain("Review and record this conversion");
    });
});

describe("sign-in guards", () => {
    it("lets one TOTP step sign in only once, even if two requests read it at the same time", async () => {
        const w = world();
        const { user, credentials } = await w.ok("createUser", {
            email: "admin@example.com",
            role: "admin",
        });
        const code = totpNow(credentials.totpSecret, w.now.ms);
        expect(
            signIn(w.app.ctx, "192.0.2.1", "admin@example.com", credentials.password, code),
        ).toBe(user.id);
        // A second request that read the user before the first one saved the step.
        const stale = w.app.db.get<Record<string, unknown>>("SELECT * FROM users WHERE id = $id", {
            id: user.id,
        });
        const get = w.app.db.get.bind(w.app.db);
        w.app.db.get = ((sql: string, params?: never) =>
            sql.startsWith("SELECT * FROM users WHERE email")
                ? { ...stale, totp_last_step: 0 }
                : get(sql, params)) as never;
        expect(() =>
            signIn(w.app.ctx, "192.0.2.2", "admin@example.com", credentials.password, code),
        ).toThrow(/wrong email, password or code/);
    });

    it("refuses a one-time link for a user disabled after it was made", async () => {
        const w = world();
        const { cy } = await seed(w);
        const user = (
            await w.ok("createUser", { email: "cy@example.com", role: "holder", holder: cy })
        ).user;
        const link = await w.ok("createSignInLink", { user: user.id });
        w.app.db.run("UPDATE users SET disabled = 1 WHERE id = $id", { id: user.id });
        expect(() =>
            signInWithLink(w.app.ctx, "192.0.2.3", new URL(link.url).pathname.slice(6)),
        ).toThrow(/expired or was already used/);
    });
});
