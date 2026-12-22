import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface S3Config {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    pathStyle: boolean;
}

export interface Config {
    dataDir: string;
    dbPath: string;
    /** Where documents stored on disk live, named by their SHA-256. */
    documentsDir: string;
    baseUrl: string;
    host: string;
    port: number;
    trustProxy: boolean;
    /** Documents go to this bucket when set, to documentsDir otherwise. */
    s3: S3Config | null;
    /** The time zone that decides what "today" is. */
    timeZone: string;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
export function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

export function dataDir(env: Env): string {
    return resolve(env.CAPLEDGER_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "capledger.db");
}

const yes = (v: string | undefined) => ["1", "true", "yes"].includes((v ?? "").toLowerCase());

function s3Config(env: Env): S3Config | null {
    const bucket = env.CAPLEDGER_S3_BUCKET;
    if (!bucket) return null;
    const accessKeyId = secret(env, "CAPLEDGER_S3_ACCESS_KEY_ID");
    const secretAccessKey = secret(env, "CAPLEDGER_S3_SECRET_ACCESS_KEY");
    if (!accessKeyId || !secretAccessKey) {
        throw new ConfigError(
            "CAPLEDGER_S3_BUCKET is set, so CAPLEDGER_S3_ACCESS_KEY_ID and CAPLEDGER_S3_SECRET_ACCESS_KEY are needed too",
        );
    }
    const region = env.CAPLEDGER_S3_REGION || "us-east-1";
    const custom = env.CAPLEDGER_S3_ENDPOINT;
    let endpoint: URL;
    try {
        endpoint = new URL(custom || `https://s3.${region}.amazonaws.com`);
    } catch {
        throw new ConfigError("CAPLEDGER_S3_ENDPOINT is not a URL");
    }
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
        throw new ConfigError("CAPLEDGER_S3_ENDPOINT must be an http or https URL");
    }
    return {
        endpoint: endpoint.origin,
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        // Custom endpoints (MinIO, R2, Backblaze and others) usually want path-style URLs.
        pathStyle: env.CAPLEDGER_S3_PATH_STYLE ? yes(env.CAPLEDGER_S3_PATH_STYLE) : Boolean(custom),
    };
}

export function loadConfig(env: Env): Config {
    const raw = (env.CAPLEDGER_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`CAPLEDGER_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "CAPLEDGER_BASE_URL must be an origin such as https://equity.example.com, without a path",
        );
    }
    const port = Number(env.CAPLEDGER_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new ConfigError("CAPLEDGER_PORT must be a port number");
    const timeZone = env.CAPLEDGER_TIME_ZONE || "UTC";
    try {
        new Intl.DateTimeFormat("en-CA", { timeZone });
    } catch {
        throw new ConfigError(`CAPLEDGER_TIME_ZONE is not a time zone: ${timeZone}`);
    }
    const dir = dataDir(env);
    return {
        dataDir: dir,
        dbPath: dbPath(env),
        documentsDir: resolve(env.CAPLEDGER_DOCUMENTS_DIR || join(dir, "documents")),
        baseUrl: base.origin,
        host: env.CAPLEDGER_HOST || "127.0.0.1",
        port,
        trustProxy: yes(env.CAPLEDGER_TRUST_PROXY),
        s3: s3Config(env),
        timeZone,
    };
}
