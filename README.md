# capledger

**Pulley shut down on 8 December 2026 and only helped its customers move to Carta ([BPM](https://www.bpm.com/insights/pulley-is-shutting-down/)). capledger keeps your startup's cap table, grants and vesting on your own server, with every number traceable to the transaction that produced it.**

Every figure capledger shows, from a holder's vested options to the fully diluted total, is computed from an append-only ledger of transactions, and every page can show you which transactions produced it. Share classes, option pools, issuances, transfers, repurchases, grants, exercises, SAFEs and convertible notes go in as transactions; mistakes are corrected with reversals, never edits. One process, one SQLite file.

> **capledger is a record-keeping tool. It is not legal, tax or financial advice.** It records what you tell it and does the arithmetic. It draws no legal conclusions: ISO, NSO and RSU are labels, acceleration is recorded but never applied, and SAFE conversions are proposed for you to check against your documents, never made on their own.

> **Early development.** Everything below is built and covered by tests, including hand-computed examples for every calculation. capledger has not yet run a real company's cap table, its importer has not yet read a real Carta or Pulley export, and its Docker image has not been built and run outside development. Keep your source records, check imported figures against them, and use the dry runs.

## Why

Pulley announced its shutdown on 15 September 2026, stopped on 8 December 2026 with limited data access until 31 January 2027, and pointed its customers to Carta. The one open-source cap table, [captableinc/captable](https://github.com/captableinc/captable), was archived on 4 December 2026 with its cap table still marked as work in progress. Carta is free only for the smallest companies; past that it is priced per stakeholder. A cap table is a legal record a young company needs to keep correct for years, and it can live on a server you control.

## What works today

- **Share classes and pools.** Common and preferred classes with original issue price, liquidation preference multiple, participation and conversion ratio (recorded; waterfalls are not computed yet). Authorised shares per class, changed over time. Option pools, created and resized.
- **An append-only ledger.** Issuances, transfers, repurchases, cancellations, option and RSU grants, exercises (including early exercise), expirations, SAFEs and convertible notes with cap, discount, MFN, interest and maturity, and their conversions. Each is checked against every rule before it is saved, on every date, so a backdated entry can't break a later one.
- **Vesting.** Start date, cliff, monthly, quarterly or annual periods, any length; vested and unvested on any date; month-end and leap-year dates handled the same way every time (see [Calculation rules](#calculation-rules)). Single- and double-trigger acceleration recorded.
- **The cap table on any date**, outstanding and fully diluted, by holder and class, with percentages that add up to exactly 100% (the rounding remainder is shown as its own line). Also "as recorded on" an earlier day, to see what the cap table said then.
- **The calculation behind every number.** A holder's page lists each security with every transaction that changed it. Each SAFE or note conversion and each modelled round lists its steps with the actual numbers.
- **A round modeller.** Pre-money valuation, new money, an option pool top-up before or after the round (to a target percentage, or the number of shares the term sheet gives), SAFE and note conversions at cap or discount (post-money and pre-money SAFEs, MFN, note interest). Results are marked as estimates and come with the transactions you would record once the round closes.
- **A holder portal.** Holders sign in with a one-time link and see only their own securities, vesting schedule, what exercising their vested options would cost, and the documents marked for them. Totals and their own percentage only if you allow it.
- **Documents.** Board consents, grant agreements and SAFEs attached to transactions, stored on disk or in any S3-compatible bucket (downloads through presigned links that expire after five minutes), for signed-in members only.
- **Moving in and out.** CSV import with a dry run and a reconciliation that refuses the import if any total differs from the source. CSV export of the cap table (with its outstanding SAFEs and notes, as on the page) and the ledger, a printable cap table, and an export the importer reads back exactly.
- **API first.** Every page uses the JSON API in [`openapi.json`](openapi.json). The `capledger` CLI and a read-only MCP server for agents use the same operations. Every change can run as a dry run.
- **Operations.** Roles (admin, viewer, holder); admins and viewers sign in with a password and an authenticator code; API tokens. An audit log of every change, every sign-in and every view of equity data. Backups while running, restore, `/healthz`, a Dockerfile and a compose example. Light and dark, phone-friendly, no JavaScript, no third-party scripts, styles or fonts.

## Quick start

With Node.js 24.15 or newer:

```sh
npm ci && npm run build
export CAPLEDGER_DATA_DIR=./data CAPLEDGER_BASE_URL=http://localhost:8080

node dist/bin.js create-user --email you@example.com --role admin --yes   # prints a password and a TOTP secret once
node dist/bin.js update-company --name "Example, Inc." --currency USD --yes
node dist/bin.js serve
```

Sign in at <http://localhost:8080/login> with the password and a code from your authenticator app, then record your first share class from **Record**. Every form shows a preview first, checked against the whole ledger; nothing is saved until you confirm. From the command line, every change is a dry run unless you add `--yes`:

```sh
node dist/bin.js create-holder --name "Ada Founder" --email ada@example.com --yes
node dist/bin.js create-class --date 2024-01-01 --name "Common Stock" --kind common --authorized 10000000 --class common --yes
node dist/bin.js issue-shares --date 2024-01-01 --holder 1 --class common --quantity 4500000 \
  --price-per-share 0.0001 --vesting-months 48 --cliff-months 12 --yes
node dist/bin.js get-cap-table --as-of 2025-06-30
```

With Docker, see [`compose.yaml`](compose.yaml): set the address, `docker compose up -d`, create the first admin, and put a reverse proxy that serves HTTPS in front of port 8080.

## The ledger model

Nothing capledger shows is stored as a figure. Every number is computed by replaying the ledger's transactions in order of their effective date (and, on the same date, the order they were recorded).

| Kind | What it records |
|---|---|
| `class.create`, `class.authorize` | A share class and its terms; a new authorised total |
| `pool.create`, `pool.resize` | An option pool and its size |
| `share.issue`, `share.transfer`, `share.repurchase`, `share.cancel` | Share certificates (with optional vesting, for restricted stock) |
| `grant.issue`, `grant.exercise`, `grant.cancel`, `grant.expire` | Options and RSUs; exercise or settlement issues a new certificate |
| `convertible.issue`, `convertible.convert`, `convertible.cancel` | SAFEs and notes; a conversion issues a certificate with the share count and price you reviewed |
| `reversal` | A correction: takes one earlier transaction out of every calculation |

The rules checked on every change, against the whole ledger with the change included:

- No certificate, award or pool goes below zero, on any date.
- Outstanding shares plus what the class's pools still hold in reserve never exceed the class's authorised shares.
- Awards are granted only from what the pool has available; cancelled and expired awards return to it.
- Options are exercised only once vested, unless the grant allows early exercise, and not after their expiration date.
- A SAFE or note converts once.
- Nothing refers to a class, pool or security before it exists.
- Security IDs (CS-1, PA-1, OPT-3, SAFE-2...) are never reused, not even after a reversal.

**Corrections are reversals.** The database refuses to update or delete ledger and audit rows (SQLite triggers, not just the API). To fix a mistake, reverse the transaction: it stays in the ledger, marked reversed, and counts in no calculation on any date. Anything recorded later that depends on it must be reversed first; capledger says which. Economic events are their own transactions on their own date: a repurchase is a repurchase, not a reversal.

**Tamper evidence.** Each ledger row carries a SHA-256 hash over its contents and the previous row's hash. The ledger page and `capledger verify-ledger` recompute the chain and replay every rule; a row changed, or removed from the middle, outside capledger shows up as a break. The chain can't show rows removed from the end, and someone with write access to the database file could rebuild it. So the ledger page, both CSV exports, the printable cap table, `capledger export` and `capledger backup` all show the ledger's head: its number of transactions and newest hash. Keep that line somewhere else; a ledger that later has fewer rows, or a different hash at that count, has lost or changed rows.

## Calculation rules

- **Numbers.** Share counts are integers. Money, prices, percentages and ratios are exact decimal fractions of big integers: there is no floating point anywhere in a calculation. Rounding happens only where a rule below says so.
- **Vesting.** A schedule vests in equal periods (monthly, quarterly or annually) over its length. Period *k* ends on the start date plus *k* periods, counted from the start date each time; when that day doesn't exist in the month, it is the month's last day. So a 31 January start vests on 29 February 2024, 31 March, 30 April and so on, and a 29 February 2024 start vests annually on 28 February 2025, 2026 and 2027 and on 29 February 2028. Nothing vests before the cliff; on the cliff date every period up to it vests at once. After *k* of *N* periods, *quantity × k / N* has vested, rounded down (or to the nearest share, if the schedule says so), always computed from the total so rounding never accumulates; the last period takes what is left. Without a schedule, everything vests on the issue or grant date.
- **Termination.** Cancelling awards, or repurchasing or cancelling restricted shares, ends vesting on that date unless you say the holder keeps vesting (`stopsVesting: false`, for a partial cancellation while still in service). From then on the vested amount stays what it was, and it never exceeds what was not cancelled, expired or taken back. For early-exercised shares, a repurchase ends the award's vesting too.
- **Outstanding and fully diluted.** Outstanding counts issued shares; preferred shares count as the common shares they convert into (shares × conversion ratio, rounded down per holder and class). Fully diluted adds every outstanding option and RSU, vested or not, and what each pool still has available. SAFEs and notes are listed with their terms but not counted until they convert.
- **Percentages** are shown to four decimal places, each rounded down. What rounding leaves over is shown as a "Rounding remainder" line, so each column adds up to exactly 100.0000%.
- **Exercise cost** is a grant's vested, unexercised options times its exercise price, exactly, with no rounding: 700 options at $0.01234 cost $8.638. Unvested options that early exercise would allow are not in it.
- **Pools.** Cancelled and expired awards return to their pool. Exercised shares and repurchased shares do not; if your plan returns repurchased shares, record a pool resize.
- **Note interest** is simple interest, actual days over a 365-day year, truncated to cents: a leap year's 366 days earn 366/365 of a year's interest.
- **Conversions.** A SAFE or note converts at whichever of its cap and its discount gives more shares; without a discount, the discount price is the round price. Share counts come from exact amounts and are rounded down once; prices are rounded only for display and for the price recorded with the conversion (four places, adjustable).
  - First the conversions that don't depend on the post-money capitalization are counted in whole shares: at a discount, amount / (round price × (1 − discount)); a pre-money SAFE or note at its cap, amount × (fully diluted before the round + any pool top-up) / cap.
  - Post-money SAFEs at their cap together own the sum of amount / cap of the company capitalization C, which counts the fully diluted shares before the round, the conversions just counted and the post-money SAFEs themselves, but not a pool top-up: C = (fully diluted + other conversions) / (1 − Σ amount / cap). Each gets floor(amount × C / cap) shares; its Safe Price is cap / C. With two SAFEs, $200,000 at a $4M cap and $800,000 at an $8M cap, on 10,000,000 shares, C is 11,764,705.88 and they get 588,235 and 1,176,470 shares at $0.34 and $0.68.
  - The conversion calculator assumes every outstanding SAFE and note converts in the same financing, unless you enter the capitalization from the closing documents.
  - An MFN SAFE may take the terms of one convertible issued after it, as a whole (cap and discount together, never a mix of several). capledger proposes the one that gives the lowest price at the round; confirm the holder elected it.
- **Round modeller.** The price per share is the pre-money valuation divided by the pre-money fully diluted shares, which include the conversions and, for a top-up "before" the round, the new pool shares. The pool top-up makes the available pool the target percentage of the post-money fully diluted shares, or is the number of new pool shares you enter (`--pool-increase`), as term sheets often state it. The equations are solved exactly; rounding happens once at the end, and the steps show the difference it makes. Check the conventions against your term sheet: capledger does not know your documents.
- **Checked against YC's examples.** The tests reproduce Appendix II of Y Combinator's post-money SAFE user guide. Example 1 (questions 2 and 5) matches every share count and price. Example 2, a pre-money and a post-money SAFE, differs where the guide rounds a price before using it: it divides the pre-money SAFE's purchase amount by its Safe Price rounded to $0.3248 (615,763 shares; 615,789 here) and rounds the Series A price to the nearest $0.0001 ($1.1115; $1.1114 here, rounded down). Each test shows both calculations.
- **Not in this version:** liquidation preference waterfalls (class terms are recorded for when they are), warrants, and anything that needs a valuation (capledger does no 409A work).

## Moving from Carta or Pulley

Export your cap table as CSV files into one folder (Pulley customers: before 31 January 2027, while data access lasts), then:

```sh
node dist/bin.js import ./export --from carta --as-of 2026-12-01          # a dry run with the full report
node dist/bin.js import ./export --from carta --as-of 2026-12-01 --yes    # imports only if every total matches
```

`--as-of` is the date the files were exported. The folder holds:

| File | Holds | Required columns |
|---|---|---|
| `classes.csv` | every share class | name, authorised shares, outstanding shares |
| `pools.csv` | every option pool (needed with grants) | name, share class, size, outstanding awards; available, if you have it |
| `shares.csv` | share certificates | ID, holder, class, quantity, issue date; only outstanding rows are imported |
| `grants.csv` | options and RSUs | ID, holder, pool, type, grant date, granted, exercised, cancelled, expired, outstanding, exercise price; vesting columns and vested, if you have them |
| `convertibles.csv` | SAFEs and notes | ID, holder, type, issue date, amount; cap, discount, MFN, cap type, interest rate, maturity |

Column names are matched loosely: "Stakeholder Name", "stakeholder_name", "Holder" and "Investor Name" all name the holder, "Certificate ID" and "Security ID" the certificate, "Quantity Granted" and "Granted" the grant size, and so on (see `ALIASES` in [`src/importer/index.ts`](src/importer/index.ts)). Dates may be written 2024-03-31 or 3/31/2024. A leading apostrophe that an export put before text starting with =, +, - or @ is removed. If a column isn't recognised, rename the header; the importer never guesses a value it can't read.

**The reconciliation.** Nothing is written unless every row reads cleanly, the ledger rules hold, and the imported ledger reproduces the source's totals: shares outstanding per class, awards outstanding and available per pool, and for each grant, granted minus exercised, cancelled and expired equals outstanding. Any difference refuses the whole import and lists it. Vesting that differs from a "vested" column is listed but does not refuse the import, since tools round vesting differently; check each one. SAFEs and notes have no source total to check against: the report gives their count and total amount to compare by hand.

**What the import summarizes.** Exports carry today's holdings, not their history. Each outstanding certificate is recorded as issued on its issue date with its current quantity; certificates that were cancelled, transferred or repurchased are listed in the report and left out. A grant's exercised, cancelled and expired options are recorded on its grant date, and the exercised shares are their own certificates; a cancellation stops vesting only if the file gives a "vesting ended" (or "termination date") column, and is then recorded on that date. The cap table is exact from the export date on; dates before it are approximate. The import only goes into an empty ledger.

The importer has been tested against files written with the column names these tools use, not yet against a real export. If yours doesn't import, the error says which file, row and column.

`capledger export DIR --as-of DATE` writes the same five files from capledger, and importing them reproduces every figure (a test checks this).

## Roles and sign-in

| Role | Can |
|---|---|
| admin | everything: record transactions, manage holders, users, documents and settings |
| viewer | read the cap table, holders, ledger, documents and calculators; change nothing; no users or audit log |
| holder | see their own securities, vesting and the documents marked for them; never anyone else's |

Admins and viewers sign in with a password and a TOTP code (each code works once). Holders sign in with one-time links an admin creates on the **Users** page and sends them; a link works once, for three days. capledger sends no email: you send the link.

## API, CLI and MCP

The JSON API is described in [`openapi.json`](openapi.json), generated from the same table of operations that builds the CLI's commands, the MCP server's tools and the web forms. Send an API token as `Authorization: Bearer cl_...` (create one on the **Users** page; it has your role). Every change accepts `?dryRun=true`.

```sh
export CAPLEDGER_URL=https://equity.example.com CAPLEDGER_TOKEN=cl_...
capledger get-cap-table --as-of 2025-06-30
capledger model-round --pre-money 8000000 --new-money 2000000 --pool-target 10
capledger model-round --pre-money 15000000 --new-money 5000000 --pool-increase 1700000
capledger propose-conversion --security SAFE-1 --date 2025-06-30 --round-price 1.25
capledger ops                                                          # every operation
```

`capledger mcp` runs an MCP server on stdin and stdout for agents. It is read-only: the cap table, holders, the ledger, vesting, the round modeller ("dilution if we raise $X at $Y") and the conversion calculator, but nothing that changes data or manages accounts.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CAPLEDGER_DATA_DIR` | `./data` | Where `capledger.db` lives |
| `CAPLEDGER_BASE_URL` | `http://localhost:8080` | The address people use; links are built on it, never on the Host header. `https` turns on secure cookies |
| `CAPLEDGER_HOST`, `CAPLEDGER_PORT` | `127.0.0.1`, `8080` | Where the server listens |
| `CAPLEDGER_TRUST_PROXY` | off | Read the client address from `X-Forwarded-For` (behind a reverse proxy) |
| `CAPLEDGER_TIME_ZONE` | `UTC` | Decides what "today" is |
| `CAPLEDGER_DOCUMENTS_DIR` | `$CAPLEDGER_DATA_DIR/documents` | Documents on disk |
| `CAPLEDGER_S3_BUCKET`, `_REGION`, `_ENDPOINT`, `_PATH_STYLE` | | Documents in an S3-compatible bucket instead |
| `CAPLEDGER_S3_ACCESS_KEY_ID`, `CAPLEDGER_S3_SECRET_ACCESS_KEY` | | Its credentials (or `..._FILE` naming a file that holds one) |
| `CAPLEDGER_URL`, `CAPLEDGER_TOKEN` (or `CAPLEDGER_TOKEN_FILE`) | | Point the CLI at a server instead of the local database |

## Backups

`capledger backup FILE` writes a consistent copy of the database while the server runs, readable only by its owner, and never overwrites a file. Documents on disk are not inside it: copy the documents folder too (its files are named by their SHA-256, so copying is safe), or keep documents in S3. `capledger restore FILE --yes` replaces the database with a backup once the server is stopped, keeping the old one beside it. A restore signs everyone out and ends unused sign-in links; it tells you how many API tokens from the backup work again, so you can revoke any revoked since.

## Security

- No scripts at all, a Content-Security-Policy that allows none, CSRF tokens on every form, `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax, and every value escaped when a page is drawn.
- Passwords are hashed with scrypt; sessions, API tokens and sign-in links are stored only as hashes. Sign-ins are rate-limited per address, and per account from each address, so nobody can lock a user out from elsewhere. Disabling a user signs them out everywhere.
- Holders are checked on every request: their pages and API calls see only their own securities, and every other route answers 403. A document opens for a holder only if it is marked for holders and attached to a transaction that involves them; holders never see who uploaded it or where it is stored, and an attempt on someone else's document is answered "not found" and written to the audit log.
- Documents are always downloaded as attachments, never shown inline. CSV exports prefix cells that a spreadsheet would read as a formula.
- The database and backups are readable by their owner only. The audit log, like the ledger, can't be edited or deleted through SQLite.
- The MCP server and the CLI reach only the endpoint of the operation they call. They refuse arguments the operation doesn't have and path values a URL would resolve or split (`.`, `..`, or anything with `/`, `\` or `%`), and the CLI checks the URL it built before sending it.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## The v0.1 parity list

| Feature | Status |
|---|---|
| Share classes, authorised shares, issuances, transfers, repurchases | Done |
| SAFEs and notes with caps, discounts, MFN, interest; conversion proposals | Done |
| Option pools, grants (ISO, NSO, RSU), vesting, exercises, early exercise | Done |
| Fully diluted cap table on any date | Done |
| Pro forma rounds | Done |
| Documents on each transaction | Done |
| Read-only holder portal | Done |
| CSV import with reconciliation; CSV and printable export | Done |
| MCP tools, read-only | Done |
| Open Cap Format (OCF) import and export | Not yet |
| Liquidation preference waterfall | Not yet |
| Warrants, more than one company per server, sending sign-in links by email | Not yet |
| 409A valuations, legal or tax conclusions | Never |

## Development

```sh
npm ci
npm run check      # lint, typecheck, tests and build
npm run openapi    # regenerate openapi.json after changing an operation
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under the [GNU Affero General Public License v3.0 only](LICENSE).
