// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands, the MCP
// server's tools and the web app's record forms are all built from it, so none of them can
// drift from the others.

import { ACCELERATION, GRANT_TYPES } from "./core/ledger.ts";
import { FREQUENCIES, VEST_ROUNDING } from "./core/vesting.ts";

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    /** Short label for forms. */
    label: string;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
    /** A decimal number written as a string (money, prices, percentages). */
    decimal?: true;
    /** A date written YYYY-MM-DD. */
    date?: true;
}

/**
 * Who may call it: everyone; any signed-in member (holders see only their own data); admins and
 * viewers; admins; or only the local CLI.
 */
export type Access = "public" | "member" | "staff" | "admin" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP server: it hands out secrets or manages accounts. */
    secret?: true;
    /** Not written to the audit log (health and the caller's own identity). */
    quiet?: true;
    /** Records a ledger transaction; the web app offers it as a form. */
    ledger?: true;
}

type Extra = Partial<Pick<Param, "enum" | "max" | "min" | "decimal" | "date">>;

const param =
    (where: Param["in"], required: boolean) =>
    (
        name: string,
        type: ParamType,
        label: string,
        description: string,
        extra: Extra = {},
    ): Param => ({
        name,
        in: where,
        type,
        required,
        label,
        description,
        ...extra,
    });
const p = param("path", true);
const q = param("query", false);
const qr = param("query", true);
const b = param("body", false);
const br = param("body", true);

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true; quiet?: true; ledger?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

const DEC = { decimal: true, max: 40 } as const;
const DATE = { date: true, max: 10 } as const;
const SHARES = { min: 1, max: 1_000_000_000_000 } as const;
const ID = { max: 40 } as const;

const AS_OF = q(
    "asOf",
    "string",
    "As of",
    "The date to compute for (YYYY-MM-DD); today when left out",
    DATE,
);
const EFFECTIVE = br(
    "date",
    "string",
    "Effective date",
    "The date it took effect (YYYY-MM-DD)",
    DATE,
);
const MEMO = b("memo", "string", "Memo", "Notes, such as the board consent it rests on", {
    max: 2000,
});
const SECURITY = p("security", "string", "Security", "Security ID, such as CS-1 or OPT-3", ID);
const HOLDER = br("holder", "integer", "Holder", "Holder ID", { min: 1 });
const NEW_ID = (label: string) =>
    b(
        "newSecurity",
        "string",
        label,
        "ID for the new security; the next free one when left out",
        ID,
    );
