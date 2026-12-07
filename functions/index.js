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

async function pushAdmins({ title, body, url }) {
  const admins = await db.collection('profiles').where('admin', '==', true).get();
  const uids = admins.docs.map((d) => d.id);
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
    });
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
    });
  }
});

// Curtidas e comentários nos informativos
async function ehAdmin(uid) {
  if (!uid) return false;
  const p = await db.collection('profiles').doc(uid).get();
  return p.exists && p.data().admin === true;
}
async function tituloInformativo(id) {
  try {
    const n = await db.collection('news').doc(id).get();
    return (n.exists && (n.data().title || n.data().titulo)) || 'informativo';
  } catch (e) { return 'informativo'; }
}

exports.avisarCurtida = onDocumentCreated({ document: 'news/{newsId}/likes/{uid}', region: REGION }, async (event) => {
  const { newsId, uid } = event.params;
  if (await ehAdmin(uid)) return;
  const d = event.data ? event.data.data() : {};
  const titulo = await tituloInformativo(newsId);
  await pushAdmins({
    title: 'Curtiram o informativo ',
    body: `${d.nome || 'Alguém'} curtiu "${titulo}".`,
    url: `/grao/#informativo/${newsId}`,
  });
});

exports.avisarComentario = onDocumentCreated({ document: 'news/{newsId}/comments/{cid}', region: REGION }, async (event) => {
  const { newsId } = event.params;
  const d = event.data ? event.data.data() : {};
  if (await ehAdmin(d.uid)) return;
  const titulo = await tituloInformativo(newsId);
  const texto = String(d.text || '').slice(0, 120);
  await pushAdmins({
    title: 'Novo comentário no informativo ',
    body: `${d.nome || 'Alguém'} em "${titulo}": ${texto}`,
    url: `/grao/#informativo/${newsId}`,
  });
});
