import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { presign } from "../s3.ts";
import {
    actor,
    audit,
    type Ctx,
    holderOf,
    iso,
    isStaff,
    line,
    type P,
    type Viewer,
} from "./context.ts";
import { holdersOf } from "./ledger.ts";
import { stateOf, txnById } from "./records.ts";

// Documents attached to transactions. Files are named by their SHA-256, on disk (owner-only
// permissions) or in an S3-compatible bucket. Admins and viewers may open every document; a
// holder only those marked for holders on transactions that involve them.

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const LINK_SECONDS = 300;

interface DocRow {
    id: number;
    transaction_id: number;
    name: string;
    size: number;
    sha256: string;
    storage: "disk" | "s3";
    location: string;
    holder_visible: number;
    uploaded_by: string;
    created_at: number;
}

const docJson = (d: DocRow) => ({
    id: d.id,
    transaction: d.transaction_id,
    name: d.name,
    size: d.size,
    sha256: d.sha256,
    storage: d.storage,
    holderVisible: d.holder_visible === 1,
    uploadedBy: d.uploaded_by,
    createdAt: iso(d.created_at),
});

export type DocumentJson = ReturnType<typeof docJson>;

/** What a holder sees of a document: no storage details, no staff names. */
export const holderDocJson = (d: DocumentJson) => ({
    id: d.id,
    transaction: d.transaction,
    name: d.name,
    size: d.size,
    createdAt: d.createdAt,
});

export function documentsFor(ctx: Ctx, transaction: number): DocumentJson[] {
    return ctx.db
        .all<DocRow>("SELECT * FROM documents WHERE transaction_id = $t ORDER BY id", {
            t: transaction,
        })
        .map(docJson);
}

/** Whether a holder is named in (or owns a security touched by) a transaction. */
function involves(ctx: Ctx, transaction: number, holder: number): boolean {
    const t = txnById(ctx, transaction);
    return t !== null && holdersOf(t, stateOf(ctx, null)).has(holder);
}

function mayOpen(ctx: Ctx, v: Viewer, d: DocRow): boolean {
    if (isStaff(v)) return true;
    const holder = holderOf(v);
    return holder !== null && d.holder_visible === 1 && involves(ctx, d.transaction_id, holder);
}

/** The document, if this caller may open it; otherwise 404, so IDs reveal nothing. */
export function openable(ctx: Ctx, v: Viewer, id: number): DocRow {
    const d = ctx.db.get<DocRow>("SELECT * FROM documents WHERE id = $id", { id });
    if (!d || !mayOpen(ctx, v, d)) {
        // The answer is the same either way; the attempt on a real document is recorded.
        if (d) audit(ctx, actor(v), "denied.document", `document:${id}`);
        throw notFound("there is no such document");
    }
    return d;
}

export function listDocuments(ctx: Ctx, v: Viewer, p: P) {
    const transaction = Number(p.transaction);
    const rows = ctx.db.all<DocRow>(
        "SELECT * FROM documents WHERE transaction_id = $t ORDER BY id",
        {
            t: transaction,
        },
    );
    if (!isStaff(v) && holderOf(v) === null) throw forbidden();
    return {
        documents: rows
            .filter((d) => mayOpen(ctx, v, d))
            .map((d) => (isStaff(v) ? docJson(d) : holderDocJson(docJson(d)))),
    };
}

/** A safe display name: no path, no control characters. */
function fileName(value: unknown): string {
    const name = line(value, "name", 1, 200).replace(/[/\\]/g, "_");
    if (name === "." || name === "..") throw badRequest("name is not a file name");
    return name;
}

function decode(content: unknown): Buffer {
    const text = String(content ?? "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0)
        throw badRequest("content must be base64");
    const bytes = Buffer.from(text, "base64");
    if (bytes.length === 0) throw badRequest("the file is empty");
    if (bytes.length > MAX_DOCUMENT_BYTES)
        throw badRequest(`the file is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB`);
    return bytes;
}

const objectKey = (sha: string) => `documents/${sha}`;

async function s3Request(
    ctx: Ctx,
    method: "PUT" | "DELETE",
    key: string,
    body?: Buffer,
): Promise<void> {
    const s3 = ctx.settings.s3;
    if (s3 === null) throw new Error("S3 is not configured");
    const url = presign(s3, method, key, { now: ctx.now(), expiresSeconds: 60 });
    let res: Response;
    try {
        res = await ctx.fetch(url, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(60_000),
            ...(body ? { body: new Uint8Array(body) } : {}),
        });
    } catch (err) {
        throw new ApiError(
            502,
            `the document store could not be reached: ${(err as Error).message}`,
        );
    }
    if (!res.ok && !(method === "DELETE" && res.status === 404))
        throw new ApiError(502, `the document store answered ${res.status}`);
}

