// Velvet: aviso de pagamento do Mercado Pago.
// O Mercado Pago chama este endereço quando um Pix ou cartão muda de situação.
// Confere a assinatura (MP_WEBHOOK_SECRET), busca o pagamento direto no Mercado Pago
// e, se estiver aprovado, marca como pago na planilha e ativa a loja.
// Esta função precisa estar com "Verify JWT" DESLIGADO.
import { createClient } from 'npm:@supabase/supabase-js@2';

function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  try { const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); return String(j.default || Object.values(j)[0] || ''); } catch { return ''; }
}
const admin = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), { auth: { persistSession: false } });
const MP = Deno.env.get('MP_ACCESS_TOKEN') || '';
const SECRET = Deno.env.get('MP_WEBHOOK_SECRET') || '';

const todayBR = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const addDays = (d: string, n: number) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

async function hmacHex(key: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
export async function validSignature(xSig: string, xReq: string, dataId: string, secret: string) {
  let ts = '', v1 = '';
  for (const part of xSig.split(',')) { const [k, v] = part.split('=', 2).map((x) => (x || '').trim()); if (k === 'ts') ts = v; if (k === 'v1') v1 = v; }
  if (!ts || !v1) return false;
  let manifest = '';
  if (dataId) manifest += `id:${/^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId};`;
  if (xReq) manifest += `request-id:${xReq};`;
  manifest += `ts:${ts};`;
  return safeEq(await hmacHex(secret, manifest), v1);
}

async function getDoc(col: string, id: string) {
  const { data } = await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle();
  return data?.data || null;
}
async function mergeDoc(col: string, id: string, patch: Record<string, unknown>) {
  const cur = await getDoc(col, id);
  if (!cur) return;
  await admin.from('docs').update({ data: { ...cur, ...patch } }).eq('col', col).eq('id', id);
}
async function settle(chargeId: string, pay: Record<string, any>) {
  const ch = await getDoc('charges', chargeId);
  if (!ch || ch.status === 'pago') return false;
  const sid = ch.salonId as string;
  const method = pay.payment_type_id === 'bank_transfer' || pay.payment_method_id === 'pix' ? 'Pix' : pay.payment_type_id === 'credit_card' ? 'Cartão de crédito' : pay.payment_type_id === 'debit_card' ? 'Cartão de débito' : 'Mercado Pago';
  const today = todayBR();
  await admin.from('docs').upsert({ col: 'payments', id: 'mp_' + pay.id, salon_id: sid, owner: null, data: { salonId: sid, amount: Number(pay.transaction_amount || ch.amount), date: today, method, mpId: String(pay.id), chargeId, at: Date.now() } });
  await mergeDoc('charges', chargeId, { status: 'pago', paidAt: Date.now(), mpPaymentId: String(pay.id), methodPaid: method });
  const s = await getDoc('salons', sid);
  if (s) { const base = s.dueDate && s.dueDate > today ? s.dueDate : today; await mergeDoc('salons', sid, { plan: 'ativo', dueDate: addDays(base, 30) }); }
  return true;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('ok');
  const url = new URL(req.url);
  const body = await req.json().catch(() => ({} as any));
  const type = url.searchParams.get('type') || url.searchParams.get('topic') || body.type || body.topic || '';
  const dataId = url.searchParams.get('data.id') || url.searchParams.get('id') || String(body?.data?.id || '');
  if (SECRET) {
    const ok = await validSignature(req.headers.get('x-signature') || '', req.headers.get('x-request-id') || '', url.searchParams.get('data.id') || dataId, SECRET);
    if (!ok) return new Response('assinatura inválida', { status: 401 });
  }
  if (type !== 'payment' || !dataId || !MP) return new Response('ignorado');
  // nunca confia no corpo do aviso: pergunta ao Mercado Pago
  const r = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(dataId), { headers: { Authorization: 'Bearer ' + MP } });
  if (!r.ok) return new Response('pagamento não encontrado', { status: 200 });
  const pay = await r.json();
  if (pay.status === 'approved' && pay.external_reference) await settle(String(pay.external_reference), pay);
  else if (pay.external_reference && ['rejected', 'cancelled', 'refunded', 'charged_back'].includes(pay.status)) {
    const ch = await getDoc('charges', String(pay.external_reference));
    if (ch && ch.status !== 'pago') await mergeDoc('charges', String(pay.external_reference), { status: pay.status === 'rejected' ? 'recusado' : 'cancelado' });
  }
  return new Response('ok');
});
