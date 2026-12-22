import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { type Config, ConfigError, dbPath, loadConfig } from "./config.ts";
import { audit, todayFor } from "./core/context.ts";
import { parseDate } from "./core/dates.ts";
import { MAX_DOCUMENT_BYTES } from "./core/documents.ts";
import { ledgerHead } from "./core/records.ts";
import { Db } from "./db.ts";
import { ApiError } from "./errors.ts";
import { exportFiles } from "./importer/export.ts";
import {
    applyPlan,
    ImportError,
    type ImportReport,
    readFolder,
    type Source,
} from "./importer/index.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `capledger ${VERSION}: your cap table, grants and vesting on your own server,
every number traceable to the transaction that produced it. Not legal or tax advice.

Server:
  capledger serve                    run the web server (settings come from the environment)
  capledger create-user --email you@example.com --role admin --yes
                                     make an admin; prints a password and a TOTP secret once
  capledger import DIR --from carta|pulley|csv --as-of DATE [--yes]
                                     import CSV exports; refused unless the totals match
  capledger export DIR [--as-of DATE]
                                     write the cap table as CSV files the import reads back
  capledger attach --transaction N FILE [--holder-visible] [--yes]
                                     attach a document to a transaction
  capledger backup FILE              copy the database to FILE (safe while the server runs)
  capledger restore FILE [--yes]     replace the database with a backup (server stopped)
  capledger mcp                      a read-only MCP server on stdin and stdout
  capledger openapi                  print the OpenAPI document

API (every operation of the JSON API; run "capledger ops" for the list):
  capledger create-class --date 2024-01-15 --name "Common Stock" --kind common --authorized 10000000 --yes
  capledger issue-shares --date 2024-01-15 --holder 1 --class common-stock --quantity 8000000 --price-per-share 0.0001 --yes
  capledger get-cap-table --as-of 2025-01-31
  capledger model-round --pre-money 8000000 --new-money 2000000 --pool-target 10

Changes are dry runs unless --yes is given. Commands work on the local database
(CAPLEDGER_DATA_DIR) as the operator, or on a server when CAPLEDGER_URL and CAPLEDGER_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). Flags are kebab-case; params camelCase. */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(camel(a.slice(2, eq)), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(camel(a.slice(2)), args[++i] as string);
        else flags.set(camel(a.slice(2)), "true");
    }
    return { positional, flags };
}

function appFor(config: Config, log?: (m: string) => void): App {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        settings: { documentsDir: config.documentsDir, s3: config.s3, timeZone: config.timeZone },
        ...(log ? { log } : {}),
    });
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.CAPLEDGER_URL;
    if (url) {
        const file = io.env.CAPLEDGER_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.CAPLEDGER_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "CAPLEDGER_URL is set, so CAPLEDGER_TOKEN (or CAPLEDGER_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token), close: () => {} };
    }
    const app = appFor(loadConfig(io.env));
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

async function call(
    io: Io,
    op: Operation,
    params: Record<string, unknown>,
    yes: boolean,
): Promise<number> {
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (r.status >= 400) {
            io.err(
                `error ${r.status}: ${(r.data as { error?: string }).error ?? JSON.stringify(r.data)}\n`,
            );
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        if ((op.name === "createUser" || op.name === "resetUser") && yes)
            io.err(
                "Save the password and add the TOTP secret (or the otpauth link) to an authenticator app now: they are not shown again.\n",
            );
        return 0;
    } finally {
        close();
    }
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    return call(io, op, Object.fromEntries(flags), yes);
}

