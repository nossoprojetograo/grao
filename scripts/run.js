'use strict';
// Rotinas automáticas do Projeto Grão.
//   node run.js poll          -> a cada 15 min: boas-vindas, aviso de informativo, push de novidades
//   node run.js daily         -> 1x por dia: aniversários e pedidos de oração do mês
//   node run.js teste <tipo>  -> manda um exemplo SÓ para o e-mail da organização
//                                (tipos: boas-vindas, informativo, aniversario, aniversario-parceiro, oracoes, push)
// Segredos (GitHub → Settings → Secrets): BREVO_API_KEY e FIREBASE_SERVICE_ACCOUNT.

const emails = require('./emails');

const APP_URL = emails.APP_URL;
const SENDER = {
  email: process.env.SENDER_EMAIL || 'nossoprojetograo@gmail.com',
  name: process.env.SENDER_NAME || 'Família Baracho',
};
const TEST_TO = process.env.TEST_TO || SENDER.email;
const MESES = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

// ── Brevo ────────────────────────────────────────────────────────────────
async function brevoSend({ to, name, subject, html, text }) {
  const key = process.env.BREVO_API_KEY;
  if (!key) throw new Error('BREVO_API_KEY não definida');
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: SENDER,
      to: [{ email: to, name: name || undefined }],
      replyTo: { email: SENDER.email, name: SENDER.name },
      subject, htmlContent: html, textContent: text,
    }),
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

// ── Firebase ─────────────────────────────────────────────────────────────
function makeContext() {
  const admin = require('firebase-admin');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  return {
    db: admin.firestore(),
    messaging: admin.messaging(),
    auth: admin.auth(),
    now: () => new Date(),
    sendMail: brevoSend,
    pause: () => sleep(200),
  };
}

// Data de hoje em Maceió (YYYY-MM-DD), independente do relógio do servidor.
function hojeMaceio(now) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Maceio', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

async function parceiros(ctx, { incluirAdmin = false } = {}) {
  const snap = await ctx.db.collection('profiles').where('status', '==', 'approved').get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => p.email && p.emailOptOut !== true && (incluirAdmin || p.admin !== true));
}

async function mandar(ctx, p, tpl) {
  try {
    await ctx.sendMail({ to: p.email, name: p.nome, subject: tpl.subject, html: tpl.html, text: tpl.text });
    return true;
  } catch (e) {
    log(`  falhou para ${p.email}: ${e.message}`);
    return false;
  } finally {
    await ctx.pause();
  }
}

// ── Push ─────────────────────────────────────────────────────────────────
async function pushTodos(ctx, { title, body, url }) {
  // Administradores saem dos avisos aos parceiros: só recebem o que é de administração.
  const adm = await ctx.db.collection('profiles').where('admin', '==', true).get();
  const admUids = new Set(adm.docs.map((d) => d.id));
  const snap = await ctx.db.collection('pushTokens').get();
  const tokens = [...new Set(snap.docs.filter((d) => !admUids.has(d.data().uid)).map((d) => d.id))];
  return pushPara(ctx, tokens, { title, body, url });
}

async function pushAdmins(ctx, msg) {
  const admins = await ctx.db.collection('profiles').where('admin', '==', true).get();
  const uids = admins.docs.map((d) => d.id);
  const tokens = [];
  for (let i = 0; i < uids.length; i += 30) {
    const t = await ctx.db.collection('pushTokens').where('uid', 'in', uids.slice(i, i + 30)).get();
    t.docs.forEach((d) => tokens.push(d.id));
  }
  if (!tokens.length) { log('  nenhum aparelho de admin com notificação ativada.'); return { ok: 0, fail: 0 }; }
  return pushPara(ctx, tokens, msg);
}

async function pushPara(ctx, tokens, { title, body, url }) {
  let ok = 0, fail = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const lote = tokens.slice(i, i + 500);
    const r = await ctx.messaging.sendEachForMulticast({
      tokens: lote,
      data: { title: String(title), body: String(body || ''), url: url || APP_URL },
      webpush: { headers: { Urgency: 'high', TTL: '86400' } },
    });
    r.responses.forEach((resp, idx) => {
      if (resp.success) { ok++; return; }
      fail++;
      const code = resp.error && resp.error.code;
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
        ctx.db.collection('pushTokens').doc(lote[idx]).delete().catch(() => {});
      }
    });
  }
  log(`  push: ${ok} enviados, ${fail} falharam (${tokens.length} aparelhos)`);
  return { ok, fail };
}

