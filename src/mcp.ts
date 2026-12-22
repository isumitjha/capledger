import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type Client, safeSegment } from "./client.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

// An MCP server over stdio (newline-delimited JSON-RPC 2.0). Its tools are the read-only API
// operations for admins and viewers: the cap table, holders, the ledger, vesting, the round
// modeller and the conversion calculator. It can't change anything, and tools that hand out
// secrets or manage accounts are left out.

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const toolName = (op: Operation) => op.name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** The holder portal and links to download documents are for people. */
const PEOPLE_ONLY = new Set(["health", "getMe", "myHoldings", "getDocumentLink"]);
export const TOOLS = OPERATIONS.filter(
    (op) => !op.secret && !isChange(op) && op.access === "staff" && !PEOPLE_ONLY.has(op.name),
);

function inputSchema(op: Operation) {
    const properties: Record<string, unknown> = {};
    for (const p of op.params) {
        properties[p.name] = {
            type: p.type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
        };
    }
    return {
        type: "object",
        properties,
        required: op.params.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
    };
}

type Message = {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
};

export class McpServer {
    private readonly client: Client;

    constructor(client: Client) {
        this.client = client;
    }

    tools() {
        return TOOLS.map((op) => ({
            name: toolName(op),
            description: `${op.summary}.`,
            inputSchema: inputSchema(op),
            annotations: { readOnlyHint: true, destructiveHint: false },
        }));
    }

    /** Answers one JSON-RPC message; null for notifications, which get no answer. */
    async handle(msg: Message): Promise<Record<string, unknown> | null> {
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
        const error = (code: number, message: string) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code, message },
        });
        if (msg.id === undefined) return null;
        switch (msg.method) {
            case "initialize": {
                const asked = String(msg.params?.protocolVersion ?? "");
                return reply({
                    protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "capledger", version: VERSION },
                    instructions:
                        "Read-only access to a company's cap table, ledger and vesting. Round models and conversions are estimates, not legal or tax advice.",
                });
            }
            case "ping":
                return reply({});
            case "tools/list":
                return reply({ tools: this.tools() });
            case "tools/call": {
                const name = String(msg.params?.name ?? "");
                const op = TOOLS.find((o) => toolName(o) === name);
                if (op === undefined) return error(-32602, `unknown tool ${name}`);
                const args = {
                    ...((msg.params?.arguments as Record<string, unknown> | undefined) ?? {}),
                };
                const known = new Set(op.params.map((p) => p.name));
                const unknown = Object.keys(args).find((k) => !known.has(k));
                if (unknown !== undefined)
                    return error(-32602, `${name} has no argument ${unknown}`);
                const unsafe = op.params.find(
                    (p) => p.in === "path" && p.name in args && !safeSegment(args[p.name]),
                );
                if (unsafe !== undefined)
                    return error(-32602, `${unsafe.name} must be one ID, not a path`);
                const r = await this.client.call(op.name, args);
                return reply({
                    content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }],
                    isError: r.status >= 400,
                });
            }
            default:
                return error(-32601, `method not found: ${msg.method}`);
        }
    }
}

export async function serveStdio(
    server: McpServer,
    input: Readable,
    output: Writable,
): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
        if (line.trim() === "") continue;
        let msg: Message;
        try {
            msg = JSON.parse(line);
        } catch {
            output.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`,
            );
            continue;
        }
        const answer = await server.handle(msg).catch((err: unknown) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }));
        if (answer !== null) output.write(`${JSON.stringify(answer)}\n`);
    }
}
