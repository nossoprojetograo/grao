// Avisos em tempo real para os administradores (notificação no celular).
// Dispara no mesmo instante em que o perfil de alguém muda:
//  - novo cadastro (regPending) → "Nova inscrição no Grão"
//  - parceiro tocou em contribuir (sinalPendente) → "Alguém quer contribuir"
//  - curtida ou comentário num informativo (feitos por quem não é admin)
// A rotina do GitHub (poll) continua existindo como reserva: ela só envia o que
// ainda estiver marcado como pendente, então nada é enviado duas vezes.
const { onDocumentWritten, onDocumentCreated } = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');
admin.initializeApp();
const db = admin.firestore();

const REGION = process.env.FUNCTION_REGION || 'southamerica-east1';
const APP_URL = '/grao/';
const SINAL_TXT = {
  clicou_cartao: 'tocou em contribuir por cartão',
  clicou_pix: 'tocou em contribuir por Pix',
  enviou_dados: 'enviou nome e e-mail para contribuir',
};

async function adminUids() {
  const admins = await db.collection('profiles').where('admin', '==', true).get();
  return admins.docs.map((d) => d.id);
}

// Envia o push para os aparelhos dessas pessoas e guarda o aviso no sininho delas
async function avisar(uids, { title, body, url }, item) {
  uids = [...new Set(uids)].filter(Boolean);
  if (!uids.length) return;
  if (item) {
    const agora = new Date().toISOString();
    await Promise.all(uids.map((u) => db.collection('profiles').doc(u).collection('notificacoes').add({ ...item, at: agora }).catch(() => {})));
  }
  const tokens = [];
  for (let i = 0; i < uids.length; i += 30) {
    const t = await db.collection('pushTokens').where('uid', 'in', uids.slice(i, i + 30)).get();
    t.docs.forEach((d) => tokens.push(d.id));
  }
  if (!tokens.length) return;
  const r = await admin.messaging().sendEachForMulticast({
    tokens,
    data: { title: String(title), body: String(body || ''), url: url || APP_URL },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } },
  });
  r.responses.forEach((resp, idx) => {
    const code = resp.error && resp.error.code;
    if (!resp.success && (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token')) {
      db.collection('pushTokens').doc(tokens[idx]).delete().catch(() => {});
    }
  });
}
async function pushAdmins(msg, item) { return avisar(await adminUids(), msg, item); }

exports.avisarAdmins = onDocumentWritten({ document: 'profiles/{uid}', region: REGION }, async (event) => {
  const antes = event.data.before.exists ? event.data.before.data() : {};
  const depois = event.data.after.exists ? event.data.after.data() : null;
  if (!depois) return;
  const ref = event.data.after.ref;

  // Novo cadastro aguardando aprovação
  if (depois.regPending === true && antes.regPending !== true && depois.status === 'pending') {
    await ref.update({ regPending: false }); // marca antes, para a rotina reserva não repetir
    const onde = depois.cidade ? ` (${depois.cidade})` : '';
    await pushAdmins({
      title: 'Nova inscrição no Grão ',
      body: `${depois.nome || 'Alguém'}${onde} quer participar. Toque para aceitar.`,
      url: '/grao/?aprovar=1',
    }, { tipo: 'cadastro', nome: depois.nome || 'Alguém' });
    return;
  }

  // Parceiro tocou em contribuir (administradores não contam)
  if (depois.sinalPendente === true && antes.sinalPendente !== true) {
    await ref.update({ sinalPendente: false });
    if (depois.admin) return;
    await pushAdmins({
      title: 'Alguém quer contribuir ',
      body: `${depois.nome || 'Um parceiro'} ${SINAL_TXT[depois.sinal] || 'demonstrou interesse'}. Toque para ver a jornada.`,
      url: '/grao/?jornada=1',
    }, { tipo: 'contribuir', nome: depois.nome || 'Um parceiro', texto: SINAL_TXT[depois.sinal] || 'demonstrou interesse' });
  }
});

// Curtidas e comentários nos informativos
async function tituloInformativo(id) {
  try {
    const n = await db.collection('news').doc(id).get();
    return (n.exists && n.data().name) || 'informativo';
  } catch (e) { return 'informativo'; }
}
const semAutor = (uids, autor) => uids.filter((u) => u && u !== autor);

exports.avisarCurtida = onDocumentCreated({ document: 'news/{newsId}/likes/{uid}', region: REGION }, async (event) => {
  const { newsId, uid } = event.params;
  const d = event.data ? event.data.data() : {};
  const titulo = await tituloInformativo(newsId);
  await avisar(semAutor(await adminUids(), uid), {
    title: 'Curtiram o informativo ',
    body: `${d.nome || 'Alguém'} curtiu "${titulo}".`,
    url: `/grao/#informativo/${newsId}`,
  }, { tipo: 'curtida', nome: d.nome || 'Alguém', titulo, newsId });
});

exports.avisarComentario = onDocumentCreated({ document: 'news/{newsId}/comments/{cid}', region: REGION }, async (event) => {
  const { newsId } = event.params;
  const d = event.data ? event.data.data() : {};
  const titulo = await tituloInformativo(newsId);
  const texto = String(d.text || '').slice(0, 120);
  const url = `/grao/#informativo/${newsId}`;
  const dono = d.parentUid && d.parentUid !== d.uid ? d.parentUid : null; // quem recebeu a resposta
  const admins = semAutor(await adminUids(), d.uid).filter((u) => u !== dono);
  await avisar(admins, {
    title: 'Novo comentário no informativo ',
    body: `${d.nome || 'Alguém'} em "${titulo}": ${texto}`,
    url,
  }, { tipo: 'comentario', nome: d.nome || 'Alguém', titulo, newsId, texto });
  if (dono) {
    await avisar([dono], {
      title: 'Responderam ao seu comentário ',
      body: `${d.nome || 'Alguém'}: ${texto}`,
      url,
    }, { tipo: 'resposta', nome: d.nome || 'Alguém', titulo, newsId, texto });
  }
});

exports.avisarCurtidaComentario = onDocumentCreated({ document: 'news/{newsId}/comments/{cid}/likes/{uid}', region: REGION }, async (event) => {
  const { newsId, cid, uid } = event.params;
  const d = event.data ? event.data.data() : {};
  const c = await db.collection('news').doc(newsId).collection('comments').doc(cid).get();
  const autor = c.exists ? c.data().uid : null;
  const titulo = await tituloInformativo(newsId);
  const url = `/grao/#informativo/${newsId}`;
  if (autor && autor !== uid) {
    await avisar([autor], { title: 'Curtiram o seu comentário ', body: `${d.nome || 'Alguém'} curtiu seu comentário em "${titulo}".`, url },
      { tipo: 'curtida-comentario', nome: d.nome || 'Alguém', titulo, newsId, seu: true });
  }
  const admins = semAutor(await adminUids(), uid).filter((u) => u !== autor);
  await avisar(admins, { title: 'Curtiram um comentário ', body: `${d.nome || 'Alguém'} curtiu um comentário em "${titulo}".`, url },
    { tipo: 'curtida-comentario', nome: d.nome || 'Alguém', titulo, newsId });
});