// ── POLL (a cada 15 min) ────────────────────────────────────────────────
async function pollBoasVindas(ctx) {
  const snap = await ctx.db.collection('profiles').where('welcomePending', '==', true).get();
  for (const d of snap.docs) {
    const p = { id: d.id, ...d.data() };
    if (p.status !== 'approved' || !p.email) { await d.ref.update({ welcomePending: false }); continue; }
    log(`boas-vindas → ${p.email}`);
    const ok = p.emailOptOut === true ? true : await mandar(ctx, p, emails.welcome({ nome: p.nome, genero: p.genero }));
    if (ok) await d.ref.update({ welcomePending: false, welcomeSentAt: ctx.now().toISOString() });
  }
}

async function pollInformativos(ctx) {
  const snap = await ctx.db.collection('news').where('notifyPending', '==', true).get();
  for (const d of snap.docs) {
    const n = d.data();
    const lista = await parceiros(ctx);
    log(`informativo "${n.name}" → ${lista.length} parceiros`);
    let ok = 0, fail = 0;
    for (const p of lista) {
      (await mandar(ctx, p, emails.news({ nome: p.nome, titulo: n.name, resumo: n.summary, id: n.id || d.id }))) ? ok++ : fail++;
    }
    await pushTodos(ctx, { title: 'Novo informativo ', body: n.name, url: APP_URL + '#informativo/' + (n.id || d.id) });
    await d.ref.update({
      notifyPending: false, emailSent: true, emailSentAt: ctx.now().toISOString(),
      emailOk: ok, emailFail: fail,
    });
  }
}

async function pollNovidades(ctx) {
  const pr = await ctx.db.collection('prayers').where('pushPending', '==', true).get();
  if (!pr.empty) {
    const titulos = pr.docs.map((d) => d.data().title).filter(Boolean);
    await pushTodos(ctx, {
      title: pr.size === 1 ? 'Novo pedido de oração ' : `${pr.size} novos pedidos de oração `,
      body: titulos.slice(0, 2).join(' · '),
    });
    for (const d of pr.docs) await d.ref.update({ pushPending: false });
  }
  const tl = await ctx.db.collection('timeline').where('pushPending', '==', true).get();
  if (!tl.empty) {
    const titulos = tl.docs.map((d) => d.data().title).filter(Boolean);
    await pushTodos(ctx, {
      title: tl.size === 1 ? 'A Caminhada avançou' : 'A Caminhada ganhou novidades',
      body: titulos.slice(0, 2).join(' · '),
    });
    for (const d of tl.docs) await d.ref.update({ pushPending: false });
  }
  const an = await ctx.db.collection('announcements').where('pushPending', '==', true).get();
  for (const d of an.docs) {
    const a = d.data();
    await pushTodos(ctx, { title: a.title || 'O Grão foi atualizado', body: a.body || '' });
    await d.ref.update({ pushPending: false, sentAt: ctx.now().toISOString() });
  }
}

// Nova inscrição → avisa a família (push nos aparelhos dos admins) para aceitar pelo app
// Remoção completa de um parceiro (pedida no app): conta de login, aparelhos de aviso, perfil e ficha.
async function pollRemocoes(ctx) {
  const snap = await ctx.db.collection('profiles').where('removePending', '==', true).get();
  for (const d of snap.docs) {
    const uid = d.id;
    log(`removendo parceiro ${d.data().email || uid}`);
    if (ctx.auth) { try { await ctx.auth.deleteUser(uid); } catch (e) { if (e.code !== 'auth/user-not-found') { log('  não removeu o login: ' + e.message); continue; } } }
    const toks = await ctx.db.collection('pushTokens').where('uid', '==', uid).get();
    for (const t of toks.docs) await t.ref.delete();
    const fichas = await ctx.db.collection('parceiros_mensais').where('profileUid', '==', uid).get();
    for (const f of fichas.docs) await f.ref.delete();
    await d.ref.delete();
  }
}

