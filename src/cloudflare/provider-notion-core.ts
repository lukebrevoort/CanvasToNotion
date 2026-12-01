import { BoundedJsonTransport, serializeBoundedRequestBody } from "./transport-core.js";
import { NOTION_API_VERSION, notionId } from "./runtime-profile.js";

/** Only the HTTP methods used by projector-core/activity/blocks, not a full SDK.
 * Internal configured transport only. No retries or pagination automation.
 * The projector retains its existing cursor guards.
 */
type Args = Record<string, unknown>;
const invalid = (): never => { throw new Error("Invalid configured Notion request"); };
const object = (v: unknown): v is Args => v !== null && typeof v === "object" && !Array.isArray(v);
/** Descriptor-only capture before validation/serialization. Reject hooks, sparse
 * arrays, accessors, cycles and exotic prototypes; never retain caller objects. */
function capture(input: unknown): unknown {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > 32) return invalid();
    if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") { if (!Number.isFinite(value)) return invalid(); return value; }
    if (typeof value !== "object" || seen.has(value)) return invalid();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : ![Object.prototype, null].includes(proto)) return invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(value);
    if (keys.some(k => typeof k !== "string")) return invalid();
    seen.add(value);
    let out: unknown;
    if (array) {
      const length = descriptors.length?.value;
      if (!Number.isSafeInteger(length) || length < 0 || length > 10000 || keys.length !== length + 1) return invalid();
      const items: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const d = descriptors[String(i)];
        if (!d || !d.enumerable || !Object.hasOwn(d, "value") || d.value === undefined) return invalid();
        items.push(visit(d.value, depth + 1));
      }
      out = Object.freeze(items);
    } else {
      const record = Object.create(null) as Args;
      for (const [key, d] of Object.entries(descriptors)) {
        if (!d.enumerable || !Object.hasOwn(d, "value")) return invalid();
        record[key] = visit(d.value, depth + 1);
      }
      out = Object.freeze(record);
    }
    seen.delete(value); return out;
  };
  try { return visit(input, 0); } catch { return invalid(); }
}
function args(input: unknown, required: string[], optional: string[] = []): Args {
  input = capture(input);
  if (!object(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return invalid();
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(input).some(k => typeof k !== "string" || ![...required, ...optional].includes(k)) || Object.values(descriptors).some(d => !d.enumerable || !Object.hasOwn(d, "value")) || required.some(k => !Object.hasOwn(input, k))) return invalid();
  return input;
}
function id(v: unknown): string { return notionId(v); }
/** Nested relation/mention/block references must be validated as well. */
function references(value: unknown, depth = 0): void {
  if (depth > 32) return invalid();
  if (Array.isArray(value)) { for (const item of value) references(item, depth + 1); return; }
  if (!object(value)) {
    if (["function", "symbol", "bigint"].includes(typeof value)) return invalid();
    return;
  }
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid();
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, "value")) return invalid();
    const child = descriptor.value;
    if (["id", "page_id", "block_id", "database_id", "data_source_id"].includes(key)) id(child);
    else references(child, depth + 1);
  }
}
function properties(value: unknown): void {
  if (!object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid();
  // Property names themselves are arbitrary, including a property named "id".
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, "value")) return invalid();
    references(descriptor.value);
  }
}
function cursor(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  // Notion cursors are opaque, NOT record IDs; URLSearchParams handles encoding.
  if (typeof v !== "string" || !v.length || new TextEncoder().encode(v).length > 4096) return invalid();
  return v;
}
function pageSize(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 100) return invalid();
  return v as number;
}
function pagination(a: Args): Args {
  const c = cursor(a.start_cursor), n = pageSize(a.page_size);
  return { ...(c === undefined ? {} : { start_cursor: c }), ...(n === undefined ? {} : { page_size: n }) };
}
function appendBody(a: Args): Args {
  if (!Array.isArray(a.children) || a.children.length < 1 || a.children.length > 100) return invalid();
  references(a.children);
  if (a.position === undefined) return { children: a.children };
  if (!object(a.position)) return invalid();
  if (a.position.type === "start") {
    args(a.position, ["type"]);
    return { children: a.children, position: { type: "start" } };
  }
  const p = args(a.position, ["type", "after_block"]);
  if (p.type !== "after_block") return invalid();
  const anchor = id(args(p.after_block, ["id"]).id);
  return { children: a.children, position: { type: "after_block", after_block: { id: anchor } } };
}

