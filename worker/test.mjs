import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { allowedOrigin, verify, requestReview, checkConnection } from './review.mjs';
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
    bindings:{GPT_API_KEY:key,QWEN_API_KEY:'old-key-must-never-be-used'},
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
test('5개 예시, 동시 호출 병합, 새 분석은 횟수 제한 없이 실행',async()=>{
  const calls=[];
  const mf=runtime('fake-for-unit-tests',async req=>{
    const data=await req.json();
    calls.push({url:req.url,auth:req.headers.get('Authorization'),data});
    const note=data.messages[1].content;
    if(note===notes.e) return new Response(null,{status:429});
    const matches=terms.filter(t=>note.includes(t[2])).map(t=>({label:t[0],quote:t[2]}));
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
    assert.equal(calls.length,1);
    for (const c of 'bcd') assert.equal((await ask(mf,c)).status,200);
    const rate=await ask(mf,'e');
    assert.equal(rate.status,429);
    assert.equal((await rate.json()).error,'rate');
    const second=await ask(mf,'e');
    const wait=await second.json();
    assert.equal(wait.error,'wait');
    assert.equal(wait.cause,'rate');
    assert.ok(!Object.hasOwn(wait,'remaining'));
    assert.ok(wait.retryAfter>0 && wait.retryAfter<=30);
    assert.equal(second.headers.get('Retry-After'),String(wait.retryAfter));
    const history=await (await mf.dispatchFetch('https://demo.invalid/api/status/e')).json();
    assert.equal(history.cause,'rate');
    assert.equal(history.state,'failed');
    const done=await (await mf.dispatchFetch('https://demo.invalid/api/status/a')).json();
    assert.equal(done.state,'completed');
    assert.ok(!Object.hasOwn(done,'result'));
    const summary=await (await mf.dispatchFetch('https://demo.invalid/api/status/demo')).text();
    assert.match(summary,/OpenAI 키 등록됨/);
    assert.match(summary,/김환자  분석 완료/);
    assert.match(summary,/유환자  이전 시도 실패 \(rate\)/);
    assert.doesNotMatch(summary,/fake-for-unit-tests|HTN|COPD/);
    assert.equal(calls.length,5);
    for (const [i,{auth,url,data}] of calls.entries()){
      assert.equal(auth,'Bearer fake-for-unit-tests');
      assert.equal(url,'https://api.openai.com/v1/chat/completions');
      assert.equal(data.model,'gpt-5.4-nano');
      assert.equal(data.reasoning_effort,'none');
      assert.equal(data.store,false);
      assert.equal(data.max_completion_tokens,1600);
      for(const key of ['temperature','enable_thinking','max_tokens']) assert.ok(!Object.hasOwn(data,key));
      assert.equal(data.response_format.type,'json_schema');
      assert.equal(data.response_format.json_schema.strict,true);
      const item=data.response_format.json_schema.schema.properties.matches.items;
      assert.deepEqual(item.required,['label','quote']);
      assert.deepEqual(item.properties.label.enum,terms.map(t=>t[0]));
      assert.deepEqual(data.messages.map(m=>m.role),['developer','user']);
      assert.equal(data.messages[1].content,notes['abcde'[i]]);
      assert.doesNotMatch(JSON.stringify(data),/환자|[0-9]{8}/);
    }
    // 20 additional requests exceed both former limits (3 per case, 15 total).
    for(let i=0;i<20;i++) assert.equal((await ask(mf)).status,200);
    assert.equal(calls.length,25);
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
      assert.deepEqual(await res.json(),{app:'preop-copilot',model:'gpt-5.4-nano',reasoning_effort:'none',configured:Boolean(key)});
      assert.equal(calls,0);
    } finally {await mf.dispose()}
  }
});

