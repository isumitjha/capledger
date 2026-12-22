import { copyFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { APP_ID, type Db } from "./db.ts";

const LEASE_MS = 90_000;

export class BackupError extends Error {}

/** One server per database: a lease renewed while it runs, which restore also respects. */
export function takeLease(db: Db, owner: string, now: number): boolean {
    return db.tx(() => {
        const held = db.get<{ owner: string; expires_at: number }>(
            "SELECT owner, expires_at FROM lease WHERE id = 1",
        );
        if (held && held.owner !== owner && held.expires_at > now) return false;
        db.run(
            "INSERT INTO lease (id, owner, expires_at) VALUES (1, $o, $e) ON CONFLICT (id) DO UPDATE SET owner = $o, expires_at = $e",
            { o: owner, e: now + LEASE_MS },
        );
        return true;
    });
}

export function releaseLease(db: Db, owner: string): void {
    db.run("DELETE FROM lease WHERE id = 1 AND owner = $o", { o: owner });
}

export function leaseHeld(db: Db, now: number): boolean {
    return db.get("SELECT 1 FROM lease WHERE id = 1 AND expires_at > $now", { now }) !== undefined;
}

/**
 * A consistent copy of the database, safe to take while the server runs, never overwriting:
 * VACUUM INTO a new file that only its owner can read, since a copy holds every holder's equity
 * and the signing key. The empty file is created first (0600, never overwriting), and SQLite
 * fills it in place.
 */
function copyInto(db: Db, file: string): void {
    try {
        writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            throw new BackupError(`${file} already exists; choose a new file name`);
        }
        throw err;
    }
    db.sql.prepare("VACUUM INTO ?").run(file);
}

export function backup(
    db: Db,
    file: string,
): { file: string; bytes: number; summary: BackupSummary } {
    copyInto(db, file);
    const summary = inspect(file);
    return { file, bytes: statSync(file).size, summary };
}

export interface BackupSummary {
    transactions: number;
    holders: number;
    documents: number;
    users: number;
    /** The newest ledger row's hash: compare it with the live ledger's to spot lost rows. */
    head: string | null;
}

/** Checks that a file is an intact capledger database and counts what is in it. */
export function inspect(file: string): BackupSummary {
    if (!existsSync(file)) throw new BackupError(`${file} does not exist`);
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(file, { readOnly: true });
    } catch {
        throw new BackupError(`${file} is not a SQLite database`);
    }
    try {
        const integrity = db.prepare("PRAGMA integrity_check").get() as
            | { integrity_check: string }
            | undefined;
        if (integrity?.integrity_check !== "ok") throw new BackupError(`${file} is damaged`);
        let app: { value: string } | undefined;
        try {
            app = db.prepare("SELECT value FROM meta WHERE key = 'app'").get() as
                | { value: string }
                | undefined;
        } catch {
            app = undefined;
        }
        if (app?.value !== APP_ID) throw new BackupError(`${file} is not a capledger database`);
        const count = (table: string) =>
            (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        return {
            transactions: count("transactions"),
            holders: count("holders"),
            documents: count("documents"),
            users: count("users"),
            head:
                (
                    db.prepare("SELECT hash FROM transactions ORDER BY id DESC LIMIT 1").get() as
                        | { hash: string }
                        | undefined
                )?.hash ?? null,
        };
    } catch (err) {
        if (err instanceof BackupError) throw err;
        throw new BackupError(`${file} could not be read: ${(err as Error).message}`);
    } finally {
        db.close();
    }
}

/**
 * Replaces the database with a backup. Refuses while a server holds the lease. The current
 * database is first saved next to it as capledger.db.before-restore-<time>.
 */
export function restore(
    dbPath: string,
    file: string,
    now: number,
    open: (path: string) => Db,
): { saved: string | null; summary: BackupSummary; apiTokens: number } {
    const summary = inspect(file);
    let saved: string | null = null;
    if (existsSync(dbPath)) {
        const db = open(dbPath);
        try {
            if (leaseHeld(db, now))
                throw new BackupError("a capledger server is using this database; stop it first");
            saved = `${dbPath}.before-restore-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
            copyInto(db, saved);
        } finally {
            db.close();
        }
    }
    const temp = `${dbPath}.restoring`;
    copyFileSync(file, temp);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    renameSync(temp, dbPath);
    // A backup taken while the server ran carries its lease; the restored copy has no server yet.
    // Sessions and sign-in links from the backup could have been ended since, so none survive;
    // API tokens do, and the caller is told how many.
    const restored = open(dbPath);
    let apiTokens: number;
    try {
        restored.run("DELETE FROM lease");
        restored.run("DELETE FROM sessions");
        restored.run("DELETE FROM sign_in_links");
        apiTokens = restored.get<{ n: number }>("SELECT COUNT(*) AS n FROM api_tokens")?.n ?? 0;
    } finally {
        restored.close();
    }
    return { saved, summary, apiTokens };
}
