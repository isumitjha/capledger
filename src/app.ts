import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Ctx, FetchLike, Settings } from "./core/context.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export interface AppOptions {
    dbPath: string;
    baseUrl: string;
    settings?: Partial<Settings>;
    now?: () => number;
    log?: (m: string) => void;
    fetch?: FetchLike;
}

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const log = o.log ?? (() => {});
    const db = new Db(o.dbPath);
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
        settings: { documentsDir: "./data/documents", s3: null, timeZone: "UTC", ...o.settings },
        fetch: o.fetch ?? ((url, init) => fetch(url, init)),
        log,
    };
    const api = new Api(ctx);
    const web = new Web({ api, baseUrl: o.baseUrl, log });
    return { db, ctx, api, web };
}
