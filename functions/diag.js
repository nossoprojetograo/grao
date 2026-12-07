// Mostra quais permissões a chave tem (só nomes de permissões, sem segredos).
const admin = require('firebase-admin');
(async () => {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  const cred = admin.credential.cert(sa);
  const { access_token } = await cred.getAccessToken();
  const perms = ['firebaseextensions.instances.list','cloudfunctions.functions.create','cloudfunctions.functions.update','run.services.create','eventarc.triggers.create','artifactregistry.repositories.create','iam.serviceAccounts.actAs','serviceusage.services.enable','cloudbuild.builds.create','resourcemanager.projects.get'];
  const r = await fetch('https://cloudresourcemanager.googleapis.com/v1/projects/projeto-grao-c3b3d:testIamPermissions', { method: 'POST', headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ permissions: perms }) });
  const j = await r.json();
  const ok = new Set(j.permissions || []);
  console.log('status', r.status, j.error ? JSON.stringify(j.error.message) : '');
  const d = await fetch('https://firestore.googleapis.com/v1/projects/projeto-grao-c3b3d/databases/(default)', { headers: { Authorization: 'Bearer ' + access_token } });
  const dj = await d.json(); console.log('DB', d.status, dj.locationId, dj.type, dj.error ? dj.error.message : '');
  perms.forEach((p) => console.log((ok.has(p) ? 'TEM   ' : 'FALTA ') + p));
})();