export async function uploadDocument(ctx: Ctx, v: Viewer, p: P, dryRun: boolean) {
    const transaction = Number(p.transaction);
    if (txnById(ctx, transaction) === null)
        throw notFound(`there is no transaction ${transaction}`);
    const name = fileName(p.name);
    const bytes = decode(p.content);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const storage = ctx.settings.s3 ? "s3" : "disk";
    const plan = {
        transaction,
        name,
        size: bytes.length,
        sha256: sha,
        storage,
        holderVisible: p.holderVisible === true,
    };
    if (dryRun) return { dryRun: true, result: { document: plan } };
    let location: string;
    if (storage === "s3") {
        location = objectKey(sha);
        await s3Request(ctx, "PUT", location, bytes);
    } else {
        mkdirSync(ctx.settings.documentsDir, { recursive: true, mode: 0o700 });
        location = sha;
        try {
            // Same content, same name: an identical file is stored once.
            writeFileSync(join(ctx.settings.documentsDir, sha), bytes, { flag: "wx", mode: 0o600 });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
    }
    const id = ctx.db.tx(() => {
        const row = ctx.db.run(
            `INSERT INTO documents (transaction_id, name, size, sha256, storage, location, holder_visible, uploaded_by, created_at)
             VALUES ($t, $n, $size, $sha, $storage, $loc, $vis, $by, $now)`,
            {
                t: transaction,
                n: name,
                size: bytes.length,
                sha,
                storage,
                loc: location,
                vis: plan.holderVisible ? 1 : 0,
                by: actor(v),
                now: ctx.now(),
            },
        );
        audit(ctx, actor(v), "uploadDocument", `transaction:${transaction}`, {
            document: row.id,
            name,
            sha256: sha,
        });
        return row.id;
    });
    return { document: docJson(openable(ctx, v, id)) };
}

export async function deleteDocument(ctx: Ctx, v: Viewer, p: P, dryRun: boolean) {
    const d = openable(ctx, v, Number(p.document));
    if (dryRun) return { dryRun: true, result: { removed: true, document: docJson(d) } };
    const shared = ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE sha256 = $sha AND storage = $st AND id != $id",
        { sha: d.sha256, st: d.storage, id: d.id },
    );
    ctx.db.tx(() => {
        ctx.db.run("DELETE FROM documents WHERE id = $id", { id: d.id });
        audit(ctx, actor(v), "deleteDocument", `transaction:${d.transaction_id}`, {
            document: d.id,
            name: d.name,
            sha256: d.sha256,
        });
    });
    if ((shared?.n ?? 0) === 0) {
        if (d.storage === "s3") await s3Request(ctx, "DELETE", d.location);
        else unlinkSync(join(ctx.settings.documentsDir, d.location));
    }
    return { removed: true };
}

export type Download =
    | { kind: "file"; path: string; name: string; size: number }
    | { kind: "redirect"; url: string };

/** Where a member downloads a document: a file on disk, or a presigned link that soon expires. */
export function download(ctx: Ctx, v: Viewer, id: number): Download {
    const d = openable(ctx, v, id);
    audit(ctx, actor(v), "document.download", `document:${d.id}`, {
        name: d.name,
        transaction: d.transaction_id,
    });
    if (d.storage === "s3") {
        if (ctx.settings.s3 === null)
            throw new ApiError(503, "documents are in S3, which is not configured");
        return {
            kind: "redirect",
            url: presign(ctx.settings.s3, "GET", d.location, {
                now: ctx.now(),
                expiresSeconds: LINK_SECONDS,
                filename: d.name,
            }),
        };
    }
    if (!/^[0-9a-f]{64}$/.test(d.location))
        throw new ApiError(500, "document location is not a SHA-256");
    const path = join(ctx.settings.documentsDir, d.location);
    let st: ReturnType<typeof lstatSync>;
    try {
        st = lstatSync(path);
    } catch {
        throw new ApiError(410, "the document's file is missing from the documents directory");
    }
    if (!st.isFile()) throw new ApiError(500, "the document's file is not a regular file");
    return { kind: "file", path, name: d.name, size: st.size };
}

export function getDocumentLink(ctx: Ctx, v: Viewer, p: P) {
    const d = openable(ctx, v, Number(p.document));
    return {
        url: `${ctx.baseUrl}/documents/${d.id}/download`,
        note:
            d.storage === "s3"
                ? `Signed in, this address redirects to a presigned link that expires after ${LINK_SECONDS / 60} minutes.`
                : "Open it while signed in (browser session or API token).",
    };
}
