// Velvet: ações que precisam do servidor.
// - create_pro: master cria a conta de uma lojista (senha provisória)
// - reset_pw:   master gera nova senha provisória
// - charge:     cria cobrança no Mercado Pago (Pix com QR Code ou link de cartão)
// - check:      confere no Mercado Pago se a cobrança já foi paga
// - delete_me:  cliente exclui a própria conta (LGPD)
//
// Segredos (Edge Functions > Secrets): MP_ACCESS_TOKEN, SITE_URL
// "Verify JWT" pode ficar desligado: a função confere o login de quem chama.
import { createClient } from 'npm:@supabase/supabase-js@2';

const URL_ = Deno.env.get('SUPABASE_URL')!;
function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  try { const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); return String(j.default || Object.values(j)[0] || ''); } catch { return ''; }
}
const SERVICE = serviceKey();
const MP = Deno.env.get('MP_ACCESS_TOKEN') || '';
const SITE = Deno.env.get('SITE_URL') || 'https://gb981358817-cell.github.io/velvet/';
const admin = createClient(URL_, SERVICE, { auth: { persistSession: false } });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const rid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const tempPass = () => { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; const b = crypto.getRandomValues(new Uint8Array(10)); return [...b].map((x) => a[x % a.length]).join(''); };
const todayBR = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const addDays = (d: string, n: number) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

async function getDoc(col: string, id: string) {
  const { data } = await admin.from('docs').select('data,salon_id').eq('col', col).eq('id', id).maybeSingle();
  return data ? { ...data.data, _sid: data.salon_id } : null;
}
async function putDoc(col: string, id: string, salon_id: string | null, data: Record<string, unknown>, owner: string | null = null) {
  const { error } = await admin.from('docs').upsert({ col, id, salon_id, data, owner });
  if (error) throw new Error(error.message);
}
async function mergeDoc(col: string, id: string, patch: Record<string, unknown>) {
  const cur = await getDoc(col, id);
  if (!cur) throw new Error('não encontrado: ' + col + '/' + id);
  const { _sid, ...rest } = cur;
  const { error } = await admin.from('docs').update({ data: { ...rest, ...patch } }).eq('col', col).eq('id', id);
  if (error) throw new Error(error.message);
}

