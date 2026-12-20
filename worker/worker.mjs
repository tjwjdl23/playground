import { DurableObject } from 'cloudflare:workers';
import { allowedOrigin, gate, codes, MODEL, requestReview } from './review.mjs';
import { notes, terms } from './fixtures.mjs';

export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    // Lets the owner verify installation without a model request or revealing the key.
    if (request.method==='GET' && url.pathname==='/api/status' && !url.search) {
      return Response.json({app:'preop-copilot', model:MODEL, configured:!!env.QWEN_API_KEY?.trim()},
        {headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    const status=await gate(request);
    const headers = {'Cache-Control':'no-store', 'Vary':'Origin','X-Content-Type-Options':'nosniff'};
    if (request.headers.get('Origin')===allowedOrigin) {
      headers['Access-Control-Allow-Origin']=allowedOrigin;
      headers['Access-Control-Allow-Methods']='POST, OPTIONS';
    }
    if (status!==200) return new Response(null,{status,headers});
    const code=url.pathname.slice(-1);
    if (!env.QWEN_API_KEY?.trim()) return Response.json({error:'disabled'},{status:503,headers});
    try {
      // A singleton for this installation, including all visitors and regions.
      const instance=env.REVIEWS.get(env.REVIEWS.idFromName('contest'));
      const result=await instance.review(code);
      return Response.json(result,{status:result.error ? (result.error==='limit'?429:503) : 200,headers});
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
    this.pending=new Map();
  }
  async review(code){
    if (!codes.includes(code)) throw Error('invalid');
    if (this.pending.has(code)) return this.pending.get(code);
    const work=this.generate(code);
    this.pending.set(code,work);
    try { return await work; } finally { this.pending.delete(code); }
  }
  async generate(code){
    // No await between the read and the reservation. A failed call still counts.
    const row=this.db.exec('SELECT * FROM reviews WHERE id=?',code).toArray()[0];
    if (row?.result) return {code,model:MODEL,matches:JSON.parse(row.result),cached:true};
    if (row?.attempts>=3) return {error:'limit'};
    const now=Date.now();
    if (row && now-row.updated<30000) return {error:'wait'};
    this.db.exec('INSERT INTO reviews(id,attempts,updated) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1,updated=excluded.updated',code,now);
    await this.ctx.storage.sync();
    try {
      const matches=await requestReview(this.env.QWEN_API_KEY,notes[code],terms);
      this.db.exec('UPDATE reviews SET result=? WHERE id=?',JSON.stringify(matches),code);
      return {code,model:MODEL,matches,cached:false};
    } catch { return {error:'unavailable'}; }
  }
}