async function pollInscricoes(ctx) {
  const snap = await ctx.db.collection('profiles').where('regPending', '==', true).get();
  if (snap.empty) return;
  const novos = snap.docs.map((d) => d.data()).filter((p) => p.status === 'pending');
  if (novos.length) {
    const nome = novos.length === 1 ? (novos[0].nome || 'Alguém') : `${novos.length} pessoas`;
    const onde = novos.length === 1 && novos[0].cidade ? ` (${novos[0].cidade})` : '';
    log(`nova inscrição: ${novos.map((p) => p.nome).join(', ')}`);
    await pushAdmins(ctx, { title: 'Nova inscrição no Grão ', body: `${nome}${onde} quer participar. Toque para aceitar.`, url: '/grao/?aprovar=1' });
  }
  for (const d of snap.docs) await d.ref.update({ regPending: false });
}

// Parceiro tocou em contribuir → avisa só os administradores
const SINAL_TXT = { clicou_cartao: 'tocou em contribuir por cartão', clicou_pix: 'tocou em contribuir por Pix', enviou_dados: 'enviou nome e e-mail para contribuir' };
async function pollSinais(ctx) {
  const snap = await ctx.db.collection('profiles').where('sinalPendente', '==', true).get();
  for (const d of snap.docs) {
    const p = d.data();
    if (!p.admin) {
      log(`sinal de parceria: ${p.nome} ${p.sinal}`);
      await pushAdmins(ctx, { title: 'Alguém quer contribuir ', body: `${p.nome || 'Um parceiro'} ${SINAL_TXT[p.sinal] || 'demonstrou interesse'}. Toque para ver a jornada.`, url: '/grao/?jornada=1' });
    }
    await d.ref.update({ sinalPendente: false });
  }
}

// Mantém em settings/avisosAdmins a lista de e-mails dos administradores (o app envia os avisos na hora)
async function sincronizarAdmins(ctx) {
  const snap = await ctx.db.collection('profiles').where('admin', '==', true).get();
  const emails = [...new Set(snap.docs.map((d) => d.data()).filter((p) => p.status === 'approved' && p.email && p.email !== 'admin@grao.com').map((p) => p.email))];
  await ctx.db.collection('settings').doc('avisosAdmins').set({ emails, atualizado: new Date().toISOString() });
  log(`admins sincronizados: ${emails.length}`);
}

async function poll(ctx) {
  await sincronizarAdmins(ctx);
  await pollRemocoes(ctx);
  await pollInscricoes(ctx);
  await pollSinais(ctx);
  await pollBoasVindas(ctx);
  await pollInformativos(ctx);
  await pollNovidades(ctx);
}

// ── DIÁRIO (1x por dia, 8h em Maceió) ───────────────────────────────────
function ehAniversarioHoje(nascimento, hoje) {
  // nascimento "YYYY-MM-DD"; hoje "YYYY-MM-DD"
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nascimento || '')) return false;
  const md = nascimento.slice(5), hojeMd = hoje.slice(5);
  if (md === hojeMd) return true;
  // 29/fev em ano não bissexto → comemora em 28/fev
  const ano = Number(hoje.slice(0, 4));
  const bissexto = (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0;
  return md === '02-29' && hojeMd === '02-28' && !bissexto;
}

async function aniversarios(ctx) {
  const hoje = hojeMaceio(ctx.now());
  const ano = Number(hoje.slice(0, 4));
  const jaTratados = new Set(); // e-mails de quem faz aniversário hoje (evita mandar duas vezes)
  const lista = await parceiros(ctx);
  for (const p of lista) {
    if (!ehAniversarioHoje(p.nascimento, hoje)) continue;
    jaTratados.add(String(p.email).toLowerCase());
    if (p.birthdayEmailYear === ano) continue;
    log(`aniversário → ${p.email}`);
    if (await mandar(ctx, p, emails.birthday({ nome: p.nome }))) {
      await ctx.db.collection('profiles').doc(p.id).update({ birthdayEmailYear: ano });
    }
  }
  // parceiros de perto cadastrados na ficha (podem não ter conta no app)
  const fichas = await ctx.db.collection('parceiros_mensais').get();
  for (const d of fichas.docs) {
    const f = d.data();
    if (!f.email || f.emailOptOut === true || !ehAniversarioHoje(f.nascimento, hoje)) continue;
    if (jaTratados.has(String(f.email).toLowerCase())) { continue; }
    jaTratados.add(String(f.email).toLowerCase());
    if (f.birthdayEmailYear === ano) continue;
    log(`aniversário (ficha) → ${f.email}`);
    if (await mandar(ctx, { email: f.email, nome: f.nome }, emails.birthday({ nome: f.nome }))) {
      await d.ref.update({ birthdayEmailYear: ano });
    }
  }
}

