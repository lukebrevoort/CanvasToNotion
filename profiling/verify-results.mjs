// Verify independently recomputed totals and exact synthetic state equality.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const read=async name=>JSON.parse(await fs.readFile(`profiling/results/${name}.json`,'utf8'));
const baseline=await read('calibrated-baseline'),candidate=await read('calibrated-schema_pragma');
const cases=['first','steady','steady2'];
for(const label of cases){
 const a=baseline[label],b=candidate[label];
 for(const result of [a,b])for(const field of ['canonicalDigest','providerDigest','stateDigest'])assert.match(result[field],/^[a-f0-9]{64}$/,`${label} valid ${field}`);
 for(const field of ['canonicalDigest','providerDigest','stateDigest','sqlRowsWritten','simulatedAlarmWrites','steps','subrequests','pending','idleAfterCompletionMs','historicalRun43Unchanged','retainedMarkerCount'])assert.equal(a[field],b[field],`${label} ${field}`);
 assert.equal(a.idleAfterCompletionMs,3600000,`${label} 60-minute post-completion idle`);
 assert.equal(a.historicalRun43Unchanged,true,`${label} historical audit row unchanged`);
 assert.equal(a.retainedMarkerCount,label==='first'?0:16,`${label} legacy markers preserved`);
 assert.equal(a.pending,0);assert.equal(a.complete,true);assert.equal(b.complete,true);
 for(const result of [a,b])for(const breakdown of ['byQuery','byStage'])for(const [total,part]of [['sqlRowsRead','rowsRead'],['sqlRowsWritten','rowsWritten']])assert.equal(result[breakdown].reduce((sum,row)=>sum+row[part],0),result[total],`${label} ${breakdown} ${total}`);
 assert.ok(b.sqlRowsRead<a.sqlRowsRead);
}
assert.equal(baseline.sourceCommit,'3bbd1f8cde0cf3184bd67994ebdab46fd19492d3');assert.equal(candidate.sourceCommit,baseline.sourceCommit);
const safety=await read('safety-check');assert.equal(safety.passed,true);assert.equal(safety.cases.length,10);
console.log(JSON.stringify({verified:true,sourceCommit:baseline.sourceCommit,cycles:3,exactDigestPairs:9,safetyCases:10,sixtyMinutePostCompletionIdle:true,historicalRun43Preserved:true,legacyMarkersPreserved:16,steadyReadsBefore:baseline.steady2.sqlRowsRead,steadyReadsAfter:candidate.steady2.sqlRowsRead,readReductionPercent:100*(1-candidate.steady2.sqlRowsRead/baseline.steady2.sqlRowsRead)},null,2));
