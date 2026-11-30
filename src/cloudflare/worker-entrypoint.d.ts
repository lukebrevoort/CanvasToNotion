/** Narrow platform declaration avoids mixing Cloudflare's global fetch types
 * into the Node test suite. Runtime implementation comes from workerd. */
declare module 'cloudflare:workers' {
 export abstract class WorkerEntrypoint<Env> {
  protected env:Env;
  constructor(ctx:unknown,env:Env);
 }
}
