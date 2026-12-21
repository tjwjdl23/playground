// Only the server's five synthetic notes ever go to this endpoint.
export const MODEL = 'gpt-5.4-nano';
export const EFFORT = 'none';
const API = 'https://api.openai.com/v1';
export const allowedOrigin = 'https://tjwjdl23.github.io';
export const codes = ['a','b','c','d','e'];
export async function gate(r) {
  const u = new URL(r.url), origin = r.headers.get('Origin');
  if (u.search || !/^\/api\/review\/[a-e]$/.test(u.pathname)) return 404;
  if (origin !== u.origin && origin !== allowedOrigin) return 403;
  if (r.method === 'OPTIONS') return 204;
  if (r.method !== 'POST') return 405;
  if (Number(r.headers.get('Content-Length') || 0) !== 0) return 400;
  if (r.body && !(await r.body.getReader().read()).done) return 400;
  return 200;
}

// Only a fixed category may cross the API boundary. Never forward upstream
// messages, which sometimes echo part of the Authorization header.
export class ReviewFailure extends Error {
  constructor(kind, retrySeconds=0) {
    super(kind);
    this.kind=kind;
    this.retrySeconds=retrySeconds;
  }
}
function providerError(status, body) {
  const code=String(body?.error?.code ?? body?.error?.type ?? '').toLowerCase();
  if (status===401 || code==='invalid_api_key') return 'auth';
  if (code==='insufficient_quota') return 'quota';
  if (status===402 || code.startsWith('billing_')) return 'billing';
  if (code==='model_deprecated' || code==='model_retired') return 'retired';
  if (code==='model_not_found') return 'model';
  if (status===404) return 'endpoint';
  if (code==='unsupported_country_region_territory') return 'region';
  if (status===403) return 'permission';
  if (status===429) return 'rate';
  if (status===408 || status===504) return 'timeout';
  if (status===400 || status===422) return 'request';
  if (status>=500) return 'provider';
  return 'upstream';
}
function delaySeconds(value) {
  if (!value) return 0;
  const n=/^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value)-Date.now())/1000);
  return Number.isSafeInteger(n) && n>0 && n<=86400 ? n : 0;
}

export function verify(note, terms, matches) {
  if (!Array.isArray(matches) || matches.length > 20) throw new ReviewFailure('format');
  const result = [], seen = new Set();
  for (const item of matches) {
    const [label,quote]=Array.isArray(item) && item.length===2 ? item :
      [item?.label, item?.quote ?? item?.evidence];
    if (typeof label!=='string' || typeof quote!=='string' || !quote || quote.length>72) continue;
    // Tolerate case and whitespace differences, returning only the exact
    // matching span from a single line of the original note to the browser.
    const clean=quote.trim();
    if (!clean || /[\r\n]/.test(clean)) continue;
    const direct=note.indexOf(clean);
    const at=direct>=0 ? direct : note.toLowerCase().indexOf(clean.toLowerCase());
    if(at<0) continue;
    const literal=note.slice(at,at+clean.length);
    const i=terms.findIndex(([english,,anchor]) =>
      english.toLowerCase()===label.trim().toLowerCase() && literal.includes(anchor));
    if (i===-1 || seen.has(i)) continue;
    seen.add(i);
    result.push([i,literal]);
  }
  if (!result.length) throw new ReviewFailure('evidence');
  return result;
}

function readMatches(first) {
  if (!first?.message) throw new ReviewFailure('format');
  if (first.finish_reason && first.finish_reason!=='stop') throw new ReviewFailure('incomplete');
  let raw=first.message.content;
  if (Array.isArray(raw)) raw=raw.map(part=>part?.text ?? '').join('');
  if (typeof raw!=='string' || !raw.trim()) throw new ReviewFailure('empty');
  // Some compatible endpoints still wrap the JSON object in a Markdown fence.
  const value=raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1');
  try { return JSON.parse(value)?.matches; }
  catch { throw new ReviewFailure('format'); }
}

function credential(key) {
  const token=key?.trim().replace(/^Bearer\s+/i,'').replace(/^["']([^"']+)["']$/,'$1');
  if (!token) throw new ReviewFailure('disabled');
  if (/[^\x21-\x7e]|\*|\.\.\./.test(token)) throw new ReviewFailure('key_format');
  return token;
}

// Read-only model lookup. Never send a prompt or expose other account models.
export async function checkConnection(key, send=fetch) {
  const signal=AbortSignal.timeout(8000);
  try {
    const token=credential(key);
    const res=await send(API+'/models/'+MODEL,{method:'GET',redirect:'manual',signal,
      headers:{Authorization:'Bearer '+token,Accept:'application/json'}});
    const data=await res.json().catch(()=>null);
    if(signal.aborted) return {cause:'timeout'};
    if(!res.ok || data?.error) return {cause:providerError(res.status,data)};
    return {cause:data?.id===MODEL ? null : 'format'};
  } catch(e) {
    return {cause:e instanceof ReviewFailure ? e.kind : signal.aborted ? 'timeout' : 'network'};
  }
}

export async function requestReview(key, note, terms, send=fetch) {
  const token=credential(key);
  const task='Extract positive conditions, prior procedures, symptoms and medications from this fictional note. Normalize abbreviations. For each matched label copy the shortest meaningful verbatim quote (up to 72 characters) from a single line of the note. Skip negations, uncertain or inferred diagnoses. No treatment advice.';
  const match={
    type:'object',additionalProperties:false,required:['label','quote'],
    properties:{label:{type:'string',enum:terms.map(t=>t[0])},quote:{type:'string'}}
  };
  const schema={
    type:'object',additionalProperties:false,required:['matches'],
    properties:{matches:{type:'array',items:match}}
  };
  let res,body;
  const signal=AbortSignal.timeout(22000);
  try {
    res=await send(API+'/chat/completions',{method:'POST',redirect:'manual',signal,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({model:MODEL,reasoning_effort:EFFORT,max_completion_tokens:1600,store:false,
        response_format:{type:'json_schema',json_schema:{name:'review',strict:true,schema}},
        messages:[{role:'developer',content:task},{role:'user',content:note}]})});
    body=await res.json().catch(()=>null);
  } catch(e) {
    throw new ReviewFailure(signal.aborted || e?.name==='TimeoutError' ? 'timeout':'network');
  }
  if(signal.aborted) throw new ReviewFailure('timeout');
  if (!res.ok || body?.error || (body?.code && !body?.choices)) {
    throw new ReviewFailure(providerError(res.status,body),delaySeconds(res.headers.get('Retry-After')));
  }
  return verify(note,terms,readMatches(body?.choices?.[0]));
}
