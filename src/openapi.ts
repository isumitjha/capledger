import { KINDS } from "./core/ledger.ts";
import { isChange, OPERATIONS, type Param } from "./operations.ts";

// openapi.json is generated from the operations table (`capledger openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const date = { type: "string", format: "date" };
const time = { type: "string", format: "date-time" };
const dec = { type: "string", pattern: "^\\d+(\\.\\d+)?$", description: "An exact decimal number" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const arr = (item: Schema) => ({ type: "array", items: item });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const free = (description: string) => ({ type: "object", description });
const pct = obj({
    units: { ...str, description: "Millionths of the whole: 1000000 is 100%" },
    text: str,
});

const ENTRY = obj({ txn: int, date, kind: str, label: str, delta: int, note: str });
const VESTING_VIEW = obj({
    quantity: int,
    vested: int,
    unvested: int,
    exercisable: nullable(int),
    exerciseCost: {
        ...nullable(str),
        description: "Options: vested and unexercised x exercise price",
    },
    unvestedShares: int,
    vestingEnded: nullable(date),
});

const HEAD = {
    ...obj({ transactions: int, head: nullable(str) }),
    description:
        "The ledger's row count and newest row hash; keep a copy elsewhere to detect lost rows",
};

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    Me: obj({
        user: obj({ id: nullable(int), email: nullable(str), role: str, holder: nullable(int) }),
        company: str,
    }),
    Company: obj({ company: obj({ name: str, currency: str, holdersSeeTotals: bool }) }),
    Holder: obj({
        id: int,
        name: str,
        email: nullable(str),
        kind: { type: "string", enum: ["individual", "entity"] },
        source: str,
        createdAt: nullable(time),
    }),
    HolderList: obj({ holders: arr(ref("Holder")) }),
    HolderResult: obj({ holder: ref("Holder") }),
    Security: {
        type: "object",
        description:
            "A share certificate, an option or RSU award, or a SAFE or note on the date asked for. `history` lists every transaction that changed it.",
        properties: {
            id: str,
            type: { type: "string", enum: ["share", "grant", "convertible"] },
            holder: int,
            holderName: str,
            issued: date,
            transaction: int,
            history: arr(ENTRY),
            vested: nullable(VESTING_VIEW),
        },
        required: ["id", "type", "holder", "holderName", "issued", "transaction", "history"],
    },
    SecurityResult: obj({ asOf: date, security: ref("Security"), documents: arr(ref("Document")) }),
    HolderDetail: obj({
        asOf: date,
        holder: ref("Holder"),
        users: arr(obj({ id: int, email: str, disabled: bool })),
        securities: arr(ref("Security")),
    }),
    MyHoldings: obj({
        asOf: date,
        company: obj({ name: str, currency: str }),
        holder: obj({ id: int, name: str }),
        securities: arr(ref("Security")),
        ownership: nullable(obj({ fullyDiluted: int, yours: int, percent: str })),
        documents: arr(ref("Document")),
    }),
    CapTable: obj({
        company: obj({ name: str, currency: str, holdersSeeTotals: bool }),
        knownOn: nullable(date),
        capTable: obj({
            asOf: date,
            classes: arr(
                obj({
                    key: str,
                    name: str,
                    kind: str,
                    authorized: int,
                    outstanding: int,
                    conversionRatio: dec,
                    asConverted: int,
                }),
            ),
            pools: arr(
                obj({
                    key: str,
                    name: str,
                    class: str,
                    size: int,
                    outstanding: int,
                    exercised: int,
                    available: int,
                    fullyDilutedPct: pct,
                }),
            ),
            holders: arr(
                obj({
                    holder: int,
                    name: str,
                    shares: {
                        type: "object",
                        additionalProperties: int,
                        description: "Shares by class key",
                    },
                    awards: int,
                    outstanding: int,
                    fullyDiluted: int,
                    outstandingPct: pct,
                    fullyDilutedPct: pct,
                }),
            ),
            convertibles: arr(free("A SAFE or note with its terms and interest to date")),
            totals: obj({
                outstanding: int,
                fullyDiluted: int,
                outstandingRemainder: pct,
                fullyDilutedRemainder: pct,
            }),
            rules: arr(str),
        }),
        ledger: HEAD,
    }),
    Transaction: obj({
        id: int,
        kind: { type: "string", enum: [...KINDS] },
        label: str,
        date,
        data: free("The kind's fields, exactly as recorded"),
        memo: str,
        reverses: nullable(int),
        reversedBy: nullable(int),
        recordedAt: nullable(time),
        recordedBy: str,
        documents: int,
    }),
    TransactionList: obj({ total: int, transactions: arr(ref("Transaction")) }),
    TransactionResult: obj({ transaction: ref("Transaction") }),
    Verify: obj({
        ok: bool,
        transactions: int,
        head: nullable(str),
        brokenAt: nullable(int),
        rulesOk: bool,
        problem: nullable(str),
    }),
    Conversion: obj({
        security: str,
        holder: int,
        name: str,
        instrument: str,
        capBasis: str,
        amount: dec,
        cap: nullable(dec),
        discount: nullable(dec),
        mfnFrom: arr(str),
        capPrice: nullable(dec),
        discountPrice: dec,
        price: dec,
        basis: { type: "string", enum: ["cap", "discount", "round"] },
        shares: int,
    }),
    ConversionProposal: obj({
        estimate: bool,
        notice: str,
        conversion: ref("Conversion"),
        capitalization: int,
        steps: arr(str),
        proposal: obj({ op: str, params: free("Parameters for convertConvertible") }),
    }),
    RoundModel: obj({
        estimate: bool,
        notice: str,
        asOf: date,
        seriesName: str,
        pricePerShare: dec,
        newMoneyShares: int,
        poolTopUp: int,
        pool: nullable(str),
        before: obj({ fullyDiluted: int, poolAvailable: int }),
        after: obj({ fullyDiluted: int, poolAvailable: int, poolPct: str, impliedPostMoney: dec }),
        conversions: arr(ref("Conversion")),
        rows: arr(
            obj({
                kind: str,
                name: str,
                holder: nullable(int),
                before: int,
                after: int,
                beforePct: str,
                afterPct: str,
            }),
        ),
        remainders: obj({ before: str, after: str }),
        steps: arr(str),
        proposals: arr(obj({ op: str, params: free("Parameters for the operation"), note: str })),
    }),
    Document: {
        ...obj(
            {
                id: int,
                transaction: int,
                name: str,
                size: int,
                sha256: str,
                storage: { type: "string", enum: ["disk", "s3"] },
                holderVisible: bool,
                uploadedBy: str,
                createdAt: nullable(time),
            },
            ["id", "transaction", "name", "size", "createdAt"],
        ),
        description: "Holders see id, transaction, name, size and createdAt only",
    },
    DocumentList: obj({ documents: arr(ref("Document")) }),
    DocumentResult: obj({ document: ref("Document") }),
    DocumentLink: obj({ url: str, note: str }),
    Removed: obj({ removed: { oneOf: [bool, int] } }),
    CsvExport: obj({ filename: str, csv: str, ledger: HEAD }),
    AuditList: obj({
        total: int,
        entries: arr(
            obj({
                id: int,
                at: nullable(time),
                actor: str,
                action: str,
                subject: str,
                detail: str,
            }),
        ),
    }),
    User: obj({
        id: int,
        email: str,
        role: { type: "string", enum: ["admin", "viewer", "holder"] },
        holder: nullable(int),
        holderName: nullable(str),
        disabled: bool,
        createdAt: nullable(time),
    }),
    UserList: obj({ users: arr(ref("User")) }),
    UserResult: obj({ user: ref("User") }),
    UserCreated: obj({
        user: ref("User"),
        credentials: nullable(obj({ password: str, totpSecret: str, otpauth: str })),
    }),
    SignInLink: obj({ url: str, expiresAt: nullable(time) }),
    Credentials: obj({ email: str, password: str, totpSecret: str, otpauth: str }),
    TokenList: obj({
        tokens: arr(
            obj({
                id: int,
                label: str,
                owner: str,
                createdAt: nullable(time),
                lastUsedAt: nullable(time),
            }),
        ),
    }),
    TokenResult: obj({ id: int, label: str, token: str }),
};

