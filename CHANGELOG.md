# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- The round modeller takes the option pool increase as a number of shares (`poolIncrease`, `--pool-increase`), as term sheets often give it, instead of a target percentage. Examples 1 and 2 from Appendix II of YC's post-money SAFE user guide are test fixtures, with the guide's own rounding of prices shown where it differs.
- What exercising an option grant's vested, unexercised options costs (`exerciseCost`: those options times the exercise price, exactly), on the holder portal, the holder and security pages and in the API.

### Fixed

- The cap table CSV export lists outstanding SAFEs and convertible notes with their terms (and a note's interest to date), as the cap table page and the printable cap table do. They were missing from the file.

## [0.1.0]

### Added

- An append-only ledger of transactions: share classes and authorised shares, option pools, share issuances, transfers, repurchases and cancellations, option and RSU grants, exercises (including early exercise), cancellations and expirations, SAFEs and convertible notes with their terms, and conversions. Every figure is replayed from it. Corrections are reversals that take a transaction out of every calculation; nothing is edited or deleted.
- Ledger rules checked against the whole ledger on every change, on every date: no negative holdings, outstanding shares plus pool reserves within authorised shares, grants within the pool, exercise only of vested options unless early exercise is allowed, no exercise after expiry, one conversion per SAFE or note, and security IDs that are never reused.
- A SHA-256 hash chain over the ledger, checked by `verify-ledger` and on the ledger page.
- Vesting schedules with a start date, cliff, monthly, quarterly or annual periods and a rounding rule; vested and unvested amounts on any date, with month ends and leap days handled the same way every time. Acceleration terms are recorded, never applied.
- The cap table on any date, outstanding and fully diluted, by holder and class, with preferred shares as converted and percentages that add up to exactly 100% with the rounding remainder shown. The cap table as it was recorded on an earlier day.
- Holder and security pages that list every transaction behind each figure.
- A round modeller: price per share, a pool top-up before or after the round, post-money and pre-money SAFE and note conversions at cap or discount with MFN and interest, pro forma ownership, every step shown, and the transactions to record once the round closes. Results are marked as estimates.
- A conversion calculator for one SAFE or note at a known round price, proposing a conversion to review and record. A post-money SAFE's company capitalization is solved from the other conversions, as the standard post-money SAFE defines it, unless it is entered.
- Share counts on conversion come from exact amounts (floor(amount × capitalization / cap)), never from a price rounded first. An MFN SAFE takes one later convertible's terms as a whole.
- Cancelling awards, or repurchasing restricted shares, ends vesting on that date unless the holder keeps vesting; vested amounts never exceed what was not cancelled, expired or taken back.
- The ledger's head (transaction count and newest hash) on the ledger page, in exports, the printable cap table and backups, so a copy kept elsewhere can show rows lost from the end.
- A holder portal reached by one-time sign-in links, showing only the holder's own securities, vesting and documents, and totals only when the company allows it.
- Documents attached to transactions, on disk or in an S3-compatible bucket, for signed-in members only; holders see only those marked for them on their own transactions.
- `capledger import`: CSV exports from another cap table tool, with a dry run and a reconciliation that refuses the import unless shares outstanding per class, awards outstanding and available per pool, and every grant's own arithmetic match the source. `capledger export` writes the same files, and importing them reproduces every figure.
- CSV exports of the cap table and the ledger, and a printable cap table.
- A JSON API described in `openapi.json`, built from the same table of operations that the pages, the `capledger` CLI and the read-only MCP server use. Every change can run as a dry run.
- Roles: admins, viewers (read-only) and holders. Admins and viewers sign in with a password and a TOTP code; API tokens carry their owner's role.
- An audit log of every change, sign-in, document download and view of equity data.
- `capledger backup` and `capledger restore`, a health endpoint, a Dockerfile and a compose example.

### Security

- Pages contain no scripts and send a Content-Security-Policy that allows none; every value is escaped when a page is drawn.
- CSRF tokens on every form and on API changes made with a browser session; cross-origin changes are refused. `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax; links are built from the configured address, never the Host header.
- Passwords hashed with scrypt; each TOTP code works once; sessions, API tokens and sign-in links stored only as hashes; sign-ins rate-limited per address, and per account from each address.
- The database refuses updates and deletes on the ledger and the audit log. The database and backups are readable by their owner only.
- Documents are always downloaded as attachments; S3 documents through presigned links that expire after five minutes.
- CSV exports prefix cells a spreadsheet would read as a formula.
- Request bodies are limited to 1 MB, except the two document upload routes (30 MB).
- A restore ends every session and unused sign-in link from the backup and reports the API tokens it brings back.