// ── Aviso para a FAMÍLIA: aniversário de parceiro de perto, do cônjuge e dos filhos ──
function somarDias(dataStr, dias) {
  const [y, m, d] = dataStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + dias));
  return t.toISOString().slice(0, 10);
}
function datasDaFicha(f) {
  const nome = f.nome || 'Parceiro';
  const out = [];
  if (f.nascimento) out.push({ quem: nome, rel: '', nasc: f.nascimento });
  if (f.conjuge && f.conjuge.nascimento) out.push({ quem: f.conjuge.nome || 'Cônjuge', rel: `cônjuge de ${nome}`, nasc: f.conjuge.nascimento });
  (f.filhos || []).forEach((x) => { if (x && x.nascimento) out.push({ quem: x.nome || 'Filho(a)', rel: `filho(a) de ${nome}`, nasc: x.nascimento }); });
  return out;
}
const vale = (f) => !f.arquivado && (f.categoria !== 'inscrito' || f.destaque === true);
async function alertaFamilia(ctx) {
  const hoje = hojeMaceio(ctx.now());
  const ref = ctx.db.collection('system').doc('state');
  const st = await ref.get();
  const estado = st.exists ? st.data() : {};
  if (estado.lastFamilyAlert === hoje) return; // já avisou hoje
  const em7 = somarDias(hoje, 7);
  const itens = [];
  const fichas = await ctx.db.collection('parceiros_mensais').get();
  for (const d of fichas.docs) {
    const f = d.data();
    if (!vale(f)) continue;
    for (const a of datasDaFicha(f)) {
      const nasc = Number(a.nasc.slice(0, 4));
      if (ehAniversarioHoje(a.nasc, hoje)) itens.push({ quando: 'hoje', quem: a.quem, rel: a.rel, idade: Number(hoje.slice(0, 4)) - nasc, parceiro: f });
      else if (ehAniversarioHoje(a.nasc, em7)) itens.push({ quando: 'em 7 dias', quem: a.quem, rel: a.rel, idade: Number(em7.slice(0, 4)) - nasc, parceiro: f });
    }
  }
  if (itens.length) {
    const tpl = emails.familyBirthdays({ itens });
    log(`aviso de aniversário para a família: ${itens.map((i) => i.quem).join(', ')}`);
    try {
      await ctx.sendMail({ to: SENDER.email, name: SENDER.name, subject: tpl.subject, html: tpl.html, text: tpl.text });
    } catch (e) { log('  falhou o e-mail para a família: ' + e.message); return; }
    const hojeNomes = itens.filter((i) => i.quando === 'hoje').map((i) => i.quem);
    const em7Nomes = itens.filter((i) => i.quando !== 'hoje').map((i) => i.quem);
    const corpo = [hojeNomes.length ? 'Hoje: ' + hojeNomes.join(', ') : '', em7Nomes.length ? 'Em 7 dias: ' + em7Nomes.join(', ') : ''].filter(Boolean).join(' · ');
    await pushAdmins(ctx, { title: 'Aniversário de parceiro ', body: corpo });
  }
  await ref.set({ lastFamilyAlert: hoje }, { merge: true });
}

async function oracoesDoMes(ctx) {
  const hoje = hojeMaceio(ctx.now());
  const mesChave = hoje.slice(0, 7); // YYYY-MM
  const ref = ctx.db.collection('system').doc('state');
  const st = await ref.get();
  const estado = st.exists ? st.data() : {};
  if (!estado.lastMonthlyPrayer) {
    // primeira vez: só marca o mês atual, para não mandar fora de hora. O primeiro envio é no mês seguinte.
    await ref.set({ lastMonthlyPrayer: mesChave }, { merge: true });
    log(`orações do mês: inicializado em ${mesChave}, primeiro envio no próximo mês`);
    return;
  }
  if (estado.lastMonthlyPrayer === mesChave) return;
  const snap = await ctx.db.collection('prayers').get();
  const itens = snap.docs.map((d) => d.data()).filter((p) => p.title);
  const mes = MESES[Number(mesChave.slice(5)) - 1];
  if (itens.length) {
    const lista = await parceiros(ctx);
    log(`orações de ${mes} → ${lista.length} parceiros`);
    for (const p of lista) await mandar(ctx, p, emails.prayers({ nome: p.nome, mes, itens }));
  }
  await ref.set({ lastMonthlyPrayer: mesChave }, { merge: true });
}

