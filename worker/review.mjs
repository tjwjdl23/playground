// Only the server's five synthetic notes ever go to this endpoint.
export const MODEL = 'qwen3.5-flash';
const HOST = 'https://dashscope-intl.aliyuncs.com';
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
  const code=String(body?.error?.code ?? body?.code ?? '').toLowerCase();
  if (/arrearage|overdue|out_of_service|insufficient_balance|budgetlimit|paymentrequired/.test(code) || status===402) return 'billing';
  if (/freetieronly|quotaexhausted|insufficient_quota/.test(code)) return 'quota';
  if (status===401 || /invalid_api_key|invalidapikey/.test(code)) return 'auth';
  if (/model_not_found|modelnotfound/.test(code) || status===404) return 'model';
  if (status===403) {
    // Use only fixed enums outside this function. Messages may contain credentials.
    const problem=code+' '+String(body?.error?.message ?? body?.message ?? '').toLowerCase().slice(0,1500);
    if (/free[ _-]?(?:tier|quota)[ _-]?only|allocationquota|free quota (?:has been )?exhausted/.test(problem)) return 'quota';
    if (/arrearage|overdue|insufficient[ _-]?(?:balance|funds)|payment method|outstanding payment/.test(problem)) return 'billing';
    if (/ip(?:address)?[._ -]?(?:denied|forbidden|notallowed|white|allow|black)|(?:ip|ip address).{0,45}(?:allowlist|whitelist|not allowed|denied|forbidden)|ip白名单/.test(problem)) return 'ip';
    if (/unpurchase|not (?:activated|enabled|subscribed)|activate the (?:service|model)|serviceactivation|未开通/.test(problem)) return 'activation';
    if (/workspace|work[ _-]?space id|业务空间/.test(problem)) return 'workspace';
    if (/invalidregion|region.{0,28}(?:not supported|not available|mismatch)|region mismatch/.test(problem)) return 'region';
    if (/account.{0,35}(?:suspended|frozen|blocked|restricted)|real.name verification|identity verification/.test(problem)) return 'account';
    if (/modelaccessdenied|model\.accessdenied|(?:access|authorized|permission).{0,40}\bmodel\b/.test(problem)) return 'model_permission';
    if (!body) return 'gateway';
    return 'permission';
  }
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

function credential(key, workspace) {
  const token=key?.trim().replace(/^Bearer\s+/i,'').replace(/^["']([^"']+)["']$/,'$1');
  if (!token) throw new ReviewFailure('disabled');
  if (/[^\x21-\x7e]|\*|\.\.\./.test(token)) throw new ReviewFailure('key_format');
  if (token.startsWith('sk-sp-')) throw new ReviewFailure('plan');
  const id=workspace?.trim() || '';
  if (id && !/^ws-[a-z0-9][a-z0-9-]{0,58}[a-z0-9]$/.test(id)) throw new ReviewFailure('workspace');
  // Never use a URL from the browser or redirect the Authorization header.
  const host=id ? 'https://'+id+'.ap-southeast-1.maas.aliyuncs.com' : HOST;
  return {token,host};
}

// Inspect the same validated route used for inference without contacting Qwen.
export function endpointType(key,workspace) {
  try {
    return credential(key,workspace).host===HOST ? 'shared' : 'workspace';
  } catch (error) {
    return error.kind==='disabled' ? 'disabled' : 'invalid';
  }
}

// Same read-only authentication probe as Model Studio CLI. No prompt, model
// generation, patient data, or inference fallback. Only the declared host is used.
export async function checkConnection(key, workspace, send=fetch) {
  const signal=AbortSignal.timeout(8000);
  try {
    const {token,host}=credential(key,workspace);
    const path=host===HOST ? '/api/v1/models?page_no=1&page_size=1' : '/compatible-mode/v1/models';
    const res=await send(host+path,{method:'GET',redirect:'manual',signal,
      headers:{Authorization:'Bearer '+token,Accept:'application/json'}});
    const data=await res.json().catch(()=>null);
    if(signal.aborted) return {cause:'timeout'};
    if(!res.ok || data?.error || (data?.code && !data?.data && !data?.output)){
      const cause=res.status===404 ? 'list_unavailable' : providerError(res.status,data);
      if (host===HOST && token.startsWith('sk-ws-') && ['auth','permission','workspace'].includes(cause))
        return {cause,checkWorkspace:true};
      return {cause};
    }
    if (!data || typeof data!=='object' || !(data.output || data.data || data.models || Array.isArray(data)))
      return {cause:'format'};
    return {cause:null};
  } catch(e) {
    return {cause:e instanceof ReviewFailure ? e.kind : signal.aborted ? 'timeout' : 'network'};
  }
}

export async function requestReview(key, note, terms, send=fetch, workspace) {
  const {token,host}=credential(key,workspace);
  const task='Extract positive conditions, prior procedures, symptoms and medications from this fictional note. Normalize abbreviations. Choose exactly the English labels listed below. For each matched label copy the shortest meaningful verbatim quote from a single line of the note. Skip negations, uncertain or inferred diagnoses. No treatment advice. Return only a json object of this form: {"matches":[["English label","literal evidence"]]}. Labels: '+terms.map(t=>t[0]).join(', ');
  let res,body;
  const signal=AbortSignal.timeout(22000);
  try {
    res=await send(host+'/compatible-mode/v1/chat/completions',{method:'POST',redirect:'manual',signal,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({model:MODEL,enable_thinking:false,temperature:0.1,max_tokens:400,
        response_format:{type:'json_object'},messages:[{role:'system',content:task},{role:'user',content:note}]})});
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