const ERRORS: Record<string, string> = {
    "400": "Invalid parameters",
    "401": "Not signed in, or a bad API token",
    "403": "Not allowed for your role",
    "404": "Not found",
    "409": "The change would break a ledger rule (the message says which transaction and why)",
};

function schemaOf(p: Param): Schema {
    const base: Schema = { type: p.type };
    if (p.enum) base.enum = [...p.enum];
    if (p.date) base.format = "date";
    if (p.decimal) base.pattern = "^\\d+(\\.\\d+)?$";
    if (p.type === "string" && p.max !== undefined && !p.date) base.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) base.maximum = p.max;
    if (p.min !== undefined) base.minimum = p.min;
    return base;
}

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const change = isChange(op);
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: schemaOf(p),
            }));
        if (change) {
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description:
                    "Validate and run the change, then undo it; the answer is { dryRun: true, result }",
                schema: bool,
            });
        }
        const responses: Record<string, unknown> = {
            [change && /^(create|issue|grant|upload)/.test(op.name) ? "201" : "200"]: {
                description: "OK",
                content: { "application/json": { schema: ref(op.result) } },
            },
        };
        for (const [code, description] of Object.entries(ERRORS)) {
            responses[code] = {
                description,
                content: { "application/json": { schema: ref("Error") } },
            };
        }
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${op.access}.${op.ledger ? " Appends a transaction to the ledger; the whole ledger is checked first." : ""}`,
            parameters,
            responses,
        };
        if (body.length > 0) {
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            additionalProperties: false,
                            properties: Object.fromEntries(
                                [
                                    ...body,
                                    ...(change
                                        ? [
                                              {
                                                  name: "dryRun",
                                                  type: "boolean",
                                                  description: "",
                                              } as Param,
                                          ]
                                        : []),
                                ].map((p) => [
                                    p.name,
                                    {
                                        ...schemaOf(p),
                                        ...(p.description ? { description: p.description } : {}),
                                    },
                                ]),
                            ),
                            required: body.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        if (op.access !== "public") entry.security = [{ bearer: [] }, { session: [] }];
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "capledger API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every capledger page, the CLI and the MCP server. Send an API token as `Authorization: Bearer cl_…`. Every change accepts `dryRun`. Share counts are integers; money, prices and percentages are exact decimal strings. Not legal or tax advice.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (cl_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
