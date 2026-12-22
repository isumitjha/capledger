// CSV in and out (RFC 4180): quoted fields, doubled quotes, CRLF or LF, an optional BOM.

export class CsvError extends Error {}

export function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    let line = 1;
    let started = false;
    for (; i < text.length; i++) {
        const c = text[i] as string;
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else quoted = false;
            } else {
                if (c === "\n") line++;
                field += c;
            }
            continue;
        }
        if (c === '"' && field === "") {
            quoted = true;
            started = true;
        } else if (c === ",") {
            row.push(field);
            field = "";
            started = true;
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            if (started || row.length > 1 || field !== "") rows.push(row);
            row = [];
            field = "";
            started = false;
            line++;
        } else {
            field += c;
            started = true;
        }
    }
    if (quoted) throw new CsvError(`a quoted field starting before line ${line} never ends`);
    if (started || field !== "") {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

/** "Stakeholder Name" and "stakeholder_name" both become "stakeholder name". */
export const normalizeHeader = (h: string) =>
    h
        .toLowerCase()
        .replace(/[^a-z0-9%]+/g, " ")
        .trim();

/**
 * Undoes the apostrophe an export puts before text a spreadsheet would read as a formula
 * ("'-Dash Holdings" is "-Dash Holdings"); any other apostrophe is kept.
 */
export const unguard = (cell: string) => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell);

export interface Table {
    file: string;
    headers: string[];
    /** Each row by normalized header, with its line number in the file. */
    rows: { line: number; cells: Map<string, string> }[];
}

export function readTable(file: string, text: string): Table {
    const all = parseCsv(text);
    const [head, ...body] = all;
    if (head === undefined) throw new CsvError(`${file} is empty`);
    const headers = head.map(normalizeHeader);
    const rows = body
        .map((cells, i) => ({
            line: i + 2,
            cells: new Map(headers.map((h, j) => [h, unguard((cells[j] ?? "").trim())])),
        }))
        .filter((r) => [...r.cells.values()].some((v) => v !== ""));
    return { file, headers, rows };
}