async function mp(path: string, init: RequestInit = {}) {
  if (!MP) throw new Error('Configure o MP_ACCESS_TOKEN nos segredos do Supabase.');
  const r = await fetch('https://api.mercadopago.com' + path, {
    ...init,
    headers: { Authorization: 'Bearer ' + MP, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Mercado Pago: ' + (body.message || r.status));
  return body;
}

// marca como pago: cobrança, pagamento na planilha e loja ativa por mais 30 dias (pode rodar várias vezes sem duplicar)
export async function settle(chargeId: string, pay: Record<string, any>) {
  const ch = await getDoc('charges', chargeId);
  if (!ch || ch.status === 'pago') return false;
  const sid = ch.salonId as string;
  const method = pay.payment_type_id === 'bank_transfer' || pay.payment_method_id === 'pix' ? 'Pix' : pay.payment_type_id === 'credit_card' ? 'Cartão de crédito' : pay.payment_type_id === 'debit_card' ? 'Cartão de débito' : 'Mercado Pago';
  const today = todayBR();
  await putDoc('payments', 'mp_' + pay.id, sid, { salonId: sid, amount: Number(pay.transaction_amount || ch.amount), date: today, method, mpId: String(pay.id), chargeId, at: Date.now() });
  await mergeDoc('charges', chargeId, { status: 'pago', paidAt: Date.now(), mpPaymentId: String(pay.id), methodPaid: method });
  const s = await getDoc('salons', sid);
  if (s) {
    const base = s.dueDate && s.dueDate > today ? s.dueDate : today;
    await mergeDoc('salons', sid, { plan: 'ativo', dueDate: addDays(base, 30) });
  }
  return true;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const { data: u } = await admin.auth.getUser(token);
    if (!u?.user) return json({ error: 'Entre na sua conta.' }, 401);
    const uid = u.user.id;
    const { data: prof } = await admin.from('profiles').select('role,salon_id').eq('id', uid).maybeSingle();
    const role = prof?.role || 'client';
    const body = await req.json().catch(() => ({}));
    const act = String(body.action || '');

    if (act === 'create_pro') {
      if (role !== 'master') return json({ error: 'Só o master pode criar lojistas.' }, 403);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: 'E-mail inválido.' }, 400);
      const pw = tempPass();
      const { data: cu, error } = await admin.auth.admin.createUser({ email, password: pw, email_confirm: true });
      if (error || !cu?.user) return json({ error: error?.message?.includes('already') ? 'Esse e-mail já tem conta.' : (error?.message || 'Erro ao criar conta') }, 400);
      const nid = cu.user.id, sid = rid();
      await admin.from('profiles').upsert({ id: nid, role: 'pro', salon_id: sid });
      const salon = String(body.salon || 'Meu espaço').slice(0, 120);
      const slugBase = salon.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'meu-espaco';
      let slug = slugBase, n = 2;
      while ((await admin.from('docs').select('id').eq('col', 'salons').eq('data->>slug', slug)).data?.length) slug = slugBase + '-' + n++;
      await putDoc('salons', sid, sid, { name: salon, slug, phone: String(body.phone || ''), cats: [], services: [], hours: body.hours || null, slot: 30, depositPct: 0, products: [], approve: true, onlyClients: true, setup: false, plan: 'teste', price: 29.9, trialEnds: addDays(todayBR(), 7), createdAt: Date.now() }, null);
      await putDoc('accounts', nid, null, { role: 'pro', name: String(body.name || '').slice(0, 120), salonId: sid, mustChange: true, createdAt: Date.now() }, nid);
      await putDoc('privs', nid, null, { email, phone: String(body.phone || '') }, nid);
      if (body.lead) await mergeDoc('leads', String(body.lead), { status: 'convertido', salonId: sid }).catch(() => {});
      return json({ ok: true, uid: nid, salonId: sid, slug, pw, email });
    }

    if (act === 'reset_pw') {
      if (role !== 'master') return json({ error: 'Só o master pode fazer isso.' }, 403);
      const pw = tempPass();
      const { error } = await admin.auth.admin.updateUserById(String(body.uid), { password: pw });
      if (error) return json({ error: error.message }, 400);
      await mergeDoc('accounts', String(body.uid), { mustChange: true }).catch(() => {});
      const { data: au } = await admin.auth.admin.getUserById(String(body.uid));
      return json({ ok: true, pw, email: au?.user?.email || '' });
    }

    if (act === 'charge' || act === 'check') {
      if (act === 'check') {
        const ch = await getDoc('charges', String(body.chargeId));
        if (!ch) return json({ error: 'Cobrança não encontrada.' }, 404);
        if (!(role === 'master' || (role === 'pro' && prof?.salon_id === ch.salonId))) return json({ error: 'Sem permissão.' }, 403);
        if (ch.status === 'pago') return json({ ok: true, status: 'pago' });
        let pays: any[] = [];
        if (ch.mpId) pays = [await mp('/v1/payments/' + ch.mpId)];
        else pays = (await mp('/v1/payments/search?external_reference=' + encodeURIComponent(String(body.chargeId)))).results || [];
        const paid = pays.find((p) => p.status === 'approved');
        if (paid) { await settle(String(body.chargeId), paid); return json({ ok: true, status: 'pago' }); }
        return json({ ok: true, status: 'pendente' });
      }
      const sid = String(body.salonId || '');
      if (!(role === 'master' || (role === 'pro' && prof?.salon_id === sid))) return json({ error: 'Sem permissão.' }, 403);
      const s = await getDoc('salons', sid);
      if (!s) return json({ error: 'Loja não encontrada.' }, 404);
      const amount = Math.round(Number(s.price || 29.9) * 100) / 100;
      const method = body.method === 'link' ? 'link' : 'pix';
      const cid = 'ch_' + rid();
      const { data: proAcc } = await admin.from('profiles').select('id').eq('salon_id', sid).eq('role', 'pro').limit(1).maybeSingle();
      let payerEmail = 'cliente@velvet.app';
      if (proAcc?.id) { const { data: pu } = await admin.auth.admin.getUserById(proAcc.id); if (pu?.user?.email) payerEmail = pu.user.email; }
      const title = 'Velvet: assinatura mensal de ' + (s.name || 'loja');
      const hook = URL_ + '/functions/v1/mp-webhook';
      const doc: Record<string, unknown> = { salonId: sid, amount, method, status: 'pendente', title, createdAt: Date.now(), createdBy: uid };
      if (method === 'pix') {
        const p = await mp('/v1/payments', {
          method: 'POST', headers: { 'X-Idempotency-Key': cid },
          body: JSON.stringify({ transaction_amount: amount, description: title, payment_method_id: 'pix', payer: { email: payerEmail }, external_reference: cid, notification_url: hook,
            date_of_expiration: new Date(Date.now() + 3 * 864e5).toISOString().replace('Z', '-00:00') }),
        });
        const t = p.point_of_interaction?.transaction_data || {};
        Object.assign(doc, { mpId: String(p.id), qr: t.qr_code || '', qrB64: t.qr_code_base64 || '', link: t.ticket_url || '' });
      } else {
        const pref = await mp('/checkout/preferences', {
          method: 'POST',
          body: JSON.stringify({ items: [{ title, quantity: 1, unit_price: amount, currency_id: 'BRL' }], external_reference: cid, notification_url: hook,
            payer: { email: payerEmail }, back_urls: { success: SITE, failure: SITE, pending: SITE }, auto_return: 'approved',
            payment_methods: { excluded_payment_types: [{ id: 'ticket' }], installments: 1 } }),
        });
        Object.assign(doc, { prefId: String(pref.id), link: pref.init_point || '' });
      }
      await putDoc('charges', cid, sid, doc, null);
      return json({ ok: true, id: cid, ...doc });
    }

    if (act === 'delete_me') {
      if (role !== 'client') return json({ error: 'Para encerrar uma conta de lojista, fale com o suporte do Velvet.' }, 400);
      await admin.from('docs').delete().in('col', ['accounts', 'privs']).eq('id', uid);
      await admin.from('docs').delete().in('col', ['posts', 'comments']).eq('owner', uid);
      const { data: cl } = await admin.from('docs').select('id,data').eq('col', 'clients').eq('data->>accId', uid);
      for (const c of cl || []) await admin.from('docs').update({ data: { ...c.data, accId: '', email: '' } }).eq('col', 'clients').eq('id', c.id);
      const { data: files } = await admin.storage.from('media').list(uid);
      if (files?.length) await admin.storage.from('media').remove(files.map((f) => uid + '/' + f.name));
      const { error } = await admin.auth.admin.deleteUser(uid);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    return json({ error: 'Ação desconhecida.' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || 'Erro no servidor' }, 500);
  }
});