export function assertConfiguredNotionAppendFits(children: unknown[], position: unknown): void {
  const payload = args({ children, position }, ["children", "position"]);
  if (serializeBoundedRequestBody(appendBody(payload)) === undefined) invalid();
}

export function createConfiguredNotionClientCore(transport: BoundedJsonTransport, destinations: { dataSources: readonly string[]; databases: readonly string[] }) {
  let uncertain = false;
  async function request(path: string, method: "GET" | "POST" | "PATCH" | "DELETE", body: unknown, shape: "page" | "list" | "block", expectedId?: string) {
    if (uncertain) throw new Error("Configured Notion client is uncertain");
    try {
      const response = await transport.request({ url: `https://api.notion.com/v1/${path}`, method, ...(body === undefined ? {} : { json: body }), notionVersion: NOTION_API_VERSION });
      if (!object(response)) throw new Error();
      if (shape === "list") {
        if (!Array.isArray(response.results) || response.results.length > 100 || typeof response.has_more !== "boolean" || (response.has_more && !response.next_cursor) || (response.next_cursor !== null && response.next_cursor !== undefined && typeof response.next_cursor !== "string")) throw new Error();
        if (response.next_cursor !== null && response.next_cursor !== undefined) cursor(response.next_cursor);
        for (const item of response.results) { if (!object(item)) throw new Error(); id(item.id); }
      } else {
        const responseId = id(response.id);
        if (expectedId !== undefined && responseId !== expectedId) throw new Error();
      }
      return response;
    } catch { uncertain = true; transport.rejectProviderResponse(); throw new Error("Configured Notion operation unresolved"); }
  }
  return {
    dataSources: { retrieve: async (input: Args) => {
      const a=args(input,["data_source_id"]),source=id(a.data_source_id);
      if(!destinations.dataSources.includes(source))return invalid();
      return request(`data_sources/${source}`,"GET",undefined,"page",source);
    }, query: async (input: Args) => {
      const a = args(input, ["data_source_id"], ["filter", "page_size", "start_cursor"]);
      if (!destinations.dataSources.includes(id(a.data_source_id))) return invalid();
      if (a.filter !== undefined) { if (!object(a.filter)) return invalid(); references(a.filter); }
      return request(`data_sources/${id(a.data_source_id)}/query`, "POST", { ...(a.filter === undefined ? {} : { filter: a.filter }), ...pagination(a) }, "list");
    } },
    pages: {
      retrieve: async (input: Args) => { const a = args(input, ["page_id"]); return request(`pages/${id(a.page_id)}`, "GET", undefined, "page", id(a.page_id)); },
      update: async (input: Args) => { const a = args(input, ["page_id", "properties"]); properties(a.properties); return request(`pages/${id(a.page_id)}`, "PATCH", { properties: a.properties }, "page", id(a.page_id)); },
      create: async (input: Args) => {
        const a = args(input, ["parent", "properties"]); const parent = args(a.parent, ["database_id"]);
        if (!destinations.databases.includes(id(parent.database_id))) return invalid();
        properties(a.properties);
        // The portable projector supplies its configured database. API 2025-09-03
        // creates rows under the explicitly paired data source, including when a
        // database has multiple sources. Never let Notion choose a default.
        const index = destinations.databases.indexOf(id(parent.database_id));
        return request("pages", "POST", { parent: { type: "data_source_id", data_source_id: destinations.dataSources[index] }, properties: a.properties }, "page");
      },
    },
    blocks: {
      delete: async (input: Args) => { const a = args(input, ["block_id"]); return request(`blocks/${id(a.block_id)}`, "DELETE", undefined, "block", id(a.block_id)); },
      children: {
        list: async (input: Args) => {
          const a = args(input, ["block_id"], ["page_size", "start_cursor"]); const query = new URLSearchParams();
          for (const [k, v] of Object.entries(pagination(a))) query.set(k, String(v));
          return request(`blocks/${id(a.block_id)}/children${query.size ? `?${query}` : ""}`, "GET", undefined, "list");
        },
        append: async (input: Args) => {
          const a = args(input, ["block_id", "children"], ["position"]);
          return request(`blocks/${id(a.block_id)}/children`, "PATCH", appendBody(a), "list");
        },
      },
    },
  };
}