// ── Resumo semanal (segunda-feira): quem cuidar, aniversários, boas-vindas e inscrições ──
function proximoContato(f) {
  if (f.proximoContato) return f.proximoContato;
  const t = f.timestamp || f.fichaAt;
  return t ? somarDias(hojeMaceio(new Date(t)), 2) : null;
}
async function resumoSemanal(ctx) {
  const hoje = hojeMaceio(ctx.now());
  const [y, m, d] = hoje.split('-').map(Number);
  if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() !== 1) return; // só segunda
  const ref = ctx.db.collection('system').doc('state');
  const st = await ref.get();
  if ((st.exists ? st.data() : {}).lastWeeklyDigest === hoje) return;
  const lim = somarDias(hoje, 7);
  const cuidar = [], aniversarios = [];
  const fichas = await ctx.db.collection('parceiros_mensais').get();
  for (const doc of fichas.docs) {
    const f = doc.data();
    if (f.arquivado) continue;
    const p = proximoContato(f);
    if (p && p <= lim) {
      const dias = Math.round((Date.parse(p) - Date.parse(hoje)) / 86400000);
      const ult = (f.contatos || []).slice(-1)[0];
      cuidar.push({ destaque: f.destaque === true, nome: (f.destaque ? ' ' : '') + (f.nome || 'Parceiro'), phone: f.phone, dias, quando: dias < 0 ? `atrasado ${-dias} dias` : dias === 0 ? 'hoje' : `em ${dias} dias`, nota: ult && ult.nota });
    }
    for (const a of vale(f) ? datasDaFicha(f) : []) {
      for (let i = 0; i <= 7; i++) {
        const dia = somarDias(hoje, i);
        if (ehAniversarioHoje(a.nasc, dia)) aniversarios.push({ quem: a.quem, rel: a.rel, quando: i === 0 ? 'hoje' : i === 1 ? 'amanhã' : `em ${i} dias` });
      }
    }
  }
  cuidar.sort((a, b) => (a.dias - b.dias) || (Number(b.destaque) - Number(a.destaque)));
  const perfis = await ctx.db.collection('profiles').get();
  const quinze = somarDias(hoje, -14);
  const boasVindas = [], pendentes = [];
  perfis.docs.forEach((x) => {
    const p = x.data();
    if (p.status === 'pending') pendentes.push({ nome: p.nome, cidade: p.cidade });
    else if (p.status === 'approved' && !p.admin && p.whatsapp && !p.waWelcomeAt && String(p.approvedAt || '') >= quinze) boasVindas.push({ nome: p.nome, phone: p.whatsapp });
  });
  const total = cuidar.length + aniversarios.length + boasVindas.length + pendentes.length;
  if (total) {
    const tpl = emails.weeklyCare({ cuidar: cuidar.slice(0, 15), aniversarios, boasVindas, pendentes });
    log(`resumo semanal: ${total} itens`);
    try { await ctx.sendMail({ to: SENDER.email, name: SENDER.name, subject: tpl.subject, html: tpl.html, text: tpl.text }); }
    catch (e) { log('  falhou o resumo semanal: ' + e.message); return; }
    await pushAdmins(ctx, { title: 'Semana de cuidado ', body: [cuidar.length ? `${cuidar.length} para conversar` : '', pendentes.length ? `${pendentes.length} inscrição(ões)` : '', boasVindas.length ? `${boasVindas.length} boas-vindas` : ''].filter(Boolean).join(' · ') || 'Veja o resumo no e-mail.' });
  }
  await ref.set({ lastWeeklyDigest: hoje }, { merge: true });
}

async function daily(ctx) {
  await aniversarios(ctx);
  await alertaFamilia(ctx);
  await resumoSemanal(ctx);
  await oracoesDoMes(ctx);
}

