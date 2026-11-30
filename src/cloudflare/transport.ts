/** Strict fixture wrapper. Production policy lives in separate configured factories. */
import { BoundedJsonTransport, SyntheticTransportError } from "./transport-core.js";
import type { BoundedTransportOptions, SyntheticOrigin } from "./transport-core.js";
export { SyntheticTransportError } from "./transport-core.js";
export type { SyntheticOrigin, OperationKind, TransportErrorCode, SyntheticJsonRequest } from "./transport-core.js";
export interface SyntheticTransportOptions extends Omit<BoundedTransportOptions, "origin" | "notion" | "authorization"> {
  syntheticOnly: true;
  origin: SyntheticOrigin;
}
export class SyntheticJsonTransport extends BoundedJsonTransport {
  constructor(options: SyntheticTransportOptions) {
    if (options.syntheticOnly !== true || !["https://canvas.invalid", "https://notion.invalid"].includes(options.origin)) throw new SyntheticTransportError("invalid");
    // Capture only admitted options: untyped callers cannot inject authorization.
    super({ origin: options.origin, notion: options.origin === "https://notion.invalid", fetch: options.fetch,
      requestBudget: options.requestBudget, timeoutMs: options.timeoutMs, maxResponseBytes: options.maxResponseBytes,
      operationTimeoutMs: options.operationTimeoutMs });
  }
}
