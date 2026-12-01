/** Internal bounded transport kernel. Provider factories own origin/auth policy. Off unless explicitly enabled for Canvas GETs. */
export type SyntheticOrigin = "https://canvas.invalid" | "https://notion.invalid";
export type OperationKind = "read" | "write";
export type TransportErrorCode = "invalid" | "busy" | "budget" | "uncertain" | "timeout" | "aborted" | "redirect" | "response" | "body_limit" | "transport";
export class SyntheticTransportError extends Error {
  constructor(readonly code: TransportErrorCode, readonly operationKind: OperationKind | null = null, readonly status?: number) {
    super(`Synthetic transport: ${code}`); this.name = "SyntheticTransportError";
  }
}
export interface SyntheticJsonRequest {
  url: string;
  method?: "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";
  json?: unknown;
  notionVersion?: "2025-09-03";
  signal?: AbortSignal;
}
export interface BoundedTransportOptions {
  origin: string;
  notion: boolean;
  authorization?: () => string;
  userAgent?: string;
  fetch: typeof fetch;
  requestBudget: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Only the configured recurring Canvas source owner opts in. */
  retryCanvasGet?: true;
  /** Whole logical operation budget starts at construction, including idle time. */
  operationTimeoutMs?: number;
}
// Respect Retry-After, but never wait more than the bounded source operation.
const retryDelay = (header: string | null): number | null => {
  const floor = 200;
  if (header === null) return floor;
  const value = header.trim();
  if (value.length > 128) return null;
  const ms = /^\d+$/.test(value) ? Number(value) * 1_000 :
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9:]{8} GMT$/.test(value) ? Date.parse(value) - Date.now() : NaN;
  return Number.isFinite(ms) && ms <= 5_000 ? Math.max(floor, ms) : null;
};
const failure = (code: TransportErrorCode, kind: OperationKind | null = null, status?: number) => new SyntheticTransportError(code, kind, status);

export function serializeBoundedRequestBody(json: unknown): string | undefined {
  const body = JSON.stringify(json);
  return body !== undefined && new TextEncoder().encode(body).byteLength <= 65_536 ? body : undefined;
}

export class BoundedJsonTransport {
  private readonly origin: string;
  private readonly notion: boolean;
  private readonly authorization?: () => string;
  private readonly userAgent?: string;
  private readonly fetchPort: typeof fetch;
  private readonly budget: number;
  private readonly timeout: number;
  private readonly limit: number;
  private readonly operationDeadline: number;
  private readonly retryCanvasGet: boolean;
  private nextNotionQueryAt = 0;
  private used = 0;
  private completed = 0;
  private active = 0;
  private uncertain = false;
  private lastOperationKind: OperationKind | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private firstFailure: { code: TransportErrorCode; operationKind: OperationKind | null; httpStatusClass: number | null; httpStatus: number | null } | null = null;
  private recordFailure(code: TransportErrorCode, kind: OperationKind | null = null, status?: number): SyntheticTransportError {
    const allowed: readonly string[] = ["invalid", "busy", "budget", "uncertain", "timeout", "aborted", "redirect", "response", "body_limit", "transport"];
    const exact = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    // Keep only fixed enums/numbers, even if an injected service throws a
    // malformed instance of our exported error class. Never retain the Error.
    if (!this.firstFailure) this.firstFailure = {
      code: allowed.includes(code) ? code : "transport",
      operationKind: kind === "read" || kind === "write" ? kind : null,
      httpStatusClass: exact === null ? null : Math.floor(exact / 100), httpStatus: exact,
    };
    return failure(code, kind, status);
  }
  /** Pure in-memory snapshot; zero SQL writes and no URL/payload/error text.
   * The owner may persist it at an existing runner checkpoint. Not replay proof. */
  diagnostic(includeHttpStatus = false) {
    // Unchanged legacy shape for checksum-bound recovery receipts.
    const f = this.firstFailure;
    return { requestsUsed: this.used, requestsCompleted: this.completed, requestsActive: this.active, unresolved: this.uncertain,
      firstFailure: f ? { code: f.code, operationKind: f.operationKind, httpStatusClass: f.httpStatusClass, ...(includeHttpStatus ? {httpStatus:f.httpStatus} : {}) } : null };
  }