// ── TESTE (só para o e-mail da organização) ─────────────────────────────
async function teste(ctx, tipo) {
  const alvo = { email: TEST_TO, nome: 'Bruno', genero: 'M' };
  const exemplos = {
    'boas-vindas': () => emails.welcome({ nome: alvo.nome, genero: 'M' }),
    informativo: () => emails.news({ nome: alvo.nome, titulo: 'Quinto informativo', resumo: 'Exemplo de resumo do informativo, como vai aparecer no e-mail.' }),
    aniversario: () => emails.birthday({ nome: alvo.nome }),
    'aniversario-parceiro': () => emails.familyBirthdays({ itens: [
      { quando: 'hoje', quem: 'Maria Souza', rel: '', idade: 52, parceiro: { phone: '(82) 99999-0000', email: 'maria@exemplo.com', endereco: 'Rua das Flores, 10, Ponta Verde', cidade: 'Maceió, AL', valor: 'R$ 100', oracao: 'Saúde do marido e a faculdade do filho.', notas: 'Gosta de café e de livros.' } },
      { quando: 'em 7 dias', quem: 'Pedro', rel: 'filho(a) de Maria Souza', idade: 9, parceiro: { phone: '(82) 99999-0000' } } ] }),
    oracoes: () => emails.prayers({ nome: alvo.nome, mes: MESES[ctx.now().getMonth()], itens: [
      { title: 'Direção clara', body: 'Pela confirmação do campo entre os povos não alcançados.' },
      { title: 'Nossa família', body: 'Pela saúde e pelo cuidado de cada um de nós.' } ] }),
  };
  if (tipo === 'push') {
    await pushAdmins(ctx, { title: 'Teste do Grão ', body: 'Se você está vendo isto, as notificações funcionam.' });
    return;
  }
  if (!exemplos[tipo]) throw new Error('Tipo de teste desconhecido: ' + tipo);
  const tpl = exemplos[tipo]();
  tpl.subject = '[TESTE] ' + tpl.subject;
  await ctx.sendMail({ to: alvo.email, name: alvo.nome, subject: tpl.subject, html: tpl.html, text: tpl.text });
  log(`E-mail de teste (${tipo}) enviado para ${alvo.email}`);
}

// Só leitura: mostra o que existe no banco (informativos, linha do tempo, orações), sem fotos.
async function inspecionar(ctx) {
  const cortar = (v) => (typeof v === 'string' && v.length > 9000 ? v.slice(0, 9000) + '… [' + v.length + ' caracteres]' : v);
  for (const col of ['news', 'timeline', 'prayers', 'announcements']) {
    const snap = await ctx.db.collection(col).get();
    log(`\n=== ${col}: ${snap.size} documento(s)`);
    snap.docs.forEach((d) => {
      const o = d.data(), r = {};
      Object.keys(o).forEach((k) => {
        const v = o[k];
        if (k === 'photos' || k === 'photoUrls') r[k] = Array.isArray(v) ? v.length + ' foto(s)' : typeof v;
        else if (v && typeof v.toDate === 'function') r[k] = v.toDate().toISOString();
        else r[k] = Array.isArray(v) ? v.map(cortar) : cortar(v);
      });
      log(d.id, JSON.stringify(r, null, 1));
    });
  }
}

// Tira dos acompanhamentos quem é administrador (Bruno, Malu e quem mais for admin).
async function arquivarAdmins(ctx) {
  const adm = await ctx.db.collection('profiles').where('admin', '==', true).get();
  const uids = new Set(adm.docs.map((d) => d.id));
  const emails = new Set(adm.docs.map((d) => String(d.data().email || '').toLowerCase()).filter(Boolean));
  const fichas = await ctx.db.collection('parceiros_mensais').get();
  log(`fichas: ${fichas.size} · admins: ${[...emails].join(', ')}`);
  let n = 0;
  for (const d of fichas.docs) {
    const f = d.data();
    const ehAdmin = uids.has(f.profileUid) || emails.has(String(f.email || '').toLowerCase()) || /^bruno\b.*\b(baracho|ramires)\b/i.test(String(f.nome || '').trim());
    log(`${ehAdmin ? 'ARQUIVA' : 'mantém '} ${d.id} · ${f.nome} · ${f.email || ''} · ${f.categoria || ''}${f.arquivado ? ' (já arquivada)' : ''}`);
    if (ehAdmin && !f.arquivado) { await d.ref.update({ arquivado: true, categoria: 'admin' }); n++; }
  }
  log(`arquivadas agora: ${n}`);
}

