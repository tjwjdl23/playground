import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { allowedOrigin, verify, requestReview, checkConnection, endpointType } from './review.mjs';
import { notes, terms } from './fixtures.mjs';

test('실제 예시 원문과 근거가 불일치하면 무시',async()=>{
  assert.throws(()=>verify(notes.a,terms,[['Hypertension','COPD']]));
  assert.throws(()=>verify(notes.a,terms,[['Not a condition','HTN']]));
  assert.deepEqual(verify(notes.a,terms,[['Hypertension','HTN'],['Hypertension','HTN on med']]),[[0,'HTN']]);
  await assert.rejects(requestReview('',notes.a,terms));
  await assert.rejects(requestReview('test',notes.a,terms,async()=>Response.json({choices:[{finish_reason:'length'}]})));
  await assert.rejects(requestReview('test',notes.a,terms,async()=>Response.json({choices:[{finish_reason:'stop',message:{content:'incorrect'}}]})));
});
function runtime(key,service,workspace) {
  return new Miniflare({
    compatibilityDate:'2026-04-01',modules:true,scriptPath:'worker.mjs',
    bindings:{QWEN_API_KEY:key,...(workspace?{QWEN_WORKSPACE_ID:workspace}:{})},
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
    const rate=await ask(mf,'e');
    assert.equal(rate.status,429);
    assert.equal((await rate.json()).error,'rate');
    const second=await ask(mf,'e');
    const wait=await second.json();
    assert.equal(wait.error,'wait');
    assert.equal(wait.cause,'rate');
    assert.equal(wait.remaining,2);
    assert.ok(wait.retryAfter>0 && wait.retryAfter<=30);
    assert.equal(second.headers.get('Retry-After'),String(wait.retryAfter));
    const history=await (await mf.dispatchFetch('https://demo.invalid/api/status/e')).json();
    assert.equal(history.cause,'rate');
    assert.equal(history.state,'failed');
    assert.equal(history.remaining,2);
    const done=await (await mf.dispatchFetch('https://demo.invalid/api/status/a')).json();
    assert.equal(done.state,'cached');
    assert.ok(!Object.hasOwn(done,'result'));
    const summary=await (await mf.dispatchFetch('https://demo.invalid/api/status/demo')).text();
    assert.match(summary,/싱가포르 공용/);
    assert.match(summary,/김환자  재사용 가능/);
    assert.match(summary,/유환자  2회 남음 · 이전 시도 실패 \(rate\)/);
    assert.doesNotMatch(summary,/fake-for-unit-tests|HTN|COPD/);
    assert.equal(calls.length,5);
    for (const [i,{auth,url,data}] of calls.entries()){
      assert.equal(auth,'Bearer fake-for-unit-tests');
      assert.equal(url,'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
      assert.equal(data.model,'qwen3.5-flash');assert.equal(data.enable_thinking,false);
      assert.equal(data.messages[1].content,notes['abcde'[i]]);
      assert.doesNotMatch(JSON.stringify(data),/환자|[0-9]{8}/);
    }
    // Simulate elapsed cooldown without waiting for real time.
    const copy=readFileSync('worker.mjs','utf8').replace('const COOLDOWN_MS=30000','const COOLDOWN_MS=0');
    const fail=new Miniflare({compatibilityDate:'2026-04-01',modules:true,script:copy,scriptPath:'worker.mjs',
      bindings:{QWEN_API_KEY:'test'},durableObjects:{REVIEWS:{className:'Reviews',useSQLite:true}},
      outboundService:()=>new Response(null,{status:500})});
    try {
      for(let i=0;i<3;i++)assert.equal((await ask(fail)).status,503);
      const exhausted=await ask(fail);
      assert.equal(exhausted.status,429);
      assert.deepEqual(await exhausted.json(),{error:'limit',cause:'provider',remaining:0});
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

test('오류 응답은 고정된 분류만 반환하고 원문과 키를 포함하지 않는다',async()=>{
  for(const [status,code,kind] of [
    [400,'InvalidParameter','request'], [401,'invalid_api_key','auth'],
    [403,'Model.AccessDenied','model_permission'], [403,'AccessDenied','permission'], [403,'Arrearage','billing'],
    [403,'AllocationQuota.FreeTierOnly','quota'], [404,'model_not_found','model'],
    [429,'Throttling','rate'], [429,'BudgetLimitExceeded','billing'], [500,'InternalError','provider']
  ]){
    await assert.rejects(requestReview('test-credential',notes.a,terms,async()=>Response.json(
      {error:{code,message:'sk-private-value'}},{status,headers:{'Retry-After':'45'}})),
      e=>e.kind===kind && e.message===kind && e.retrySeconds===45);
  }
  await assert.rejects(requestReview('demo',notes.a,terms,async()=>{throw new DOMException('expired','TimeoutError')}),e=>e.kind==='timeout');
  await assert.rejects(requestReview('demo',notes.a,terms,async()=>{throw Error('failed')}),e=>e.kind==='network');
});
test('형식이 달라도 원문과 표준 용어를 검증하고 실제 입력에 없는 근거는 폐기한다',async()=>{
  const answer=content=>async()=>Response.json({choices:[{finish_reason:'stop',message:{content}}]});
  const content='```json\n'+JSON.stringify({matches:[{label:'hypertension',evidence:'htn'},['Amlodipine','Amlodipine 99 mg'],['Unruptured cerebral aneurysm','Unruptured cerebral aneurysm']]})+'\n```';
  assert.deepEqual(await requestReview('test',notes.a,terms,answer(content)),[[0,'HTN'],[1,'Unruptured cerebral aneurysm']]);
  assert.deepEqual(verify(notes.e,terms,[['Aspirin','Aspirin']]),[[terms.findIndex(t=>t[0]==='Aspirin'),'Aspirin']]);
  await assert.rejects(requestReview('test',notes.a,terms,answer('{"matches":[["Hypertension","Made up"]]}')),e=>e.kind==='evidence');
  await assert.rejects(requestReview('test',notes.a,terms,answer('not json')),e=>e.kind==='format');
});
test('상태 조회는 모델을 호출하지 않고 재시도 중에도 인증 오류와 대기 시간을 보존한다',async()=>{
  let count=0;
  const mf=runtime('test-credential',async()=>{
    count++;
    return Response.json({error:{code:'invalid_api_key',message:'sk-private-value'}},{status:401});
  });
  try{
    const check=()=>mf.dispatchFetch('https://demo.invalid/api/status/a');
    assert.equal((await (await check()).json()).state,'unused');
    assert.equal(count,0);
    const first=await (await ask(mf)).json();
    assert.equal(first.error,'auth');
    assert.equal(first.remaining,2);
    const again=await (await ask(mf)).json();
    assert.equal(again.error,'wait');
    assert.equal(again.cause,'auth');
    assert.equal(again.remaining,2);
    const status=await (await check()).json();
    assert.equal(status.cause,'auth');
    assert.equal(status.configured,true);
    assert.equal(count,1);
    assert.doesNotMatch(JSON.stringify([first,again,status]),/sk-private-value|test-credential|HTN/);
  }finally{await mf.dispose()}
});

test('연결 점검은 모델 목록만 조회하고 호출 횟수와 응답 원문을 보호한다',async()=>{
  let calls=0;
  const mf=runtime('test-key',async req=>{
    calls++;
    assert.equal(req.method,'GET');
    assert.equal(req.url,'https://dashscope-intl.aliyuncs.com/api/v1/models?page_no=1&page_size=1');
    assert.equal(req.headers.get('Authorization'),'Bearer test-key');
    assert.equal(req.body,null);
    return Response.json({output:{models:[{id:'private-model'}]}});
  });
  try{
    const url='https://demo.invalid/api/connection';
    const check=async()=> (await mf.dispatchFetch(url)).json();
    assert.equal((await mf.dispatchFetch(url+'?url=x')).status,404);
    assert.equal((await mf.dispatchFetch(url,{method:'POST'})).status,404);
    assert.equal(calls,0);
    const outcomes=await Promise.all([check(),check(),check()]);
    for (const result of [...outcomes,await check()]) assert.deepEqual(result,{modelList:'ok',cause:null});
    assert.equal(calls,1);
    assert.equal((await (await mf.dispatchFetch('https://demo.invalid/api/status/a')).json()).remaining,3);
  }finally{await mf.dispose()}
});
test('정해진 싱가포르 주소에만 연결하고 403 오류 원문을 표시하지 않는다',async()=>{
  const reject=message=>async()=>Response.json({error:{code:'AccessDenied',message:message+' private-key'}},{status:403});
  for(const [message,cause] of [['IP not allowed','ip'],['service not activated','activation'],['invalid workspace','workspace'],['account suspended','account'],['insufficient balance','billing'],['access to this model is forbidden','model_permission']]){
    assert.deepEqual(await checkConnection('test',undefined,reject(message)),{cause});
  }
  assert.deepEqual(await checkConnection('sk-ws-test','',reject('denied')),{cause:'permission',checkWorkspace:true});
  let calls=0;
  const probe=async (url,options)=>{calls++;assert.equal(options.redirect,'manual');assert.equal(url,'https://ws-sample.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models');return Response.json({data:[]})};
  assert.deepEqual(await checkConnection('test','ws-sample',probe),{cause:null});
  for(const id of ['ws-sample.invalid','ws-sample/path','ws-sample@other.test','ws-test:83'])
    assert.deepEqual(await checkConnection('test',id,probe),{cause:'workspace'});
  assert.deepEqual(await checkConnection('sk-sp-example',undefined,probe),{cause:'plan'});
  assert.equal(calls,1);
});

test('시연 현황은 실제 설정 유형과 횟수만 읽고 외부 호출이나 키 노출이 없다',async()=>{
  assert.equal(endpointType('',''),'disabled');
  assert.equal(endpointType('test','invalid.host'),'invalid');
  let calls=0;
  const mf=runtime('test-nonpublic',async()=>{calls++;throw Error('unexpected')},'ws-notpublic');
  const url='https://demo.invalid/api/status/demo';
  try{
    const res=await mf.dispatchFetch(url);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    const summary=await res.text();
    assert.match(summary,/싱가포르 전용 \(workspace\)/);
    assert.equal(summary.match(/3회 남음 · 미사용/g).length,5);
    assert.doesNotMatch(summary,/notpublic|nonpublic|aliyuncs|HTN/);
    assert.equal((await mf.dispatchFetch(url,{method:'POST'})).status,404);
    assert.equal((await mf.dispatchFetch(url+'?x=1')).status,404);
    assert.equal(calls,0);
  }finally{await mf.dispose()}
});