  constructor(options: BoundedTransportOptions) {
    const timeout = options.timeoutMs ?? 25_000, limit = options.maxResponseBytes ?? 65_536;
    if (typeof options.origin !== "string" || new URL(options.origin).origin !== options.origin || !options.origin.startsWith("https://") || typeof options.notion !== "boolean" ||
        (options.userAgent !== undefined && (typeof options.userAgent !== "string" || options.userAgent.length < 1 || options.userAgent.length > 200 || !/^[\x20-\x7e]+$/.test(options.userAgent) || options.userAgent.trim() !== options.userAgent)) ||
        typeof options.fetch !== "function" || !Number.isSafeInteger(options.requestBudget) || options.requestBudget < 1 || options.requestBudget > 50 ||
        !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 25_000 ||
        (options.operationTimeoutMs !== undefined && (!Number.isSafeInteger(options.operationTimeoutMs) || options.operationTimeoutMs < 1 || options.operationTimeoutMs > 300_000)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1_048_576) throw this.recordFailure("invalid");
    this.origin = options.origin; this.notion = options.notion; this.authorization = options.authorization; this.userAgent = options.userAgent; this.fetchPort = options.fetch; this.budget = options.requestBudget; this.timeout = timeout; this.limit = limit;
    if (options.retryCanvasGet !== undefined && (options.retryCanvasGet !== true || options.notion)) throw this.recordFailure("invalid");
    this.retryCanvasGet = options.retryCanvasGet === true;
    this.operationDeadline = options.operationTimeoutMs === undefined ? Infinity : performance.now() + options.operationTimeoutMs;
  }
  /** Trusted provider response-shape validation failed after a dispatched request.
   * Preserve the first failure and permanently fence logical completion. */
  rejectProviderResponse(): void {
    this.uncertain = true;
    this.recordFailure("response", this.lastOperationKind);
  }
  state() { return { used: this.used, active: this.active, uncertain: this.uncertain, lastOperationKind: this.lastOperationKind }; }
  remainingRequests() { return this.budget-this.used; }
  /** Check immediately before accepting a logical-operation receipt. This does
   * not prove provider state or seal the transport; the trusted owner must stop. */
  assertOperationComplete(): void {
    if (this.uncertain) throw this.recordFailure("uncertain");
    if (this.active) throw this.recordFailure("busy");
    if (performance.now() >= this.operationDeadline) throw this.recordFailure("timeout");
  }
  /** No timeout/cancellation fiction here. Can remain pending indefinitely. */
  async settleStartedRequests(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
  async request(request: SyntheticJsonRequest): Promise<unknown> {
    return (await this.requestDetailed(request)).json;
  }
  /** Only pagination Link is exposed; never arbitrary response headers. */
  async requestDetailed(request: SyntheticJsonRequest): Promise<{ json: unknown; link: string | null }> {
    if (this.uncertain) throw this.recordFailure("uncertain");
    if (this.active) throw this.recordFailure("busy");
    if (performance.now() >= this.operationDeadline) throw this.recordFailure("timeout");
    let url: URL;
    try { url = new URL(request.url); } catch { throw this.recordFailure("invalid"); }
    const method = request.method ?? "GET";
    if (url.origin !== this.origin || url.username || url.password || url.hash ||
        !["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"].includes(method) ||
        (["GET", "HEAD"].includes(method) && request.json !== undefined) ||
        (request.notionVersion !== undefined && (!this.notion || request.notionVersion !== "2025-09-03"))) throw this.recordFailure("invalid");
    // Conservative: even a POST query is a write unless a separate reviewed
    // endpoint classifier proves otherwise. This never authorizes retries.
    const kind: OperationKind = method === "GET" || method === "HEAD" ? "read" : "write";
    if (request.signal?.aborted) throw this.recordFailure("aborted", kind);
    if (this.used >= this.budget) throw this.recordFailure("budget", kind);
    let body: string | undefined;
    try {
      if (request.json !== undefined) {
        body = serializeBoundedRequestBody(request.json);
        if (body === undefined) throw this.recordFailure("invalid");
      }
    } catch { throw this.recordFailure("invalid", kind); }
    const signal = request.signal;
    const notionVersion = request.notionVersion;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let cancellation: Promise<void> | undefined;
    let completedBody = false;
    let dispatched = false;
    let attempts = 0;
    const deadline = Math.min(performance.now() + this.timeout, this.operationDeadline);
    let abortCode: "timeout" | "aborted" | undefined;
    let rejectAbort!: (error: SyntheticTransportError) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const cancelReader = () => {
      if (reader && !cancellation) {
        try { cancellation = Promise.resolve(reader.cancel()).then(() => undefined, () => undefined); }
        catch { cancellation = Promise.resolve(); }
      }
    };
    const abort = (code: "timeout" | "aborted") => {
      if (abortCode) return;
      abortCode = code; if (dispatched) this.uncertain = true;
      controller.abort(); cancelReader(); rejectAbort(this.recordFailure(code, kind));
    };
    const checkDeadline = () => {
      if (performance.now() >= deadline) abort("timeout");
      if (controller.signal.aborted) throw this.recordFailure(abortCode ?? "aborted", kind);
    };
    const callerAbort = () => abort("aborted");
    signal?.addEventListener("abort", callerAbort, { once: true });
    const timer = setTimeout(() => abort("timeout"), Math.max(0, deadline - performance.now()));
    this.active = 1; this.lastOperationKind = kind;
    const work = Promise.resolve().then(async () => {
      try {
        if (signal?.aborted) abort("aborted");
        // Endpoint query pacing is inside the existing operation/request deadline.
        // Notion never retries a dispatched request here, including HTTP 429.
        const query = this.notion && method === "POST" && /^\/v1\/data_sources\/[^/]+\/query$/.test(url.pathname);
        if (query) {
          const wait = Math.max(0, this.nextNotionQueryAt - performance.now());
          if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        }
        checkDeadline();
        if (query) this.nextNotionQueryAt = performance.now() + 400;
        const authorization = this.authorization?.();
        if (authorization !== undefined && (typeof authorization !== "string" || !/^Bearer [^\s\x00-\x1f\x7f]+$/.test(authorization))) throw this.recordFailure("invalid", kind);
        // Only a settled, explicit transient HTTP response permits one repeat.
        // Timeout, abort, exceptions and malformed success bodies stay fenced.
        const fetchPort = this.fetchPort;
        let response: Response;
        while (true) {
          checkDeadline();
          this.used++; attempts++; dispatched = true;
          response = await fetchPort(url.href, {
            method, body, headers: body === undefined && notionVersion === undefined && authorization === undefined && this.userAgent === undefined ? undefined : { ...(this.userAgent === undefined ? {} : { "User-Agent": this.userAgent }), ...(authorization === undefined ? {} : { Authorization: authorization }), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(notionVersion === undefined ? {} : { "Notion-Version": notionVersion }) },
            redirect: "manual", credentials: "omit", signal: controller.signal,
          });
          if (response.body) reader = response.body.getReader();
          checkDeadline();
          if (response.redirected || response.status >= 300 && response.status < 400) throw this.recordFailure("redirect", kind, response.status);
          if (!this.retryCanvasGet || method !== "GET" || attempts > 1 || this.used >= this.budget ||
              ![408, 429, 500, 502, 503, 504].includes(response.status)) break;
          const delay = retryDelay(response.headers.get("Retry-After"));
          if (delay === null || performance.now() + delay >= deadline) break;
          cancelReader(); if (cancellation) await cancellation;
          try { reader?.releaseLock(); } catch { /* Cancellation details are never exposed. */ }
          this.completed++; dispatched = false; reader = undefined; cancellation = undefined;
          await new Promise(resolve => setTimeout(resolve, delay));
          if (performance.now() >= deadline) { this.uncertain = true; throw this.recordFailure("response", kind, response.status); }
        }
        if (!response.ok) throw this.recordFailure("response", kind, response.status);
        const link = response.headers.get("Link");
        if (link !== null && (new TextEncoder().encode(link).byteLength > 8192 || /[\r\n]/.test(link))) throw this.recordFailure("response", kind);
        const chunks: Uint8Array[] = []; let size = 0;
        if (reader) {
          while (true) {
            const part = await reader.read();
            checkDeadline();
            if (part.done) { completedBody = true; break; }
            if (!(part.value instanceof Uint8Array)) throw this.recordFailure("response", kind);
            size += part.value.byteLength;
            if (size > this.limit) throw this.recordFailure("body_limit", kind);
            chunks.push(part.value.slice());
          }
        } else completedBody = true;
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        let parsed: unknown;
        try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
        catch { throw this.recordFailure("response", kind); }
        checkDeadline(); return { json: parsed, link };
      } catch (error) {
        if (dispatched) this.uncertain = true;
        // Never propagate payloads, URLs, provider errors or cancellation reasons.
        // Inspect own data descriptors so a hostile injected Error cannot run
        // getters or retain arbitrary strings in the diagnostic latch.
        let code: TransportErrorCode = "transport", status: number | undefined;
        try {
          if (error instanceof SyntheticTransportError) {
            const c = Object.getOwnPropertyDescriptor(error, "code"), s = Object.getOwnPropertyDescriptor(error, "status");
            if (c && Object.hasOwn(c, "value") && ["invalid", "busy", "budget", "uncertain", "timeout", "aborted", "redirect", "response", "body_limit", "transport"].includes(c.value)) code = c.value;
            if (s && Object.hasOwn(s, "value") && typeof s.value === "number" && Number.isInteger(s.value) && s.value >= 100 && s.value <= 599) status = s.value;
          }
        } catch { /* Unknown hostile errors use the fixed transport code. */ }
        throw this.recordFailure(code, kind, status);
      } finally {
        if (!completedBody) cancelReader();
        if (cancellation) await cancellation;
        try { reader?.releaseLock(); } catch { /* Never expose stream errors. */ }
        if (dispatched) this.completed++;
      }
    });
    this.pending.add(work);
    void work.then(() => { this.active = 0; this.pending.delete(work); }, () => { this.active = 0; this.pending.delete(work); });
    try { return await Promise.race([work, aborted]); }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", callerAbort); }
  }
}