// Atualiza o texto, as fotos e os pedidos de um informativo já publicado, sem mexer nos avisos.
async function publicarInformativo(ctx) {
  const fs = require('fs'), path = require('path');
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'informativo-quarto.json'), 'utf8'));
  const ref = ctx.db.collection('news').doc(String(doc.id));
  const antes = await ref.get();
  if (!antes.exists) throw new Error('Informativo ' + doc.id + ' não encontrado');
  const FV = require('firebase-admin').firestore.FieldValue;
  await ref.set({ name: doc.name, date: doc.date, summary: doc.summary, resumoCurto: doc.resumoCurto || '', content: doc.content, photos: doc.photos, prayers: doc.prayers, sign: doc.sign, tags: doc.tags || [], isNew: true, contentHtml: FV.delete(), updatedAt: ctx.now().toISOString() }, { merge: true });
  log('Informativo atualizado:', doc.name, '| fotos:', doc.photos.length, '| e-mail já enviado antes:', !!antes.data().emailSent);
}

// Deixa a lista de motivos de oração enxuta (sem repetidos ou parecidos), espelhando o Quarto Informativo.
async function organizarOracoes(ctx) {
  const col = ctx.db.collection('prayers');
  const now = new Date().toISOString();
  const upd = {
    '1785976722739': { title: 'Caminhada com as agências', body: 'Por discernimento e sabedoria nas decisões junto às agências missionárias (APMT e Pioneiros).', icon: 'igl' },
    '1785976747626': { title: 'Tom e Cauê', body: 'Agradecemos pelo novo ano do Tom e pela chegada do Cauê. Pedimos saúde, crescimento e cuidado por toda a nossa família.', icon: 'if' },
    '1785976824612': { title: 'Reforma e vida da IPT', body: 'Pela reforma da igreja, para que tudo caminhe bem e Deus viabilize os recursos, e pela vida da igreja enquanto nos reunimos nas casas.', icon: 'ih' },
  };
  for (const [id, v] of Object.entries(upd)) { await col.doc(id).set(v, { merge: true }); log('atualizado', id, v.title); }
  const novos = [
    ['1786100000001', { title: 'Liberação do trabalho da Malu', body: 'Pela liberação do trabalho para a semana de formação, para que o pedido seja feito em paz e na hora certa.', icon: 'ihands' }],
    ['1786100000002', { title: 'Viagens e provisão', body: 'Pelas viagens a Recife e a Campinas e pela provisão para cada etapa, inclusive o Estágio Transcultural.', icon: 'im' }],
    ['1786100000003', { title: 'Pastorado e ordenação do Bruno', body: 'Pelo pastorado na IPT, pela ordenação e pelas reuniões do sínodo e do presbitério.', icon: 'ihrt' }],
  ];
  for (const [id, v] of novos) { await col.doc(id).set({ ...v, createdAt: now }, { merge: true }); log('criado', id, v.title); }
  for (const id of ['1785976759050', '1785976788659', '1786004724614']) { await col.doc(id).delete(); log('removido', id); }
}

async function main() {
  const [modo, tipo] = process.argv.slice(2);
  const ctx = makeContext();
  if (modo === 'poll') await poll(ctx);
  else if (modo === 'daily') await daily(ctx);
  else if (modo === 'teste') await teste(ctx, tipo);
  else if (modo === 'inspecionar') await inspecionar(ctx);
  else if (modo === 'publicar-informativo') await publicarInformativo(ctx);
  else if (modo === 'organizar-oracoes') await organizarOracoes(ctx);
  else if (modo === 'sincronizar-admins') await sincronizarAdmins(ctx);
  else if (modo === 'arquivar-admins') await arquivarAdmins(ctx);
  else throw new Error('Uso: node run.js poll | daily | teste <tipo>');
}

module.exports = { pollRemocoes, resumoSemanal, pollInscricoes, poll, daily, teste, ehAniversarioHoje, hojeMaceio, aniversarios, alertaFamilia, oracoesDoMes };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
}
