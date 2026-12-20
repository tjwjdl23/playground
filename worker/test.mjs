import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { allowedOrigin, verify, requestReview } from './review.mjs';
import { notes, terms } from './fixtures.mjs';

test('실제 예시 원문과 근거가 불일치하면 무시',async()=>{
  assert.throws(()=>verify(notes.a,terms,[['Hypertension','COPD']]));
  assert.throws(()=>verify(notes.a,terms,[['Not a condition','HTN']]));
  assert.deepEqual(verify(notes.a,terms,[['Hypertension','HTN'],['Hypertension','HTN on med']]),[[0,'HTN']]);
  await assert.rejects(requestReview('',notes.a,terms));
  await assert.rejects(requestReview('test',notes.a,terms,async()=>Response.json({choices:[{finish_reason:'length'}]})));
  await assert.rejects(requestReview('test',notes.a,terms,async()=>Response.json({choices:[{finish_reason:'stop',message:{content:'incorrect'}}]})));
});
function runtime(key,service) {
  return new Miniflare({
    compatibilityDate:'2026-04-01',modules:true,scriptPath:'worker.mjs',
    bindings:{QWEN_API_KEY:key},
    durableObjects:{REVIEWS:{className:'Reviews',useSQLite:true}},
    outboundService:service
  });
}
const ask=(mf,path='a',extra={})=>mf.dispatchFetch('https://demo.invalid/api/review/'+path,{method:'POST',headers:{Origin:allowedOrigin},...extra});
test('시연 데이터 외 입력 거부, 키 없을 때 차단',async()=>{
  const mf=runtime('',()=>{throw Error('unexpected')});
  try{
    assert.equal((await ask(mf)).status,503);
    assert.equal((await ask(mf,'a',{method:'OPTIONS'})).status,204);
    assert.equal((await ask(mf,'a',{method:'GET'})).status,405);
    assert.equal((await ask(mf,'b',{headers:{Origin:'https://unknown.invalid'}})).status,403);
    assert.equal((await ask(mf,'f')).status,404);
    assert.equal((await ask(mf,'a?untrusted=1')).status,404);
    assert.equal((await ask(mf,'a',{body:'opaque'})).status,400);
  } finally {await mf.dispose()}
});
test('5개 예시, 동시 호출 병합 및 결과 재사용, 호출 한도',async()=>{
  const calls=[];
  const mf=runtime('fake-for-unit-tests',async req=>{
    const data=await req.json();
    calls.push({url:req.url,auth:req.headers.get('Authorization'),data});
    const note=data.messages[1].content;
    if(note===notes.e) return new Response(null,{status:429});
    const matches=terms.filter(t=>note.includes(t[2])).map(t=>[t[0],t[2]]);
    await new Promise(resolve=>setTimeout(resolve,50));
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({matches})}}]});
  });
  try{
    const a=await Promise.all(Array.from({length:7},()=>ask(mf)));
    const res=await a[0].json();
    assert.equal(a[0].status,200,JSON.stringify(res));
    assert.ok(res.matches.length && res.code==='a');
    assert.equal(a[0].headers.get('Access-Control-Allow-Origin'),allowedOrigin);
    for (const r of a.slice(1)) assert.equal(r.status,200);
    assert.equal((await (await ask(mf)).json()).cached,true);
    assert.equal(calls.length,1);
    for (const c of 'bcd') assert.equal((await ask(mf,c)).status,200);
    assert.equal((await ask(mf,'e')).status,503);
    assert.equal((await (await ask(mf,'e')).json()).error,'wait');
    assert.equal(calls.length,5);
    for (const [i,{auth,url,data}] of calls.entries()){
      assert.equal(auth,'Bearer fake-for-unit-tests');
      assert.equal(url,'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
      assert.equal(data.model,'qwen3.5-flash');assert.equal(data.enable_thinking,false);
      assert.equal(data.messages[1].content,notes['abcde'[i]]);
      assert.doesNotMatch(JSON.stringify(data),/환자|[0-9]{8}/);
    }
    // Simulate elapsed cooldown without waiting for real time.
    const copy=readFileSync('worker.mjs','utf8').replace('now-row.updated<30000','now-row.updated<0');
    const fail=new Miniflare({compatibilityDate:'2026-04-01',modules:true,script:copy,scriptPath:'worker.mjs',
      bindings:{QWEN_API_KEY:'test'},durableObjects:{REVIEWS:{className:'Reviews',useSQLite:true}},
      outboundService:()=>new Response(null,{status:500})});
    try {
      for(let i=0;i<3;i++)assert.equal((await ask(fail)).status,503);
      assert.equal((await ask(fail)).status,429);
    } finally{await fail.dispose()}
  } finally {await mf.dispose()}
});
test('상태 확인에는 키나 모델 호출이 필요 없고 키가 노출되지 않는다',async()=>{
  for (const key of ['','test-placeholder']) {
    let calls=0;
    const mf=runtime(key,()=>{calls++;throw Error('unexpected')});
    try {
      const res=await mf.dispatchFetch('https://demo.invalid/api/status',{headers:{Origin:allowedOrigin}});
      assert.equal(res.headers.get('Access-Control-Allow-Origin'),allowedOrigin);
      const other=await mf.dispatchFetch('https://demo.invalid/api/status',{headers:{Origin:'https://unknown.invalid'}});
      assert.equal(other.headers.get('Access-Control-Allow-Origin'),null);
      assert.equal(res.status,200);
      assert.deepEqual(await res.json(),{app:'preop-copilot',model:'qwen3.5-flash',configured:Boolean(key)});
      assert.equal(calls,0);
    } finally {await mf.dispose()}
  }
});
