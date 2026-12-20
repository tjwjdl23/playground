// Only five server-owned fixtures. Both the model and its destination are fixed.
export const MODEL = 'qwen3.5-flash';
const API = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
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
// A shared controlled vocabulary. The model locates phrases and normalizes them.
// Accept supported terms only with a literal, matching evidence span in a fixture.
export function verify(note, terms, matches) {
  if (!Array.isArray(matches) || matches.length > 20) throw Error('format');
  const result = [], seen = new Set();
  for (const item of matches) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [label, quote] = item;
    if (typeof quote !== 'string' || !quote || quote.length > 72 || !note.includes(quote)) continue;
    const i = terms.findIndex(([english,,anchor]) => english === label && quote.includes(anchor));
    if (i === -1 || seen.has(i)) continue;
    seen.add(i);
    result.push([i, quote]);
  }
  if (!result.length) throw Error('evidence');
  return result;
}
export async function requestReview(key, note, terms, send=fetch) {
  if (!key?.trim()) throw Error('disabled');
  const task = 'Extract stated positive conditions, prior procedures, symptoms and medications from the fictional note. Normalize abbreviations. Use exactly the English labels from the list. For each label include the shortest meaningful verbatim quote from the note. Skip negations, uncertain or inferred diagnoses. No treatment advice. Return JSON only: {"matches":[["English label","literal evidence"]]}. Labels: '+terms.map(t=>t[0]).join(', ');
  const res = await send(API, {method:'POST',redirect:'manual',signal:AbortSignal.timeout(22000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key.trim()},
    body:JSON.stringify({model:MODEL,enable_thinking:false,temperature:0,max_tokens:400,
      response_format:{type:'json_object'},messages:[{role:'system',content:task},{role:'user',content:note}]})});
  if (!res.ok) throw Error('upstream');
  const first = (await res.json()).choices?.[0];
  if (first?.finish_reason !== 'stop') throw Error('incomplete');
  return verify(note, terms, JSON.parse(first.message.content).matches);
}
