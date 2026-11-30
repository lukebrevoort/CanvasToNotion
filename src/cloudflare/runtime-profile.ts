/** Trusted deployment configuration only. Never construct this from a request body.
 * No secrets are part of the profile, fingerprint, or persisted binding. */
export const NOTION_API_VERSION = '2025-09-03' as const;
export interface DeploymentConfiguration {
  deploymentId: string;
  canvasOrigin: string;
  canvasUserId: number;
  assignmentsDbId: string; assignmentsDsId: string;
  coursesDbId: string; coursesDsId: string;
}
export interface RuntimeProfile extends Readonly<DeploymentConfiguration> {
  readonly schemaVersion: 1;
  readonly notionOrigin: 'https://api.notion.com';
  readonly notionVersion: typeof NOTION_API_VERSION;
  readonly fingerprint: string;
}
const admitted = new WeakSet<object>();
const fail = (): never => { throw Error('Invalid deployment profile'); };
export function notionId(input: unknown): string {
  if (typeof input !== 'string' || !/^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/.test(input)) return fail();
  const s = input.replaceAll('-', '').toLowerCase();
  return `${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20)}`;
}
export async function createRuntimeProfile(input: DeploymentConfiguration): Promise<RuntimeProfile> {
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) fail();
  const keys = ['deploymentId','canvasOrigin','canvasUserId','assignmentsDbId','assignmentsDsId','coursesDbId','coursesDsId'];
  if (Reflect.ownKeys(input).length !== keys.length || keys.some(k => !Object.hasOwn(input,k)) || Object.values(Object.getOwnPropertyDescriptors(input)).some(d => !d.enumerable || !Object.hasOwn(d,'value'))) fail();
  if (typeof input.deploymentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(input.deploymentId) || !Number.isSafeInteger(input.canvasUserId) || input.canvasUserId < 1) fail();
  let origin: URL; try { origin = new URL(input.canvasOrigin); } catch { return fail(); }
  if (origin.protocol !== 'https:' || origin.origin !== input.canvasOrigin || origin.username || origin.password || origin.port || !origin.hostname.includes('.') || /(?:^|\.)(?:localhost|invalid|local)$/.test(origin.hostname) || /^[\d.]+$/.test(origin.hostname) || origin.hostname.includes(':')) fail();
  const value = { schemaVersion: 1 as const, deploymentId: input.deploymentId, canvasOrigin: origin.origin, canvasUserId: input.canvasUserId,
    notionOrigin: 'https://api.notion.com' as const, notionVersion: NOTION_API_VERSION,
    assignmentsDbId: notionId(input.assignmentsDbId), assignmentsDsId: notionId(input.assignmentsDsId), coursesDbId: notionId(input.coursesDbId), coursesDsId: notionId(input.coursesDsId) };
  if (value.assignmentsDbId === value.coursesDbId || value.assignmentsDsId === value.coursesDsId) fail();
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  const fingerprint = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
  const profile = Object.freeze({ ...value, fingerprint }); admitted.add(profile); return profile;
}
export function assertRuntimeProfile(profile: RuntimeProfile, persistedFingerprint?: string): void {
  if (!admitted.has(profile) || persistedFingerprint !== undefined && persistedFingerprint !== profile.fingerprint) fail();
}
