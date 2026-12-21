import { DurableObject } from 'cloudflare:workers';
import { allowedOrigin, gate, chatBody, requestChat, codes, MODEL, requestReview, checkConnection, EFFORT, ReviewFailure } from './review.mjs';
import { notes, terms } from './fixtures.mjs';

// Isolate GPT attempts and results from the previous provider's 'contest' object.
const instanceFor=env=>env.REVIEWS.get(env.REVIEWS.idFromName(`contest:${MODEL}:${EFFORT}`));

export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    const headers={'Cache-Control':'no-store', 'Vary':'Origin','X-Content-Type-Options':'nosniff'};
    if (request.headers.get('Origin')===allowedOrigin) {
      headers['Access-Control-Allow-Origin']=allowedOrigin;
      headers['Access-Control-Allow-Headers']='Content-Type';
      headers['Access-Control-Allow-Methods']='POST, OPTIONS';
    }
    const configured=!!env.GPT_API_KEY?.trim();
    if (request.method==='GET' && !url.search && url.pathname==='/api/status') {
      return Response.json({app:'preop-copilot',model:MODEL,reasoning_effort:EFFORT,configured},{headers});
    }
    if(request.method==='GET' && !url.search && url.pathname==='/api/status/demo'){
      try {
        const summary=await instanceFor(env).demoStatus();
        return new Response(summary,{headers:{...headers,'Content-Type':'text/plain; charset=utf-8'}});
      } catch {return Response.json({error:'offline'},{status:503,headers});}
    }
    // Explicit link only. Normal page views and status checks do not contact OpenAI.
    if(request.method==='GET' && !url.search && url.pathname==='/api/connection'){
      if(!configured) return Response.json({cause:'disabled'},{headers});
      try {
        const outcome=await instanceFor(env).connection();
        return Response.json({model:MODEL,check:'metadata_only',modelAccess:outcome.cause===null?'ok':'unverified',...outcome},{headers});
      } catch {return Response.json({cause:'offline'},{status:503,headers});}
    }
    // This read-only check never starts a review or returns any model output.
    const diagnostic=url.pathname.match(/^\/api\/status\/([a-e])$/);
    if (request.method==='GET' && !url.search && diagnostic) {
      try {
        const state=await instanceFor(env).diagnose(diagnostic[1]);
        return Response.json({configured,...state},{headers});
      } catch { return Response.json({error:'offline'},{status:503,headers}); }
    }
    const status=await gate(request);
    if (status!==200) return new Response(null,{status,headers});
    const code=url.pathname.slice(-1);
    if (!configured) return Response.json({error:'disabled'},{status:503,headers});
    if (url.pathname.startsWith('/api/chat/')) {
      let data;
      try { data=await chatBody(request); }
      catch(e) { return Response.json({error:'request'},{status:e?.kind==='too_large'?413:400,headers}); }
      try {
        const answer=await requestChat(env.GPT_API_KEY,data);
        return Response.json({code,model:MODEL,answer},{headers});
      } catch(e) {
        const error=e instanceof ReviewFailure ? e.kind : 'offline';
        return Response.json({error},{status:error==='rate'?429:503,headers});
      }
    }
    try {
      const result=await instanceFor(env).review(code);
      if (result.retryAfter>0) headers['Retry-After']=String(result.retryAfter);
      const http=result.error ? (['wait','rate','quota'].includes(result.error)?429:503) : 200;
      return Response.json(result,{status:http,headers});
    } catch {
      return Response.json({error:'offline'},{status:503,headers});
    }
  }
};