test('오류 응답은 고정된 분류만 반환하고 원문과 키를 포함하지 않는다',async()=>{
  for(const [status,code,kind] of [
    [400,'InvalidParameter','request'], [401,'invalid_api_key','auth'],
    [403,'unsupported_country_region_territory','region'], [403,'insufficient_permissions','permission'],
    [404,'model_not_found','model'], [404,'model_deprecated','retired'],
    [404,'not_found','endpoint'], [429,'insufficient_quota','quota'],
    [429,'rate_limit_exceeded','rate'], [400,'billing_hard_limit_reached','billing'], [500,'server_error','provider']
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
test('상태 조회는 무료이며 인증 오류 후에도 다시 시도할 수 있다',async()=>{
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
    for(let i=0;i<4;i++) assert.equal((await (await ask(mf)).json()).error,'auth');
    const status=await (await check()).json();
    assert.equal(status.cause,'auth');
    assert.equal(status.configured,true);
    assert.equal(count,5);
    assert.doesNotMatch(JSON.stringify([first,status]),/sk-private-value|test-credential|HTN/);
  }finally{await mf.dispose()}
});

test('연결 점검은 GPT-5.4 nano 모델 정보만 조회하고 호출 횟수와 응답 원문을 보호한다',async()=>{
  let calls=0;
  const mf=runtime('test-key',async req=>{
    calls++;
    assert.equal(req.method,'GET');
    assert.equal(req.url,'https://api.openai.com/v1/models/gpt-5.4-nano');
    assert.equal(req.headers.get('Authorization'),'Bearer test-key');
    assert.equal(req.body,null);
    return Response.json({id:'gpt-5.4-nano',owned_by:'private-owner'});
  });
  try{
    const url='https://demo.invalid/api/connection';
    const check=async()=> (await mf.dispatchFetch(url)).json();
    assert.equal((await mf.dispatchFetch(url+'?url=x')).status,404);
    assert.equal((await mf.dispatchFetch(url,{method:'POST'})).status,404);
    assert.equal(calls,0);
    const outcomes=await Promise.all([check(),check(),check()]);
    for (const result of [...outcomes,await check()]) assert.deepEqual(result,{model:'gpt-5.4-nano',modelAccess:'ok',check:'metadata_only',cause:null});
    assert.equal(calls,1);
    assert.equal((await (await mf.dispatchFetch('https://demo.invalid/api/status/a')).json()).state,'unused');
  }finally{await mf.dispose()}
});
test('인증 실패 시 원문을 표시하지 않고 다른 모델이나 호스트로 우회하지 않는다',async()=>{
  const rejected=async()=>Response.json({error:{message:'sk-private-key'}},{status:403});
  assert.deepEqual(await checkConnection('test',rejected),{cause:'permission'});
  assert.deepEqual(await checkConnection('',rejected),{cause:'disabled'});
  assert.deepEqual(await checkConnection('sk-***',rejected),{cause:'key_format'});
  const wrongModel=async (url,options)=>{
    assert.equal(options.redirect,'manual');
    return Response.json({id:'other-model'});
  };
  assert.deepEqual(await checkConnection('test',wrongModel),{cause:'format'});
});

test('시연 현황은 실제 설정 유형과 횟수만 읽고 외부 호출이나 키 노출이 없다',async()=>{
  let calls=0;
  const mf=runtime('test-nonpublic',async()=>{calls++;throw Error('unexpected')});
  const url='https://demo.invalid/api/status/demo';
  try{
    const res=await mf.dispatchFetch(url);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    const summary=await res.text();
    assert.match(summary,/OpenAI 키 등록됨/);
    assert.equal(summary.match(/미사용/g).length,5);
    assert.doesNotMatch(summary,/notpublic|nonpublic|aliyuncs|HTN/);
    assert.equal((await mf.dispatchFetch(url,{method:'POST'})).status,404);
    assert.equal((await mf.dispatchFetch(url+'?x=1')).status,404);
    assert.equal(calls,0);
  }finally{await mf.dispose()}
});

test('모델 정보 조회 성공과 분석 요청 실패를 분리해 표시한다',async()=>{
  const mf=runtime('test-key',async req=>req.method==='GET'
    ? Response.json({id:'gpt-5.4-nano'})
    : Response.json({error:{code:'model_not_found',message:'private'}},{status:404}));
  try {
    const lookup=await (await mf.dispatchFetch('https://demo.invalid/api/connection')).json();
    assert.equal(lookup.check,'metadata_only');
    assert.equal(lookup.modelAccess,'ok');
    assert.deepEqual(await (await ask(mf)).json(),{error:'model',retryAfter:0});
    const state=await (await mf.dispatchFetch('https://demo.invalid/api/status/a')).json();
    assert.equal(state.state,'failed');
    assert.equal(state.cause,'model');
  } finally {await mf.dispose()}
});

const demoQuestion={question:'천식이 아닌데 PU를 봐야 해?',previous:'CXR 이상이야?',context:'가상 병력 COPD, CXR 양측 과팽창'};
function chat(mf,data=demoQuestion,path='b',extra={}) {
  return mf.dispatchFetch('https://demo.invalid/api/chat/'+path,{
    method:'POST',headers:{Origin:allowedOrigin,'Content-Type':'application/json'},
    body:JSON.stringify(data),...extra
  });
}
test('가상 사례 챗봇은 질문 및 판정 근거를 별도 요청하고 모델과 역할은 서버에서 고정한다',async()=>{
  const calls=[];
  const answer='천식이 없어도 COPD 기저력이 있습니다.';
  const mf=runtime('test-key',async req=>{
    calls.push({url:req.url,auth:req.headers.get('Authorization'),data:await req.json()});
    return Response.json({choices:[{finish_reason:'stop',message:{content:answer}}]});
  });
  try {
    const pre=await chat(mf,{},'a',{method:'OPTIONS',body:undefined});
    assert.equal(pre.status,204);
    assert.equal(pre.headers.get('Access-Control-Allow-Headers'),'Content-Type');
    for(const code of 'abcdeb'){
      const res=await chat(mf,demoQuestion,code);
      assert.equal(res.status,200);
      assert.equal(res.headers.get('Cache-Control'),'no-store');
      assert.equal(res.headers.get('Access-Control-Allow-Origin'),allowedOrigin);
      assert.deepEqual(await res.json(),{model:'gpt-5.4-nano',code,answer});
    }
    assert.equal(calls.length,6);
    const {url,auth,data}=calls[0];
    assert.equal(url,'https://api.openai.com/v1/chat/completions');
    assert.equal(auth,'Bearer test-key');
    assert.equal(data.model,'gpt-5.4-nano');
    assert.equal(data.store,false);
    assert.equal(data.reasoning_effort,'none');
    assert.ok(data.max_completion_tokens<=450);
    assert.deepEqual(data.messages.map(m=>m.role),['developer','user']);
    assert.deepEqual(JSON.parse(data.messages[1].content),demoQuestion);
    const status=await (await mf.dispatchFetch('https://demo.invalid/api/status/b')).json();
    assert.equal(status.state,'unused');
  } finally {await mf.dispose()}
});
test('챗봇 요청 범위, 형식, 식별정보 필터 검사 후에만 외부로 전송한다',async()=>{
  let calls=0;
  const mf=runtime('test',async()=>{calls++;return Response.json({})});
  try {
    for(const invalid of [null,{question:undefined}, {role:'developer'}, {question:' '},{context:'abc@example.org'},
      {previous:'전화 010-1234-5678'},{question:'12345678'},{question:'가'.repeat(501)},
      {previous:'x'.repeat(301)},{context:'x'.repeat(3601)},{model:'other'},{context:42}]) {
      const res=await chat(mf,invalid===null?null:{...demoQuestion,...invalid});
      assert.equal(res.status,400);
    }
    assert.equal((await chat(mf,{},'b',{body:'bad'})).status,400);
    assert.equal((await chat(mf,{},'b',{body:'x'.repeat(19000)})).status,413);
    assert.equal((await chat(mf,{},'b',{headers:{Origin:'https://other.invalid'}})).status,403);
    assert.equal((await chat(mf,{},'f')).status,404);
    assert.equal((await chat(mf,{},'a?query=123')).status,404);
    assert.equal((await chat(mf,{},'a',{method:'GET',body:undefined})).status,405);
    assert.equal(calls,0);
  } finally {await mf.dispose()}
});
test('챗봇 응답이 잘리거나 제공자가 요청을 거절하면 오류 원문을 숨긴다',async()=>{
  let n=0;
  const mf=runtime('test-key',async()=>n++===0
    ? Response.json({choices:[{finish_reason:'length',message:{content:'partial'}}]})
    : Response.json({error:{message:'provider detail'}},{status:401}));
  try {
    assert.deepEqual(await (await chat(mf)).json(),{error:'incomplete'});
    assert.deepEqual(await (await chat(mf)).json(),{error:'auth'});
  } finally {await mf.dispose()}
});
