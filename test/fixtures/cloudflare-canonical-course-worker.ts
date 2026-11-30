/** Offline-only course prerequisite integration in actual workerd. */
import { SyntheticCanonicalCourseProjector, planCanonicalCourseProjection } from '../../src/cloudflare/canonical-course-project.js';
import { SyntheticCanonicalCycle } from '../../src/cloudflare/canonical-cycle.js';
import { createDurableSqlDatabase } from '../../src/cloudflare/canonical-sql.js';
import { CompactSyntheticJournal, compactTriggerId } from '../../src/cloudflare/compact-journal.js';
import { DurableSqlCompactStorage } from '../../src/cloudflare/compact-sqlite-storage.js';
import { SyntheticAuthStateAdapter, createSyntheticAesGcmCipher, type SyntheticAuthStateRecord } from '../../src/cloudflare/auth-state.js';
import { SyntheticSqlPort } from './synthetic-sql-port.js';
import { SyntheticJsonTransport } from '../../src/cloudflare/transport.js';
import type { DurableSqlStorage } from '../../src/cloudflare/sqlite-storage.js';
const binding = { accountId: 'SYNTHETIC_account', sourceId: 'SYNTHETIC_canvas', destinationId: 'SYNTHETIC_notion' };
const destinations = { assignmentsDbId: 'SYNTHETIC_assignments_db', assignmentsDsId: 'SYNTHETIC_assignments_ds', coursesDbId: 'SYNTHETIC_courses_db', coursesDsId: 'SYNTHETIC_courses_ds' };
const deps = { now: () => '2026-11-04T02:00:00.000Z', randomUUID: () => crypto.randomUUID() };
const COURSE = 990000001;
export class SyntheticCanonicalCourseObject {
  private db; private journal; private authPromise?: Promise<SyntheticAuthStateAdapter>;
  constructor(private state: { storage: DurableSqlStorage }) { this.db = createDurableSqlDatabase(state.storage); this.journal = new CompactSyntheticJournal(new DurableSqlCompactStorage(state.storage)); }
  private auth() { return this.authPromise ??= (async () => { const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(19), 'AES-GCM', false, ['encrypt', 'decrypt']); return new SyntheticAuthStateAdapter({ scope: { ...binding, syntheticOnly: true }, storage: new SyntheticSqlPort<SyntheticAuthStateRecord>(this.state.storage), cipher: createSyntheticAesGcmCipher(key) }); })(); }
  private provider(): any { return JSON.parse((this.db.prepare('SELECT document FROM dummy_course_provider WHERE slot=1').get() as { document: string }).document); }
  private async put(value: unknown) { this.db.prepare('INSERT INTO dummy_course_provider VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET document=excluded.document').run(JSON.stringify(value)); await this.state.storage.sync(); }
  async fetch(request: Request) {
    const body = await request.json() as any;
    try {
      if (body.action === 'initialize') {
        const source = new SyntheticCanonicalCycle(this.state.storage, deps);
        let cycle = await source.initialize({ syntheticOnly: true, cycleId: 'SYNTHETIC_cycle', full: false });
        while (cycle.phase !== 'source_complete') cycle = await source.step({ cycleId: cycle.cycleId, revision: cycle.revision }, new SyntheticJsonTransport({ syntheticOnly: true, origin: 'https://canvas.invalid', requestBudget: 1, fetch: async input => {
          const path = new URL(String(input)).pathname;
          return Response.json(path.endsWith('/users/self') ? { id: 990000005 } : path.endsWith('/courses') ? (body.empty ? [] : [COURSE, COURSE + 1]).map(id => ({ id, name: 'dummy-course', course_code: 'dummy-code', time_zone: 'UTC' })) : []);
        } }));
        if (!body.empty) { this.db.prepare('INSERT INTO assignments(canvas_id, course_id, name, first_seen_at, last_seen_at) VALUES(?,?,?,?,?)').run(990000020, COURSE, 'dummy-pending-assignment', deps.now(), deps.now());
        this.db.prepare('INSERT INTO pending_assignment_projections VALUES(?,?,?,?,?)').run(990000020, '11111111-2222-4333-8444-555555555555', 0, '["sub_score"]', 0); }
        this.db.exec('CREATE TABLE dummy_course_provider(slot INTEGER PRIMARY KEY, document TEXT NOT NULL)');
        await this.put({ calls: [], pages: body.mode === 'create' || body.mode === 'lost-create' ? {} : Object.fromEntries([COURSE, COURSE + 1].map(id => [`SYNTHETIC_course_page_${id}`, { properties: { CourseID: { number: id }, User: { rich_text: [{ text: { content: 'USER SENTINEL' } }] } } }])) });
        await this.journal.initialize(binding); await (await this.auth()).initialize({ accessToken: 'dummy-access', refreshToken: 'dummy-refresh', expiresAt: Date.now() + 600000 });
        return Response.json({ cycle });
      }
      const owner = new SyntheticCanonicalCourseProjector(this.state.storage);
      if (body.action === 'inspect') return Response.json({ provider: this.provider(), projection: await owner.inspect(), journal: await this.journal.inspect(), runs: this.db.prepare('SELECT * FROM sync_runs').all(), pending: this.db.prepare('SELECT * FROM pending_assignment_projections').all() });
      if (body.action === 'seal') {
        const sealer = body.rollback ? new SyntheticCanonicalCourseProjector({ sql: this.state.storage.sql, sync: () => this.state.storage.sync(), transactionSync: callback => this.state.storage.transactionSync(() => { const result = callback(); if (this.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_course_artifact_v1'").get()) throw Error('Dummy artifact rollback'); return result; }) }) : owner;
        return Response.json(await sealer.sealMappings(this.journal, 'SYNTHETIC_course_artifact'));
      }
      if (body.action === 'rehydrate') { const mappings = await owner.rehydrateMappings(body.reference); owner.assertMappingArtifact(mappings, body.reference); owner.assertMappings(mappings); let forgedRejected = false; try { owner.assertMappingArtifact(structuredClone(mappings), body.reference); } catch { forgedRejected = true; } return Response.json({ mappings, forgedRejected }); }
      if (body.action === 'tamper-artifact') { const row = this.db.prepare('SELECT document FROM synthetic_canonical_course_artifact_v1 WHERE slot=1').get() as { document: string }; const changed = JSON.parse(row.document); changed.mappings[0].coursePageId = 'SYNTHETIC_forged'; this.db.prepare('UPDATE synthetic_canonical_course_artifact_v1 SET document=? WHERE slot=1').run(JSON.stringify(changed)); await this.state.storage.sync(); return Response.json({ done: true }); }
      if (body.action === 'change-course') { this.db.prepare('UPDATE courses SET name=? WHERE canvas_id=?').run('dummy-stale', COURSE); await this.state.storage.sync(); return Response.json({ done: true }); }
      if (body.action === 'advance') { const before = await this.journal.inspect(); const handle = await this.journal.admit({ ...binding, expectedGeneration: before.generation, triggerId: compactTriggerId(before.generation), plan: [] }); return Response.json(await this.journal.finish(handle)); }
      if (body.action === 'verify') {
        const mappings = await owner.verifyMappings(this.journal); owner.assertMappings(mappings);
        let forgedRejected = false; try { owner.assertMappings(structuredClone(mappings)); } catch { forgedRejected = true; }
        return Response.json({ mappings, forgedRejected });
      }
      if (body.action === 'tamper') {
        const row = this.db.prepare('SELECT document FROM synthetic_canonical_course_projection_v1 WHERE slot=1').get() as { document: string };
        const changed = JSON.parse(row.document); changed.mappings[0].coursePageId = 'SYNTHETIC_forged';
        this.db.prepare('UPDATE synthetic_canonical_course_projection_v1 SET document=? WHERE slot=1').run(JSON.stringify(changed)); await this.state.storage.sync(); return Response.json({ done: true });
      }
      const source = JSON.parse((this.db.prepare('SELECT document FROM synthetic_canonical_cycle_v1 WHERE slot=1').get() as { document: string }).document);
      const plan = await planCanonicalCourseProjection(this.state.storage, { mode: 'dummy', cycle: { cycleId: source.cycleId, revision: source.revision, runId: source.runId }, binding, destinations, courseId: body.courseId ?? COURSE, courseLabel: body.mode === 'wrong-label' ? 'dummy-wrong' : 'dummy-code', domain: 'dummy.invalid' });
      const old = await owner.inspect(); const journal = await this.journal.inspect();
      const handle = await this.journal.admit({ ...binding, expectedGeneration: journal.generation, triggerId: compactTriggerId(journal.generation), plan: [{ kind: plan.kind, targetId: plan.targetId, requestDigest: plan.requestDigest }] });
      const provider = this.provider();
      const storage: DurableSqlStorage = { sql: this.state.storage.sql, sync: async () => { await this.state.storage.sync(); if (body.mode === 'sync-failure') { const row = this.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_course_projection_v1'").get(); if (row) { const evidence = JSON.parse((this.db.prepare('SELECT document FROM synthetic_canonical_course_projection_v1 WHERE slot=1').get() as { document: string }).document); if (evidence.mappings.length) throw Error('Dummy unresolved mapping durability'); } } }, transactionSync: callback => this.state.storage.transactionSync(() => {
        const value = callback();
        if (body.mode === 'rollback') {
          const row = this.db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_canonical_course_projection_v1'").get();
          if (row) { const state = JSON.parse((this.db.prepare('SELECT document FROM synthetic_canonical_course_projection_v1 WHERE slot=1').get() as { document: string }).document); if (state.mappings.length) throw Error('Dummy mapping rollback'); }
        }
        return value;
      }) };
      const runner = new SyntheticCanonicalCourseProjector(storage);
      const result = await runner.run({ plan, handle, journal: this.journal, auth: await this.auth(), authGeneration: 0, ...(old?.terminal ? { previousTerminal: old.terminal } : {}), nowMs: () => Date.now(), minValidityMs: 15000, operationTimeoutMs: body.mode === 'deadline' ? 30 : 10000, requestBudget: body.mode === 'budget' ? 1 : 50, timeoutMs: body.mode === 'unsettled' ? 30 : 1000, maxResponseBytes: 65536,
        fetch: async (input, init) => {
          const url = new URL(String(input)); if (url.origin !== 'https://notion.invalid' || init?.redirect !== 'manual' || init.credentials !== 'omit' || new Headers(init.headers).has('Authorization')) throw Error('HTTP fence');
          const payload = init?.body ? JSON.parse(String(init.body)) : null; const method = init?.method ?? 'GET'; provider.calls.push({ path: url.pathname, method, body: payload });
          let result: any;
          if (url.pathname.includes('/data_sources/')) {
            const matches = Object.entries(provider.pages).filter(([, p]: any) => p.properties.CourseID.number === payload.filter.number.equals).map(([id]) => ({ id }));
            if (body.mode === 'ambiguous') matches.push({ id: 'SYNTHETIC_duplicate' });
            result = { results: matches, has_more: false, next_cursor: null };
          } else {
            const id = url.pathname === '/v1/pages' ? `SYNTHETIC_course_page_${payload.properties.CourseID.number}` : url.pathname.split('/').at(-1)!;
            provider.pages[id] ??= { properties: {} }; Object.assign(provider.pages[id].properties, payload.properties); result = { id, ...provider.pages[id] };
            if (body.mode === 'stale') this.db.prepare('UPDATE courses SET name=? WHERE canvas_id=?').run('dummy-changed', plan.courseId);
            await this.put(provider);
            if (body.mode === 'lost' || body.mode === 'lost-create') throw Error('Dummy committed response loss');
            if (body.mode === 'unsettled') return await new Promise<Response>(() => {});
          }
          await this.put(provider); return Response.json(result);
        },
        verifyResult: async (p, pageId) => { if (body.mode === 'deadline') await new Promise(resolve => setTimeout(resolve, 50)); return body.mode !== 'readback' && provider.pages[pageId]?.properties.CourseID.number === p.courseId && provider.pages[pageId]?.properties.Name.title[0].text.content === p.row.name; },
      });
      return Response.json(result);
    } catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 409 }); }
  }
}
export default { fetch(request: Request, env: { COURSE: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }) { return env.COURSE.get(env.COURSE.idFromName(new URL(request.url).pathname)).fetch(request); } };