const VESTING = [
    b(
        "vestingStart",
        "string",
        "Vesting start",
        "Vesting commencement date; the effective date when left out",
        DATE,
    ),
    b(
        "vestingMonths",
        "integer",
        "Vesting months",
        "Total length; leave out for no vesting (vested at once)",
        {
            min: 1,
            max: 600,
        },
    ),
    b("cliffMonths", "integer", "Cliff months", "Nothing vests before the cliff (0 for none)", {
        min: 0,
        max: 600,
    }),
    b("vestingFrequency", "string", "Vests", "monthly (default), quarterly or annually", {
        enum: Object.keys(FREQUENCIES),
    }),
    b(
        "vestingRounding",
        "string",
        "Rounding",
        "down (default) or nearest whole share, on the running total",
        {
            enum: VEST_ROUNDING,
        },
    ),
];
const STOPS = b(
    "stopsVesting",
    "boolean",
    "Ends vesting",
    "The holder stopped vesting on this date, as at termination (default yes); no for a cancellation while they keep vesting",
);
const PAGE = [
    q("limit", "integer", "Limit", "At most this many", { min: 1, max: 500 }),
    q("offset", "integer", "Offset", "Skip this many", { min: 0, max: 1_000_000 }),
];
const PRICE_DECIMALS = q(
    "priceDecimals",
    "integer",
    "Price decimals",
    "Decimal places prices are rounded down to (default 4)",
    {
        min: 0,
        max: 10,
    },
);

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health", {
        quiet: true,
    }),
    op("getMe", "GET", "/api/me", "The signed-in user", "member", [], "Me", { quiet: true }),
    op(
        "myHoldings",
        "GET",
        "/api/me/holdings",
        "The signed-in holder's own securities, vesting and documents",
        "member",
        [AS_OF],
        "MyHoldings",
    ),
    op("getCompany", "GET", "/api/company", "Company settings", "staff", [], "Company"),
    op(
        "updateCompany",
        "PATCH",
        "/api/company",
        "Change company settings",
        "admin",
        [
            b("name", "string", "Company name", "Legal name", { max: 200 }),
            b("currency", "string", "Currency", "Three-letter code for every amount, such as USD", {
                max: 3,
            }),
            b(
                "holdersSeeTotals",
                "boolean",
                "Holders see totals",
                "Let holders see the fully diluted total and their own percentage (never other holders)",
            ),
        ],
        "Company",
    ),
    op(
        "getCapTable",
        "GET",
        "/api/captable",
        "The cap table on a date: outstanding and fully diluted, by holder and class",
        "staff",
        [
            AS_OF,
            q(
                "knownOn",
                "string",
                "As known on",
                "Only count what was recorded by the end of this day (YYYY-MM-DD)",
                DATE,
            ),
        ],
        "CapTable",
    ),
    op("listHolders", "GET", "/api/holders", "Holders", "staff", [], "HolderList"),
    op(
        "getHolder",
        "GET",
        "/api/holders/{holder}",
        "A holder's securities on a date, each with the transactions behind it",
        "staff",
        [p("holder", "integer", "Holder", "Holder ID", { min: 1 }), AS_OF],
        "HolderDetail",
    ),
    op(
        "createHolder",
        "POST",
        "/api/holders",
        "Add a holder (a person or an entity)",
        "admin",
        [
            br("name", "string", "Name", "Full legal name", { max: 200 }),
            b("email", "string", "Email", "For their portal sign-in", { max: 254 }),
            b("kind", "string", "Kind", "individual (default) or entity", {
                enum: ["individual", "entity"],
            }),
        ],
        "HolderResult",
    ),
    op(
        "updateHolder",
        "PATCH",
        "/api/holders/{holder}",
        "Change a holder's name, email or kind (their holdings change only through transactions)",
        "admin",
        [
            p("holder", "integer", "Holder", "Holder ID", { min: 1 }),
            b("name", "string", "Name", "Full legal name", { max: 200 }),
            b("email", "string", "Email", "For their portal sign-in", { max: 254 }),
            b("kind", "string", "Kind", "individual or entity", { enum: ["individual", "entity"] }),
        ],
        "HolderResult",
    ),
    op(
        "listTransactions",
        "GET",
        "/api/transactions",
        "The ledger, newest first",
        "staff",
        [
            q("kind", "string", "Kind", "Only transactions of this kind, such as share.issue", {
                max: 40,
            }),
            q("security", "string", "Security", "Only transactions that touch this security", ID),
            ...PAGE,
        ],
        "TransactionList",
    ),
    op(
        "getTransaction",
        "GET",
        "/api/transactions/{transaction}",
        "One transaction, its documents and any reversal",
        "staff",
        [p("transaction", "integer", "Transaction", "Transaction number", { min: 1 })],
        "TransactionResult",
    ),
    op(
        "verifyLedger",
        "GET",
        "/api/ledger/verify",
        "Check the ledger's hash chain and rules",
        "staff",
        [],
        "Verify",
    ),
    op(
        "getSecurity",
        "GET",
        "/api/securities/{security}",
        "A security on a date: terms, vesting, and every transaction that changed it",
        "staff",
        [SECURITY, AS_OF],
        "SecurityResult",
    ),
    op(
        "createClass",
        "POST",
        "/api/classes",
        "Create a share class",
        "admin",
        [
            EFFECTIVE,
            br("name", "string", "Name", "Such as Common Stock or Series A Preferred", {
                max: 120,
            }),
            br("kind", "string", "Kind", "common or preferred", { enum: ["common", "preferred"] }),
            br("authorized", "integer", "Authorised shares", "Shares the charter authorises", {
                min: 0,
                max: 1_000_000_000_000,
            }),
            b(
                "class",
                "string",
                "Key",
                "Short key such as series-a; made from the name when left out",
                { max: 40 },
            ),
            b(
                "prefix",
                "string",
                "Certificate prefix",
                "Prefix for its certificate IDs, such as CS or PA",
                { max: 6 },
            ),
            b("parValue", "string", "Par value", "Par value per share", DEC),
            b(
                "originalIssuePrice",
                "string",
                "Original issue price",
                "Preferred: the price per share investors paid",
                DEC,
            ),
            b(
                "liquidationMultiple",
                "string",
                "Liquidation preference",
                "Preferred: multiple of the original issue price, such as 1",
                DEC,
            ),
            b(
                "participating",
                "boolean",
                "Participating",
                "Preferred: participates after its preference",
            ),
            b(
                "participationCap",
                "string",
                "Participation cap",
                "Preferred: cap on participation as a multiple",
                DEC,
            ),
            b(
                "conversionRatio",
                "string",
                "Conversion ratio",
                "Common shares per share (default 1)",
                DEC,
            ),
            b("seniority", "integer", "Seniority", "Higher is paid first (recorded only)", {
                min: 0,
                max: 100,
            }),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "authorizeShares",
        "POST",
        "/api/classes/{class}/authorized",
        "Change a class's authorised shares (a charter amendment)",
        "admin",
        [
            p("class", "string", "Class", "Class key", ID),
            EFFECTIVE,
            br(
                "authorized",
                "integer",
                "New authorised total",
                "The class's authorised shares from this date",
                {
                    min: 0,
                    max: 1_000_000_000_000,
                },
            ),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "createPool",
        "POST",
        "/api/pools",
        "Create an option pool (an equity plan's reserve)",
        "admin",
        [
            EFFECTIVE,
            br("name", "string", "Name", "Such as 2024 Equity Incentive Plan", { max: 120 }),
            br("class", "string", "Class", "Class key the awards are for", ID),
            br("size", "integer", "Shares reserved", "Shares the plan reserves", {
                min: 0,
                max: 1_000_000_000_000,
            }),
            b("pool", "string", "Key", "Short key; made from the name when left out", { max: 40 }),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "resizePool",
        "POST",
        "/api/pools/{pool}/size",
        "Increase (or reduce) an option pool",
        "admin",
        [
            p("pool", "string", "Pool", "Pool key", ID),
            EFFECTIVE,
            br("size", "integer", "New pool size", "Total shares reserved from this date", {
                min: 0,
                max: 1_000_000_000_000,
            }),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "issueShares",
        "POST",
        "/api/shares",
        "Issue shares",
        "admin",
        [
            EFFECTIVE,
            HOLDER,
            br("class", "string", "Class", "Class key", ID),
            br("quantity", "integer", "Shares", "Number of shares", SHARES),
            br(
                "pricePerShare",
                "string",
                "Price per share",
                "What was paid per share (0 if nothing)",
                DEC,
            ),
            b(
                "security",
                "string",
                "Certificate ID",
                "The next free one for the class when left out",
                ID,
            ),
            ...VESTING,
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "transferShares",
        "POST",
        "/api/securities/{security}/transfer",
        "Transfer shares to another holder",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            br("quantity", "integer", "Shares", "Number of shares", SHARES),
            br("to", "integer", "To holder", "Holder ID of the new owner", { min: 1 }),
            b("pricePerShare", "string", "Price per share", "Transfer price, if any", DEC),
            NEW_ID("New certificate ID"),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "repurchaseShares",
        "POST",
        "/api/securities/{security}/repurchase",
        "Repurchase shares (they stop being outstanding)",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            br("quantity", "integer", "Shares", "Number of shares", SHARES),
            br("pricePerShare", "string", "Price per share", "Repurchase price", DEC),
            STOPS,
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "cancelSecurity",
        "POST",
        "/api/securities/{security}/cancel",
        "Cancel shares or awards (awards return to their pool), or a SAFE or note",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            b(
                "quantity",
                "integer",
                "Quantity",
                "Shares or awards to cancel; leave out for a SAFE or note",
                SHARES,
            ),
            STOPS,
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "grantAward",
        "POST",
        "/api/awards",
        "Grant options or RSUs from a pool",
        "admin",
        [
            EFFECTIVE,
            HOLDER,
            br("pool", "string", "Pool", "Pool key", ID),
            br("quantity", "integer", "Quantity", "Options or RSUs granted", SHARES),
            br(
                "type",
                "string",
                "Type",
                "ISO, NSO or RSU (a label; capledger draws no tax conclusion)",
                {
                    enum: GRANT_TYPES,
                },
            ),
            b(
                "exercisePrice",
                "string",
                "Exercise price",
                "Per share; required for options, left out for RSUs",
                DEC,
            ),
            b("expires", "string", "Expiration date", "Last day it can be exercised", DATE),
            b("earlyExercise", "boolean", "Early exercise", "May be exercised before it vests"),
            b(
                "acceleration",
                "string",
                "Acceleration",
                "none, single or double trigger (recorded, never applied automatically)",
                {
                    enum: ACCELERATION,
                },
            ),
            b("security", "string", "Award ID", "The next free OPT- or RSU- ID when left out", ID),
            ...VESTING,
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "exerciseAward",
        "POST",
        "/api/securities/{security}/exercise",
        "Exercise options (or settle RSUs) into shares",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            br("quantity", "integer", "Quantity", "Options exercised or RSUs settled", SHARES),
            NEW_ID("Certificate ID"),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "expireAward",
        "POST",
        "/api/securities/{security}/expire",
        "Record that options expired (they return to their pool)",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            br("quantity", "integer", "Quantity", "Options that expired", SHARES),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "issueConvertible",
        "POST",
        "/api/convertibles",
        "Record a SAFE or a convertible note with its terms",
        "admin",
        [
            EFFECTIVE,
            HOLDER,
            br("instrument", "string", "Instrument", "safe or note", { enum: ["safe", "note"] }),
            br("principal", "string", "Amount", "Purchase amount or principal", DEC),
            b("cap", "string", "Valuation cap", "Leave out for no cap", DEC),
            b("discount", "string", "Discount %", "Such as 20 for 20%; leave out for none", DEC),
            b("mfn", "boolean", "MFN", "Most favoured nation clause"),
            b("postMoney", "boolean", "Post-money", "SAFEs: a post-money cap (default true)"),
            b("interestRate", "string", "Interest % a year", "Notes: simple interest rate", DEC),
            b("maturity", "string", "Maturity date", "Notes: maturity date", DATE),
            b("security", "string", "ID", "The next free SAFE- or NOTE- ID when left out", ID),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "convertConvertible",
        "POST",
        "/api/securities/{security}/convert",
        "Convert a SAFE or note into shares, with the numbers you reviewed",
        "admin",
        [
            SECURITY,
            EFFECTIVE,
            br("class", "string", "Into class", "Class key of the shares issued", ID),
            br("quantity", "integer", "Shares", "Shares issued on conversion", SHARES),
            br("pricePerShare", "string", "Conversion price", "Price per share used", DEC),
            NEW_ID("Certificate ID"),
            MEMO,
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "reverseTransaction",
        "POST",
        "/api/transactions/{transaction}/reverse",
        "Correct a mistake: take a transaction out of every calculation (both stay in the ledger)",
        "admin",
        [
            p("transaction", "integer", "Transaction", "Transaction number", { min: 1 }),
            br("reason", "string", "Reason", "Why it is reversed", { max: 2000 }),
            b("date", "string", "Date", "The date of the correction; today when left out", DATE),
        ],
        "TransactionResult",
        { ledger: true },
    ),
    op(
        "proposeConversion",
        "GET",
        "/api/securities/{security}/conversion",
        "Calculate a SAFE's or note's conversion at a known round price (a proposal, nothing is recorded)",
        "staff",
        [
            SECURITY,
            qr("date", "string", "Conversion date", "Date of the financing (YYYY-MM-DD)", DATE),
            qr("roundPrice", "string", "Round price", "The new series' price per share", DEC),
            q(
                "capitalization",
                "integer",
                "Capitalization",
                "Shares the cap is divided by; the fully diluted total when left out",
                {
                    min: 1,
                    max: 1_000_000_000_000,
                },
            ),
            q("intoClass", "string", "Into class", "Class key for the proposal", ID),
            PRICE_DECIMALS,
        ],
        "ConversionProposal",
    ),
    op(
        "modelRound",
        "GET",
        "/api/model/round",
        "Model a priced round: price per share, pool top-up, SAFE and note conversions, pro forma ownership (an estimate)",
        "staff",
        [
            qr("preMoney", "string", "Pre-money valuation", "Pre-money valuation", DEC),
            qr("newMoney", "string", "New money", "Total invested in the round", DEC),
            AS_OF,
            q(
                "poolTarget",
                "string",
                "Pool target %",
                "Available pool after the round as a % of post-money fully diluted",
                DEC,
            ),
            q(
                "poolIncrease",
                "integer",
                "Pool increase",
                "New pool shares, as the term sheet gives them (instead of a pool target)",
                { min: 0, max: 1_000_000_000_000 },
            ),
            q(
                "poolTiming",
                "string",
                "Pool top-up",
                "before (in the pre-money, default) or after the round",
                {
                    enum: ["before", "after"],
                },
            ),
            q("pool", "string", "Pool", "Pool to top up (needed with more than one)", ID),
            q(
                "intoClass",
                "string",
                "Into class",
                "Class key the convertibles convert into, for the proposals",
                ID,
            ),
            q("seriesName", "string", "Series", "Name for the new money (default Series A)", {
                max: 60,
            }),
            PRICE_DECIMALS,
        ],
        "RoundModel",
    ),
    op(
        "listDocuments",
        "GET",
        "/api/transactions/{transaction}/documents",
        "Documents attached to a transaction",
        "member",
        [p("transaction", "integer", "Transaction", "Transaction number", { min: 1 })],
        "DocumentList",
    ),
    op(
        "uploadDocument",
        "POST",
        "/api/transactions/{transaction}/documents",
        "Attach a document (board consent, grant agreement, SAFE) to a transaction",
        "admin",
        [
            p("transaction", "integer", "Transaction", "Transaction number", { min: 1 }),
            br("name", "string", "File name", "File name, such as board-consent.pdf", { max: 200 }),
            br("content", "string", "Content", "The file, base64-encoded (at most 20 MB)", {
                max: 28_000_000,
            }),
            b(
                "holderVisible",
                "boolean",
                "Holder can see it",
                "The holder named in the transaction may download it",
            ),
        ],
        "DocumentResult",
    ),
    op(
        "getDocumentLink",
        "GET",
        "/api/documents/{document}/link",
        "A short-lived link to download a document",
        "member",
        [p("document", "integer", "Document", "Document ID", { min: 1 })],
        "DocumentLink",
    ),
    op(
        "deleteDocument",
        "DELETE",
        "/api/documents/{document}",
        "Detach and delete a document (the audit log keeps its name and SHA-256)",
        "admin",
        [p("document", "integer", "Document", "Document ID", { min: 1 })],
        "Removed",
    ),
    op(
        "exportCapTable",
        "GET",
        "/api/export/captable",
        "The cap table on a date as CSV",
        "staff",
        [AS_OF],
        "CsvExport",
    ),
    op(
        "exportLedger",
        "GET",
        "/api/export/ledger",
        "The whole ledger as CSV",
        "staff",
        [],
        "CsvExport",
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log, newest first: every change and every view of equity data",
        "admin",
        [
            q(
                "action",
                "string",
                "Action",
                "Only actions starting with this, such as view. or share.",
                { max: 60 },
            ),
            ...PAGE,
        ],
        "AuditList",
    ),
    op("listUsers", "GET", "/api/users", "Users who can sign in", "admin", [], "UserList", {
        secret: true,
    }),
    op(
        "createUser",
        "POST",
        "/api/users",
        "Add an admin, a viewer (read-only) or a holder; admins and viewers get a password and TOTP secret, shown once",
        "admin",
        [
            br("email", "string", "Email", "Their email address (their sign-in name)", {
                max: 254,
            }),
            br("role", "string", "Role", "admin, viewer or holder", {
                enum: ["admin", "viewer", "holder"],
            }),
            b("holder", "integer", "Holder", "Holders: which holder they are", { min: 1 }),
        ],
        "UserCreated",
        { secret: true },
    ),
    op(
        "updateUser",
        "PATCH",
        "/api/users/{user}",
        "Disable or re-enable a user; disabling signs them out everywhere",
        "admin",
        [
            p("user", "integer", "User", "User ID", { min: 1 }),
            br("disabled", "boolean", "Disabled", "Disabled"),
        ],
        "UserResult",
        { secret: true },
    ),
    op(
        "createSignInLink",
        "POST",
        "/api/users/{user}/link",
        "A one-time sign-in link for a holder, valid for three days; it replaces earlier unused links",
        "admin",
        [p("user", "integer", "User", "User ID", { min: 1 })],
        "SignInLink",
        { secret: true },
    ),
    op(
        "resetUser",
        "POST",
        "/api/users/reset",
        "New password and TOTP secret for an admin or viewer (local CLI only); signs them out everywhere",
        "operator",
        [br("email", "string", "Email", "Email address", { max: 254 })],
        "Credentials",
        { secret: true },
    ),
    op("listApiTokens", "GET", "/api/tokens", "Your API tokens", "staff", [], "TokenList", {
        secret: true,
    }),
    op(
        "createApiToken",
        "POST",
        "/api/tokens",
        "Create an API token with your role; it is shown once",
        "staff",
        [
            br("label", "string", "Label", "What it is for", { max: 80 }),
            b("email", "string", "Email", "Local CLI only: the admin or viewer who owns it", {
                max: 254,
            }),
        ],
        "TokenResult",
        { secret: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        "/api/tokens/{token}",
        "Revoke one of your API tokens",
        "staff",
        [p("token", "integer", "Token", "Token ID", { min: 1 })],
        "Removed",
        { secret: true },
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
