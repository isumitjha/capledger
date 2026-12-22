import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { backup, restore } from "../src/backup.ts";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { McpServer, serveStdio, TOOLS } from "../src/mcp.ts";
import { toRequest } from "../src/node.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";
import { type Answer, BASE, seed, staffBrowser, world } from "./helpers.ts";

const VERSION = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function cli(env: Record<string, string>) {
    const io = { out: "", err: "" };
    const run = (...argv: string[]) =>
        main(argv, { env, out: (t) => (io.out += t), err: (t) => (io.err += t) });
    return { io, run };
}

describe("CLI", () => {
    it("prints the version from package.json and the help", async () => {
        const { io, run } = cli({});
        expect(await run("--version")).toBe(0);
        expect(io.out).toBe(`${VERSION}\n`);
        expect(await run("help")).toBe(0);
        expect(io.out).toContain("Not legal or tax advice");
        expect(await run("nonsense")).toBe(2);
    });

    it("makes changes only with --yes, and the first admin's credentials once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "capledger-cli-"));
        const { io, run } = cli({ CAPLEDGER_DATA_DIR: dir });
        expect(
            await run(
                "create-class",
                "--date",
                "2024-01-01",
                "--name",
                "Common Stock",
                "--kind",
                "common",
                "--authorized",
                "1000",
            ),
        ).toBe(0);
        expect(io.err).toContain("Dry run");
        io.out = "";
        await run("list-transactions");
        expect(JSON.parse(io.out).total).toBe(0);
        await run(
            "create-class",
            "--date",
            "2024-01-01",
            "--name",
            "Common Stock",
            "--kind",
            "common",
            "--authorized",
            "1000",
            "--yes",
        );
        io.out = "";
        await run("create-user", "--email", "me@example.com", "--role", "admin", "--yes");
        const created = JSON.parse(io.out);
        expect(created.credentials.password.length).toBeGreaterThanOrEqual(24);
        expect(created.credentials.totpSecret).toMatch(/^[A-Z2-7]{32}$/);
        expect(io.err).toContain("not shown again");
        expect(statSync(join(dir, "capledger.db")).mode & 0o077).toBe(0);
        expect(await run("create-holder", "--name", "A", "--yes")).toBe(0);
        expect(
            await run(
                "issue-shares",
                "--date",
                "2024-01-01",
                "--holder",
                "1",
                "--class",
                "common-stock",
                "--quantity",
                "abc",
                "--price-per-share",
                "0",
                "--yes",
            ),
        ).toBe(1);
        expect(io.err).toContain("quantity must be a whole number");
        expect(
            await run(
                "issue-shares",
                "--date",
                "2024-01-01",
                "--holder",
                "1",
                "--class",
                "common-stock",
                "--quantity",
                "2000",
                "--price-per-share",
                "0",
                "--yes",
            ),
        ).toBe(1);
        expect(io.err).toContain("error 409");
    });

    it("attaches documents, backs up and restores", async () => {
        const dir = mkdtempSync(join(tmpdir(), "capledger-cli-"));
        const { io, run } = cli({ CAPLEDGER_DATA_DIR: dir });
        await run(
            "create-class",
            "--date",
            "2024-01-01",
            "--name",
            "Common",
            "--kind",
            "common",
            "--authorized",
            "1000",
            "--yes",
        );
        const file = join(dir, "consent.pdf");
        writeFileSync(file, "%PDF board consent");
        expect(await run("attach", "--transaction", "1", file)).toBe(0);
        expect(io.err).toContain("Dry run");
        expect(await run("attach", "--transaction", "1", file, "--yes")).toBe(0);
        expect(io.out).toContain('"sha256"');
        const backupFile = join(dir, "backup.db");
        expect(await run("backup", backupFile)).toBe(0);
        expect(io.out).toMatch(/1 transactions, newest hash [0-9a-f]{64}/);
        expect(statSync(backupFile).mode & 0o077).toBe(0);
        expect(await run("backup", backupFile)).toBe(1);
        expect(io.err).toContain("already exists");
        await run("create-holder", "--name", "After backup", "--yes");
        expect(await run("restore", backupFile)).toBe(0);
        expect(io.out).toContain('"transactions":1');
        expect(io.out).toMatch(/"head":"[0-9a-f]{64}"/);
        expect(await run("restore", backupFile, "--yes")).toBe(0);
        io.out = "";
        await run("list-holders");
        expect(JSON.parse(io.out).holders).toEqual([]);
        io.out = "";
        await run("list-audit");
        const actions = JSON.parse(io.out).entries.map((e: { action: string }) => e.action);
        expect(actions).toEqual(
            expect.arrayContaining(["restore", "backup", "uploadDocument", "createClass"]),
        );
    });
});

