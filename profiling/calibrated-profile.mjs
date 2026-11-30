import {build} from 'esbuild';import {Miniflare} from 'miniflare';import fs from 'node:fs/promises';
await fs.mkdir('profiling/results',{recursive:true});
const bundle=await build({entryPoints:['test/fixtures/schema-read-profile-worker.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']});
for(const variant of process.argv.slice(2).length?process.argv.slice(2):['baseline','schema_pragma']){
 const mf=new Miniflare({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-07-01',host:'127.0.0.1',port:0,outboundService:()=>{throw Error('No outbound network allowed');},durableObjects:{TEST:{className:'SqlProfileFixture',useSQLite:true}}});
 try{const call=async(p)=>{const r=await mf.dispatchFetch('http://fixture'+p);const j=await r.json();if(!r.ok)throw Error(JSON.stringify(j));return j;};const initialized=await call(`/initialize?variant=${variant}&extras=6&indexes=4`);const first=await call('/cycle');await call('/seed-retained');const steady=await call('/cycle');const steady2=await call('/cycle');
  const result={sourceCommit:'3bbd1f8cde0cf3184bd67994ebdab46fd19492d3',initialized,first,steady,steady2};await fs.writeFile(`profiling/results/calibrated-${variant}.json`,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({variant,initialized,...Object.fromEntries(['first','steady','steady2'].map(k=>[k,{reads:result[k].sqlRowsRead,writes:result[k].sqlRowsWritten,alarmWrites:result[k].simulatedAlarmWrites,steps:result[k].steps,subrequests:result[k].subrequests,runs:result[k].runs,pending:result[k].pending}]))}));
 }finally{await mf.dispose();}
}