export class Reviews extends DurableObject {
  constructor(ctx, env){
    super(ctx,env);
    this.db=ctx.storage.sql;
    // Keep diagnostics only. A completed review never blocks a new user request.
    this.db.exec('CREATE TABLE IF NOT EXISTS review_status (id TEXT PRIMARY KEY, cause TEXT, retry_at INTEGER)');
    this.pending=new Map();
  }
  #snapshot(code) {
    if (!codes.includes(code)) throw Error('invalid');
    const row=this.db.exec('SELECT cause,retry_at FROM review_status WHERE id=?',code).toArray()[0];
    const retryAfter=row ? Math.max(0,Math.ceil((row.retry_at-Date.now())/1000)) : 0;
    const state=!row?'unused':row.cause?'failed':'completed';
    return {state,cause:row?.cause??null,retryAfter};
  }
  async connection(){
    // One shared check per minute and at most 12 daily, including restarts.
    // Persist only time and count.
    if(this.checking) return this.checking;
    const now=Date.now(), day=Math.floor(now/86400000);
    this.db.exec('CREATE TABLE IF NOT EXISTS connection_check (id INTEGER PRIMARY KEY, checked INTEGER, count INTEGER)');
    const last=this.db.exec('SELECT checked,count FROM connection_check WHERE id=1').toArray()[0];
    if(last && last.checked+60000>now)
      return this.lastCheck ?? {cause:'wait',retryAfter:Math.ceil((last.checked+60000-now)/1000)};
    const count=last && Math.floor(last.checked/86400000)===day ? last.count : 0;
    if(count>=12) return {cause:'check_limit'};
    this.db.exec('INSERT OR REPLACE INTO connection_check(id,checked,count) VALUES(1,?,?)',now,count+1);
    this.checking=checkConnection(this.env.GPT_API_KEY);
    try {
      this.lastCheck=await this.checking;
      return this.lastCheck;
    } finally {this.checking=null;}
  }
  async diagnose(code){
    if (this.pending.has(code)) return {state:'running',cause:null,retryAfter:0};
    return this.#snapshot(code);
  }
  async demoStatus(){
    const setting=this.env.GPT_API_KEY?.trim() ? 'OpenAI 키 등록됨' : 'OpenAI 키 미설정';
    const names={a:'김환자',b:'박환자',c:'이환자',d:'나환자',e:'유환자'};
    const lines=['Preop Copilot · '+MODEL+' · '+EFFORT,setting,'',
      '가상환자별 최근 분석 · 횟수 제한 없음'];
    for(const code of codes){
      const {state,cause,retryAfter}=await this.diagnose(code);
      const label={completed:'분석 완료',unused:'미사용',running:'진행 중',failed:'이전 시도 실패'}[state];
      const wait=retryAfter ? ' · '+retryAfter+'초 대기' : '';
      lines.push(names[code]+'  '+label+(cause?' ('+cause+')':'')+wait);
    }
    lines.push('','조회 시 OpenAI를 호출하지 않습니다.','이전 오류는 설정 변경 전의 기록일 수 있습니다.');
    return lines.join('\n');
  }
  async review(code){
    if (!codes.includes(code)) throw Error('invalid');
    if (this.pending.has(code)) return this.pending.get(code);
    const work=this.#generate(code);
    this.pending.set(code,work);
    try { return await work; } finally { this.pending.delete(code); }
  }
  async #generate(code){
    const {retryAfter,cause}=this.#snapshot(code);
    if (retryAfter) return {error:'wait',cause,retryAfter};
    try {
      const matches=await requestReview(this.env.GPT_API_KEY,notes[code],terms);
      this.db.exec('INSERT OR REPLACE INTO review_status(id,cause,retry_at) VALUES (?,NULL,0)',code);
      return {code,model:MODEL,matches};
    } catch (e) {
      const kind=e instanceof ReviewFailure ? e.kind : 'unavailable';
      // Honor upstream throttling. No automatic retries or per-case attempt budget.
      const delay=(e instanceof ReviewFailure && e.retrySeconds) || (kind==='rate' ? 30 : 0);
      this.db.exec('INSERT OR REPLACE INTO review_status(id,cause,retry_at) VALUES (?,?,?)',code,kind,Date.now()+delay*1000);
      return {error:kind,retryAfter:delay};
    }
  }
}