describe("MCP server", () => {
    it("offers read-only tools only", () => {
        const names = TOOLS.map((op) => op.name);
        expect(names).toEqual(
            expect.arrayContaining([
                "getCapTable",
                "modelRound",
                "proposeConversion",
                "getSecurity",
                "listTransactions",
            ]),
        );
        for (const op of TOOLS) expect(op.method).toBe("GET");
        for (const hidden of [
            "createUser",
            "listUsers",
            "createApiToken",
            "issueShares",
            "reverseTransaction",
            "myHoldings",
            "uploadDocument",
        ])
            expect(names).not.toContain(hidden);
    });

    it("answers over stdio", async () => {
        const w = world();
        await seed(w);
        const server = new McpServer(new LocalClient(w.app.api));
        const input = new PassThrough();
        const output = new PassThrough();
        let text = "";
        output.on("data", (c) => {
            text += String(c);
        });
        const done = serveStdio(server, input, output);
        const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`);
        send({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
        });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        send({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
                name: "model_round",
                arguments: { preMoney: "8000000", newMoney: "2000000", asOf: "2025-06-01" },
            },
        });
        send({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "issue_shares", arguments: {} },
        });
        input.write("not json\n");
        input.end();
        await done;
        const answers = text
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
        expect(answers[0].result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "capledger", version: VERSION },
        });
        expect(
            answers[1].result.tools.every(
                (t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint,
            ),
        ).toBe(true);
        const model = JSON.parse(answers[2].result.content[0].text);
        expect(model.estimate).toBe(true);
        expect(answers[3].error.message).toContain("unknown tool issue_shares");
        expect(answers[4].error.code).toBe(-32700);
    });
});

describe("HTTP client", () => {
    it("acts with the token's role, against the same API", async () => {
        const w = world();
        await seed(w);
        const { user } = await staffBrowser(w, "viewer");
        const { token } = await w.ok("createApiToken", { label: "agent", email: user.email });
        const viaWeb = (url: string | URL, init: RequestInit) =>
            w.app.web.handle(new Request(url, init), "192.0.2.5");
        const c = new HttpClient(BASE, token, viaWeb as never);
        const table = await c.call("getCapTable", { asOf: "2025-06-01" }, true);
        expect(table.status).toBe(200);
        expect(
            (table.data as { capTable: { totals: { fullyDiluted: number } } }).capTable.totals
                .fullyDiluted,
        ).toBe(10_000_000);
        const change = await c.call("createHolder", { name: "X" });
        expect(change.status).toBe(403);
        const bad = new HttpClient(BASE, "cl_wrong", viaWeb as never);
        expect((await bad.call("getCapTable", {})).status).toBe(401);
    });
});

describe("arguments that would change the URL", () => {
    // Each would make a call resolve, or decode, to another endpoint than its operation's.
    const PATHS = ["..", ".", "../users", "..%2fusers", "CS-1%2F..%2Fusers", "..\\users", "%2e%2e"];

    it("are refused by the MCP server, as are unknown arguments", async () => {
        const w = world();
        await seed(w);
        const server = new McpServer(new LocalClient(w.app.api));
        const call = async (args: Record<string, unknown>) =>
            (await server.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "get_security", arguments: args },
            })) as Answer;
        for (const security of PATHS)
            expect((await call({ security })).error, security).toMatchObject({
                code: -32602,
                message: "security must be one ID, not a path",
            });
        expect((await call({ security: "CS-1", user: 1 })).error.message).toBe(
            "get_security has no argument user",
        );
        expect((await call({ security: "CS-1" })).result.isError).toBe(false);
    });

    it("are refused by the HTTP client before anything is sent", async () => {
        const w = world();
        await seed(w);
        const { user } = await staffBrowser(w, "viewer");
        const { token } = await w.ok("createApiToken", { label: "agent", email: user.email });
        const sent: string[] = [];
        const viaWeb = (url: URL, init: RequestInit) => {
            sent.push(url.pathname);
            return w.app.web.handle(new Request(url, init), "192.0.2.5");
        };
        const c = new HttpClient(`${BASE}/`, token, viaWeb as never);
        for (const security of PATHS) {
            const r = await c.call("getSecurity", { security });
            expect(r.status, security).toBe(400);
            expect((r.data as { error: string }).error).toBe(
                "security can't be part of a URL path",
            );
        }
        expect((await c.call("getSecurity", { security: "CS-1", user: "1" })).status).toBe(400);
        expect(sent).toEqual([]);
        expect((await c.call("getSecurity", { security: "CS-1" })).status).toBe(200);
        const under = new HttpClient(`${BASE}/equity`, token, async (url: URL) => {
            sent.push(url.pathname);
            return new Response("{}");
        });
        expect((await under.call("getSecurity", { security: "CS-1" })).status).toBe(200);
        expect(sent).toEqual(["/api/securities/CS-1", "/equity/api/securities/CS-1"]);
    });
});

describe("OpenAPI", () => {
    it("matches the committed openapi.json", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(JSON.parse(JSON.stringify(buildOpenApi())));
    });

    it("describes every operation once", () => {
        const doc = buildOpenApi() as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const ids = Object.values(doc.paths).flatMap((p) =>
            Object.values(p).map((o) => o.operationId),
        );
        expect(ids.sort()).toEqual(OPERATIONS.map((o) => o.name).sort());
    });
});

describe("configuration and requests", () => {
    it("refuses bad settings", () => {
        expect(() => loadConfig({ CAPLEDGER_BASE_URL: "https://x.example/sub" })).toThrow(
            ConfigError,
        );
        expect(() => loadConfig({ CAPLEDGER_PORT: "99999" })).toThrow(ConfigError);
        expect(() => loadConfig({ CAPLEDGER_TIME_ZONE: "Mars/Olympus" })).toThrow(ConfigError);
        expect(() => loadConfig({ CAPLEDGER_S3_BUCKET: "b" })).toThrow(/ACCESS_KEY_ID/);
        const c = loadConfig({
            CAPLEDGER_BASE_URL: "https://equity.example.com/",
            CAPLEDGER_TIME_ZONE: "America/New_York",
        });
        expect(c).toMatchObject({
            baseUrl: "https://equity.example.com",
            host: "127.0.0.1",
            port: 8080,
            timeZone: "America/New_York",
            s3: null,
        });
    });

    it("builds URLs on the configured address, never the Host header", async () => {
        const req = await toRequest(
            {
                method: "GET",
                url: "//evil.example/admin",
                headers: { host: "evil.example" },
                async *[Symbol.asyncIterator]() {},
            },
            BASE,
        );
        expect(new URL(req.url).origin).toBe(BASE);
        expect(new URL(req.url).pathname).toBe("//evil.example/admin");
    });

    it("decides today in the company's time zone", async () => {
        const w = world({ settings: { timeZone: "Pacific/Auckland" } });
        w.now.ms = Date.parse("2025-06-30T13:00:00Z"); // already 1 July in Auckland
        const t = await w.ok("getCapTable");
        expect(t.capTable.asOf).toBe("2025-07-01");
    });
});

describe("request bodies", () => {
    const body = (size: number) => ({
        method: "POST",
        headers: {},
        async *[Symbol.asyncIterator]() {
            yield Buffer.alloc(size);
        },
    });

    it("refuses large bodies except on the two upload routes", async () => {
        await expect(
            toRequest({ ...body(2 * 1024 * 1024), url: "/api/holders" }, BASE),
        ).rejects.toThrow(/larger than/);
        await expect(
            toRequest({ ...body(2 * 1024 * 1024), url: "/healthz" }, BASE),
        ).rejects.toThrow(/larger than/);
        const upload = await toRequest(
            { ...body(2 * 1024 * 1024), url: "/api/transactions/3/documents?dryRun=true" },
            BASE,
        );
        expect((await upload.arrayBuffer()).byteLength).toBe(2 * 1024 * 1024);
        await expect(
            toRequest({ ...body(31 * 1024 * 1024), url: "/admin/ledger/3/documents" }, BASE),
        ).rejects.toThrow(/larger than/);
    });
});

describe("restore", () => {
    it("ends every session and sign-in link from the backup", async () => {
        const w = world();
        const { cy } = await seed(w);
        const admin = (await w.ok("createUser", { email: "a@example.com", role: "admin" })).user;
        const holder = (
            await w.ok("createUser", { email: "cy@example.com", role: "holder", holder: cy })
        ).user;
        w.app.ctx.auth.createSession(admin.id);
        w.app.ctx.auth.createLink(holder.id);
        w.app.ctx.auth.createApiToken(admin.id, "ci");
        const file = join(w.dir, "b.db");
        backup(w.app.db, file);
        const target = join(w.dir, "restored.db");
        const r = restore(target, file, Date.now(), (path) => new Db(path));
        expect(r.apiTokens).toBe(1);
        const db = new Db(target);
        expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n).toBe(0);
        expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sign_in_links")?.n).toBe(0);
        expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")?.n).toBe(6);
        db.close();
    });
});
