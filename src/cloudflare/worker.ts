/** Inert deployment scaffold. No provider bindings, bootstrap, RPC, or enabled alarm
 * driver. The tested DummyWakeDriver is deliberately NOT wired into this class:
 * canonical stage composition and real receipt verification remain separate gates.
 */
export class CanvasSyncObject {
  async fetch(): Promise<Response> { return new Response('Not found', { status: 404 }); }
  async alarm(): Promise<void> { /* Disabled, including previously queued deliveries. */ }
}
export default {
  async fetch(): Promise<Response> { return new Response('Not found', { status: 404 }); },
  async scheduled(): Promise<void> { /* Deliberately disabled. */ },
};
