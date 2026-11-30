import {CANVAS_USER_AGENT} from "./canvas-user-agent.js";
/** Integration ports for a future canonical runner. Caller must already own durable
 * admission. Credentials are scoped to one bounded operation; no implicit refresh,
 * global fetch, persistence, default retries, or provider authorization is performed here. */
import { BoundedJsonTransport } from './transport-core.js';
import { assertRuntimeProfile, type RuntimeProfile } from './runtime-profile.js';
import { createConfiguredNotionClientCore } from './provider-notion-core.js';
import type { CanvasListEndpoint } from './canvas-pages.js';
export interface ProviderOperationOptions { fetch: typeof fetch; requestBudget: number; timeoutMs?: number; maxResponseBytes?: number; operationTimeoutMs: number }
const fail = (): never => { throw Error('Invalid configured provider request'); };
function bearer(token: string): () => string {
  if (typeof token !== 'string' || token.length < 1 || token.length > 8192 || /[\s\x00-\x1f\x7f]/.test(token)) fail();
  return () => `Bearer ${token}`;
}
function transport(profile: RuntimeProfile, provider: 'canvas'|'notion', token: string, options: ProviderOperationOptions, retryCanvasGet?: true) {
  assertRuntimeProfile(profile);
  if (!options || !Number.isSafeInteger(options.operationTimeoutMs) || options.operationTimeoutMs < 1) fail();
  return new BoundedJsonTransport({ origin: provider === 'canvas' ? profile.canvasOrigin : profile.notionOrigin,
    notion: provider === 'notion', userAgent: provider === 'canvas' ? CANVAS_USER_AGENT : undefined, authorization: bearer(token), fetch: options.fetch, requestBudget: options.requestBudget,
    retryCanvasGet, timeoutMs: options.timeoutMs, maxResponseBytes: options.maxResponseBytes, operationTimeoutMs: options.operationTimeoutMs });
}
function lifecycle(t: BoundedJsonTransport) {
  return { state: () => t.state(), remainingRequests: () => t.remainingRequests(), diagnostic: (includeHttpStatus?: boolean) => t.diagnostic(includeHttpStatus), assertOperationComplete: () => t.assertOperationComplete(), settleStartedRequests: () => t.settleStartedRequests(), rejectVerification: () => t.rejectProviderResponse() };
}
export function createNotionProvider(profile: RuntimeProfile, credential: { notionAccessToken: string }, options: ProviderOperationOptions) {
  const t = transport(profile, 'notion', credential.notionAccessToken, options);
  const client = createConfiguredNotionClientCore(t, {
    dataSources: Object.freeze([profile.assignmentsDsId, profile.coursesDsId]),
    databases: Object.freeze([profile.assignmentsDbId, profile.coursesDbId]),
  });
  Object.freeze(client.dataSources); Object.freeze(client.pages); Object.freeze(client.blocks.children); Object.freeze(client.blocks); Object.freeze(client);
  return Object.freeze({ profileFingerprint: profile.fingerprint, client, ...lifecycle(t) });
}
function positive(n: number): number { if (!Number.isSafeInteger(n) || n < 1) fail(); return n; }
export function createCanvasProvider(profile: RuntimeProfile, credential: { canvasAccessToken: string }, options: ProviderOperationOptions & { retryCanvasGet?: true }) {
  const t = transport(profile, 'canvas', credential.canvasAccessToken, options, options.retryCanvasGet);
  let identityMismatch = false;
  const checkIdentity = () => { if (identityMismatch) fail(); };
  const initial = (endpoint: CanvasListEndpoint): URL => {
    let path: string;
    if (endpoint.kind === 'courses') path = '/api/v1/courses';
    else if (endpoint.kind === 'assignments' || endpoint.kind === 'assignmentGroups') path = `/api/v1/courses/${positive(endpoint.courseId)}/${endpoint.kind === 'assignments' ? 'assignments' : 'assignment_groups'}`;
    else return fail();
    const u = new URL(path, profile.canvasOrigin); u.searchParams.set('per_page','100');
    if (endpoint.kind === 'courses') { const state = endpoint.enrollmentState ?? 'active'; if (!['active','invited_or_pending'].includes(state)) fail(); u.searchParams.set('enrollment_state',state); u.searchParams.set('include','term'); }
    if (endpoint.kind === 'assignments') {
      u.searchParams.set('order_by','due_at'); u.searchParams.set('include','submission'); u.searchParams.set('all_dates','true');
      if (endpoint.updatedSince !== undefined) { if (!Number.isFinite(Date.parse(endpoint.updatedSince))) fail(); u.searchParams.set('updated_since',new Date(endpoint.updatedSince).toISOString()); }
    }
    return u;
  };
  return Object.freeze({ profileFingerprint: profile.fingerprint, ...lifecycle(t),
    assertOperationComplete: () => { checkIdentity(); t.assertOperationComplete(); },
    self: async () => {
      checkIdentity();
      const result = await t.request({url: `${profile.canvasOrigin}/api/v1/users/self`, method:'GET'});
      if (!result || typeof result !== 'object' || (result as {id?:unknown}).id !== profile.canvasUserId) { identityMismatch = true; t.rejectProviderResponse(); fail(); }
      return result;
    },
    submission: (courseId: number, assignmentId: number) => { checkIdentity(); return t.request({url: `${profile.canvasOrigin}/api/v1/courses/${positive(courseId)}/assignments/${positive(assignmentId)}/submissions/${profile.canvasUserId}?include=visibility`, method:'GET'}); },
    page: (endpoint: CanvasListEndpoint, nextUrl?: string) => {
      checkIdentity();
      const first = initial(endpoint); let u = first;
      if (nextUrl !== undefined) {
        try { u = new URL(nextUrl, first); } catch { return fail(); }
        if (u.origin !== first.origin || u.pathname !== first.pathname || u.username || u.password || u.hash || u.href.length > 4096) fail();
        const keys = [...u.searchParams.keys()]; if (new Set(keys).size !== keys.length) fail();
        for (const [k,v] of first.searchParams) if (u.searchParams.get(k) !== v) fail();
        for (const [k,v] of u.searchParams) if (!first.searchParams.has(k) && !(k === 'page' && v.length > 0 && v.length <= 1024)) fail();
      }
      return t.requestDetailed({url:u.href,method:'GET'});
    },
  });
}
