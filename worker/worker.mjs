import { DurableObject } from 'cloudflare:workers';
import { allowedOrigin, gate, codes, MODEL, requestReview, checkConnection, endpointType, ReviewFailure } from './review.mjs';
import { notes, terms } from './fixtures.mjs';

const MAX_ATTEMPTS=3;
const COOLDOWN_MS=30000;
const instanceFor=env=>env.REVIEWS.get(env.REVIEWS.idFromName('contest'));

export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    const headers={'Cache-Control':'no-store', 'Vary':'Origin','X-Content-Type-Options':'nosniff'};
    if (request.headers.get('Origin')===allowedOrigin) {
      headers['Access-Control-Allow-Origin']=allowedOrigin;
      headers['Access-Control-Allow-Methods']='POST, OPTIONS';
    }
    const configured=!!env.QWEN_API_KEY?.trim();
    if (request.method==='GET' && !url.search && url.pathname==='/api/status') {
      return Response.json({app:'preop-copilot',model:MODEL,configured},{headers});
    }
    if(request.method==='GET' && !url.search && url.pathname==='/api/status/demo'){
      try {
        const summary=await instanceFor(env).demoStatus();
        return new Response(summary,{headers:{...headers,'Content-Type':'text/plain; charset=utf-8'}});
      } catch {return Response.json({error:'offline'},{status:503,headers});}
    }
    // Explicit link only. Normal page views and status checks do not contact Qwen.
    if(request.method==='GET' && !url.search && url.pathname==='/api/connection'){
      if(!configured) return Response.json({cause:'disabled'},{headers});
      try {
        const outcome=await instanceFor(env).connection();
        return Response.json({modelList:outcome.cause===null?'ok':'unverified',...outcome},{headers});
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
    try {
      const result=await instanceFor(env).review(code);
      if (result.retryAfter>0) headers['Retry-After']=String(result.retryAfter);
      const http=result.error ? (['wait','limit','rate'].includes(result.error)?429:503) : 200;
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
    this.db.exec('CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, attempts INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, result TEXT)');
    // Separate table keeps old deployments' budgets and cached results intact.
    this.db.exec('CREATE TABLE IF NOT EXISTS failures (id TEXT PRIMARY KEY, kind TEXT, retry_at INTEGER)');
    this.pending=new Map();
  }
  #snapshot(code) {
    if (!codes.includes(code)) throw Error('invalid');
    const row=this.db.exec('SELECT r.*, f.kind, f.retry_at FROM reviews r LEFT JOIN failures f ON r.id=f.id WHERE r.id=?',code).toArray()[0];
    const remaining=Math.max(0,MAX_ATTEMPTS-(row?.attempts??0));
    const retryAt=row ? Math.max(row.updated+COOLDOWN_MS,row.retry_at??0) : 0;
    const retryAfter=row?.result || !remaining ? 0 : Math.max(0,Math.ceil((retryAt-Date.now())/1000));
    return {remaining,retryAfter,cause:row?.kind??null,result:row?.result};
  }
  async connection(){
    // One shared check per minute and at most 12 daily, including restarts.
    // No key, workspace ID, response, or account model list is persisted.
    if(this.checking) return this.checking;
    const now=Date.now(), day=Math.floor(now/86400000);
    this.db.exec('CREATE TABLE IF NOT EXISTS connection_check (id INTEGER PRIMARY KEY, checked INTEGER, count INTEGER)');
    const last=this.db.exec('SELECT checked,count FROM connection_check WHERE id=1').toArray()[0];
    if(last && last.checked+60000>now)
      return this.lastCheck ?? {cause:'wait',retryAfter:Math.ceil((last.checked+60000-now)/1000)};
    const count=last && Math.floor(last.checked/86400000)===day ? last.count : 0;
    if(count>=12) return {cause:'check_limit'};
    this.db.exec('INSERT OR REPLACE INTO connection_check(id,checked,count) VALUES(1,?,?)',now,count+1);
    this.checking=checkConnection(this.env.QWEN_API_KEY,this.env.QWEN_WORKSPACE_ID);
    try {
      this.lastCheck=await this.checking;
      return this.lastCheck;
    } finally {this.checking=null;}
  }
  async diagnose(code){
    const {remaining,retryAfter,cause,result}=this.#snapshot(code);
    const state=result?'cached':this.pending.has(code)?'running':!remaining?'limit':cause?'failed':
      remaining===MAX_ATTEMPTS?'unused':'unknown';
    return {state,cause,retryAfter,remaining};
  }
  async demoStatus(){
    const route=endpointType(this.env.QWEN_API_KEY,this.env.QWEN_WORKSPACE_ID);
    const destinations={workspace:'싱가포르 전용',shared:'싱가포르 공용',disabled:'키 미설정',invalid:'설정 오류'};
    const names={a:'김환자',b:'박환자',c:'이환자',d:'나환자',e:'유환자'};
    const lines=['Preop Copilot · '+MODEL,'연결 설정  '+destinations[route]+' ('+route+')','',
      '가상환자별 시연 기록'];
    for(const code of codes){
      const {state,cause,remaining,retryAfter}=await this.diagnose(code);
      const label={cached:'결과 저장됨',unused:'미사용',limit:'한도 도달',running:'진행 중',
        failed:'이전 시도 실패',unknown:'이전 기록 있음'}[state];
      const count=state==='cached' ? '재사용 가능' : remaining+'회 남음';
      const wait=retryAfter && state!=='running' ? ' · '+retryAfter+'초 대기' : '';
      lines.push(names[code]+'  '+count+' · '+label+(cause && state!=='running'?' ('+cause+')':'')+wait);
    }
    lines.push('','조회 시 Qwen을 호출하지 않습니다.','이전 오류는 설정 변경 전의 기록일 수 있습니다.');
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
    // Reserve a single attempt before leaving the object, even on failure.
    const {remaining,retryAfter,cause,result}=this.#snapshot(code);
    if (result) return {code,model:MODEL,matches:JSON.parse(result),cached:true};
    if (!remaining) return {error:'limit',cause,remaining};
    if (retryAfter) return {error:'wait',cause,retryAfter,remaining};
    const now=Date.now();
    this.db.exec('INSERT INTO reviews(id,attempts,updated) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1,updated=excluded.updated',code,now);
    await this.ctx.storage.sync();
    try {
      const matches=await requestReview(this.env.QWEN_API_KEY,notes[code],terms,fetch,this.env.QWEN_WORKSPACE_ID);
      this.db.exec('UPDATE reviews SET result=? WHERE id=?',JSON.stringify(matches),code);
      this.db.exec('DELETE FROM failures WHERE id=?',code);
      return {code,model:MODEL,matches,cached:false};
    } catch (e) {
      const kind=e instanceof ReviewFailure ? e.kind : 'unavailable';
      const retryAt=e instanceof ReviewFailure ? Date.now()+e.retrySeconds*1000 : 0;
      this.db.exec('INSERT OR REPLACE INTO failures(id,kind,retry_at) VALUES (?,?,?)',code,kind,retryAt);
      const state=this.#snapshot(code);
      return {error:kind,remaining:state.remaining,retryAfter:state.retryAfter};
    }
  }
}