async function serve(io: Io): Promise<number> {
    const config = loadConfig(io.env);
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    const app = appFor(config, log);
    const owner = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another capledger server is using this database\n");
        return 1;
    }
    log(
        config.s3
            ? `documents go to the S3 bucket ${config.s3.bucket}`
            : `documents go to ${config.documentsDir}`,
    );
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            trustProxy: config.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    const lease = setInterval(() => {
        if (!takeLease(app.db, owner, Date.now())) log("lost the database lease to another server");
    }, 30_000);
    log(
        `capledger ${VERSION} listening on ${config.host}:${config.port}, served as ${config.baseUrl}`,
    );
    await new Promise<void>((resolve) => {
        const stop = () => {
            clearInterval(lease);
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

const SOURCES: Source[] = ["carta", "pulley", "csv"];

class Refused extends Error {
    readonly report: ImportReport;

    constructor(report: ImportReport) {
        super("the imported totals don't match the source");
        this.report = report;
    }
}

async function importer(
    dir: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    const source = flags.get("from") as Source | undefined;
    const asOf = parseDate(flags.get("asOf") ?? "");
    if (!dir || !source || !SOURCES.includes(source) || asOf === null)
        throw new ConfigError(
            "usage: capledger import DIR --from carta|pulley|csv --as-of YYYY-MM-DD [--yes]\n(--as-of is the date the source files were exported)",
        );
    const yes = flags.get("yes") === "true";
    const plan = readFolder(dir, asOf);
    const app = appFor(loadConfig(io.env));
    try {
        const run = () => applyPlan(app.ctx, plan, source, asOf);
        let r: ImportReport;
        try {
            // A dry run always rolls back; a real import commits only if every total matches.
            r = yes
                ? app.db.tx(() => {
                      const report = run();
                      if (!report.ok) throw new Refused(report);
                      return report;
                  })
                : app.db.rollback(run);
        } catch (err) {
            if (err instanceof Refused) r = err.report;
            else if (err instanceof ApiError)
                throw new ImportError(`refused, nothing was imported: ${err.message}`);
            else throw err;
        }
        io.out(`${JSON.stringify(r, null, 2)}\n`);
        for (const c of r.checks.filter((x) => !x.matches))
            io.err(
                `MISMATCH ${c.what}: the source says ${c.source}, the imported ledger has ${c.computed}\n`,
            );
        for (const d of r.vestingDifferences) io.err(`vesting differs: ${d}\n`);
        if (!r.ok) {
            io.err(
                "Refused: the imported totals don't match the source, so nothing was imported.\n",
            );
            return 1;
        }
        io.err(
            yes
                ? `Imported ${r.transactions} transactions for ${r.holders} holders; every total matches the source.\n`
                : "Dry run: every total matches the source. Nothing was changed; rerun with --yes to import.\n",
        );
        return 0;
    } finally {
        app.db.close();
    }
}

async function attach(
    file: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    const transaction = flags.get("transaction");
    if (!file || !transaction)
        throw new ConfigError(
            "usage: capledger attach --transaction N FILE [--holder-visible] [--yes]",
        );
    const st = lstatSync(file);
    if (!st.isFile()) throw new ConfigError(`${file} is not a regular file`);
    if (st.size > MAX_DOCUMENT_BYTES)
        throw new ConfigError(`${file} is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB`);
    const op = COMMANDS.get("upload-document") as Operation;
    return call(
        io,
        op,
        {
            transaction,
            name: flags.get("name") ?? basename(file),
            content: readFileSync(file).toString("base64"),
            holderVisible: flags.get("holderVisible") ?? "false",
        },
        flags.get("yes") === "true",
    );
}

function exporter(dir: string | undefined, flags: Map<string, string>, io: Io): number {
    if (!dir) throw new ConfigError("usage: capledger export DIR [--as-of YYYY-MM-DD]");
    const app = appFor(loadConfig(io.env));
    try {
        const asOf = flags.has("asOf") ? parseDate(flags.get("asOf") as string) : todayFor(app.ctx);
        if (asOf === null) throw new ConfigError("--as-of must be a date (YYYY-MM-DD)");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        audit(app.ctx, "operator", "export", "", { asOf });
        for (const [name, text] of Object.entries(exportFiles(app.ctx, asOf))) {
            // Never overwrite: an earlier export may be the only copy of something.
            writeFileSync(join(dir, name), text, { flag: "wx", mode: 0o600 });
            io.out(`${join(dir, name)}\n`);
        }
        const head = ledgerHead(app.ctx);
        io.out(`ledger: ${head.transactions} transactions, newest hash ${head.head ?? "none"}\n`);
        return 0;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST")
            throw new ConfigError(`${dir} already has export files; choose an empty folder`);
        throw err;
    } finally {
        app.db.close();
    }
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(24)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: capledger backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    db.run(
                        "INSERT INTO audit (at, actor, action, subject) VALUES ($at, 'operator', 'backup', $f)",
                        {
                            at: Date.now(),
                            f: basename(file),
                        },
                    );
                    const r = backup(db, file);
                    io.out(
                        `Backed up to ${r.file} (${r.bytes} bytes): ${r.summary.transactions} transactions, newest hash ${r.summary.head ?? "none"}. Keep that line somewhere else: a ledger that later has fewer rows or a different newest hash lost rows. Documents on disk are not in the backup: copy the documents folder too.\n`,
                    );
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: capledger restore FILE [--yes]");
                io.out(`${file} holds ${JSON.stringify(inspect(file))}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                mkdirSync(loadConfig(io.env).dataDir, { recursive: true, mode: 0o700 });
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path));
                const restored = new Db(dbPath(io.env));
                try {
                    restored.run(
                        "INSERT INTO audit (at, actor, action, subject) VALUES ($at, 'operator', 'restore', $f)",
                        {
                            at: Date.now(),
                            f: basename(file),
                        },
                    );
                } finally {
                    restored.close();
                }
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                io.err(
                    "Everyone must sign in again: sessions and sign-in links were not restored.\n",
                );
                if (r.apiTokens > 0)
                    io.err(
                        `${r.apiTokens} API token(s) from the backup work again; revoke any revoked since it was taken (capledger list-api-tokens).\n`,
                    );
                return 0;
            }
            case "import":
                return await importer(positional[0], flags, io);
            case "export":
                return exporter(positional[0], flags, io);
            case "attach":
                return await attach(positional[0], flags, io);
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see capledger help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (
            err instanceof ConfigError ||
            err instanceof ImportError ||
            err instanceof BackupError
        ) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
