import {parseBank} from './parse-bank.mjs';
import {hqcCommitBank} from './bank-commit.mjs';
// ─────────────────────────────────────────────────────────────────────────────
// Cloudflare Worker — hqccssbf-admin
//
// Reçoit une mutation (ajout / modification / suppression de question) depuis
// admin.html, l'applique sur questions.js via l'API GitHub, et renvoie le
// nouveau SHA + le prochain ID libre.
//
// Avantage : le client n'envoie que ~2 Ko (la mutation) au lieu de ~1,25 Mo
// (questions.js complet en base64). Le Worker lit et écrit GitHub en
// server-to-server (rapide) — publication en ~1-2 s au lieu de 30-35 s.
//
// Secrets Cloudflare (wrangler secret put) :
//   GITHUB_PAT    — Personal Access Token GitHub (scope repo)
//   WORKER_SECRET — Clé partagée avec admin.html pour authentifier les appels
// ─────────────────────────────────────────────────────────────────────────────

const OWNER  = 'sbergeronencp002';
const REPO   = 'hqccssbf';
const BRANCH = 'main';
const QUESTIONS_PATH = 'questions.js';
const BACKUPS_PATH   = 'backups';
const BACKUPS_KEEP   = 20;

// ── Sérialiseur (copie EXACTE de questions-io.js — ne pas modifier sans répercuter
//    le changement dans questions-io.js ET tools/apply-mutation.mjs. Les trois copies
//    avaient divergé — seuil one-line, indentation et présence du test _isFlat — ce qui
//    provoquait un reformatage complet de questions.js à chaque alternance de voie de
//    publication (Worker vs admin.html/documents.html). Resynchronisé le 2026-07-09.) ──

function _isScalar(v) {
  return v === null || v === undefined || v === false || v === true || typeof v === 'number' || typeof v === 'string';
}

// Objet plat = toutes les valeurs sont scalaires (pas d'imbrication)
function _isFlat(v) {
  if(_isScalar(v)) return true;
  if(Array.isArray(v) || typeof v !== 'object' || v === null) return false;
  return Object.values(v).every(_isScalar);
}

// Sérialise récursivement une valeur JS en code source compact (sans indentation).
// Les objets et tableaux dont la représentation tient en ≤ 500 chars sont mis sur
// une seule ligne ; sinon ils sont éclatés avec une indentation minimale (1 espace).
function serializeValue(v, indent=0) {
  const pad = ' '.repeat(indent);
  const pad1 = ' '.repeat(indent+1);
  if(_isScalar(v)) return v === null || v === undefined ? 'null' : typeof v === 'string' ? JSON.stringify(v) : String(v);
  if(Array.isArray(v)) {
    if(!v.length) return '[]';
    const items = v.map(i => serializeValue(i, indent+1));
    const oneLine = '[' + items.join(', ') + ']';
    if(oneLine.length <= 500) return oneLine;
    return '[\n' + items.map(i => pad1 + i).join(',\n') + '\n' + pad + ']';
  }
  // Objet
  const entries = Object.entries(v);
  if(!entries.length) return '{}';
  const fmtKey = k => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
  const pairs = entries.map(([k,val]) => fmtKey(k) + ': ' + serializeValue(val, indent+1));
  const oneLine = '{' + pairs.join(', ') + '}';
  if(oneLine.length <= 500) return oneLine;
  return '{\n' + pairs.map(p => pad1 + p).join(',\n') + '\n' + pad + '}';
}

// Garantit que toute image référencée par une question possède une entrée IMAGE_DB.
function ensureImageDbComplete(questions, imageDb) {
  questions.forEach(q => {
    q.documents?.forEach(d => d.cols?.forEach(c => {
      if(c.ref && !imageDb[c.ref]) imageDb[c.ref] = { src: 'images/' + c.ref };
    }));
    if(q.reponse?.ref && !imageDb[q.reponse.ref]) imageDb[q.reponse.ref] = { src: 'images/' + q.reponse.ref };
  });
}

// Reconstruit le fichier questions.js complet (REGLETTES + IMAGE_DB + QUESTIONS).
function generateQuestionsJs(questions, reglettes, imageDb) {
  ensureImageDbComplete(questions, imageDb);
  let out = 'const REGLETTES = {\n';
  out += Object.entries(reglettes).map(([k,v]) => `${JSON.stringify(k)}: ${serializeValue(v,0)}`).join(',\n');
  out += '\n}\n\nconst IMAGE_DB = {\n';
  out += Object.entries(imageDb).map(([k,v]) => `${JSON.stringify(k)}: ${serializeValue(v,0)}`).join(',\n');
  out += '\n}\n\nconst QUESTIONS = [\n';
  out += questions.map(q => serializeValue(q,0)).join(',\n');
  out += '\n]\n';
  return out;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function utf8b64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  bytes.forEach(b => binary += String.fromCharCode(b));
  return btoa(binary);
}

function b64utf8(b64) {
  const binary = atob(b64.replace(/\n/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': 'https://sbergeronencp002.github.io',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function errResp(msg, status = 400) {
  return jsonResp({ ok: false, error: msg }, status);
}

// Comparaison à temps constant : le secret est statique (pas de rotation automatique,
// voir CLAUDE.md) et cet endpoint est public (CORS *) — une comparaison `===` naïve
// laisse fuir la longueur du préfixe correct via le temps de réponse.
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Validation minimale du payload — cet endpoint écrit directement sur `main` sans revue
// humaine ; un payload malformé (id non conforme, champs manquants/de mauvais type)
// pourrait sinon corrompre questions.js ou casser le rendu public pour tous les élèves.
function validateQuestionPayload(q) {
  if (typeof q !== 'object' || q === null) return 'question invalide';
  if (typeof q.id !== 'string' || !/^Q\d+$/.test(q.id)) return 'question.id invalide (attendu "Q" suivi de chiffres)';
  if (typeof q.oi !== 'string' || !q.oi) return 'question.oi manquant';
  if (q.niveau !== 3 && q.niveau !== 4) return 'question.niveau invalide (attendu 3 ou 4)';
  if (typeof q.periode !== 'string' || !q.periode) return 'question.periode manquant';
  if (typeof q.enonce !== 'string') return 'question.enonce manquant';
  if (q.documents !== undefined && !Array.isArray(q.documents)) return 'question.documents doit être un tableau';
  if (q.aspects !== undefined && !Array.isArray(q.aspects)) return 'question.aspects doit être un tableau';
  return null;
}

// ── Fetch questions.js depuis GitHub ─────────────────────────────────────────

async function fetchQuestionsRaw(token) {
  const resp = await fetch(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${QUESTIONS_PATH}`,
    { headers: { Authorization: `token ${token}`, 'User-Agent': 'hqccssbf-worker' }, cache: 'no-store' }
  );
  if (!resp.ok) throw new Error('GitHub fetch ' + resp.status);
  const data = await resp.json();
  const sha = data.sha;
  let content;
  if (data.content) {
    content = b64utf8(data.content);
  } else if (data.download_url) {
    const raw = await fetch(data.download_url + '?t=' + Date.now(), { cache: 'no-store' });
    if (!raw.ok) throw new Error('GitHub download ' + raw.status);
    content = await raw.text();
  } else {
    throw new Error('Réponse inattendue de GitHub');
  }
  return { sha, content };
}

// Comme fetchQuestionsRaw, mais confirme la fraîcheur par une courte double lecture
// rapprochée (même SHA deux fois) avant de continuer — voir la section « Latence de
// propagation de l'API GitHub » de CLAUDE.md : les réplicas de lecture de l'API Contents
// peuvent rester en retard jusqu'à ~35 s, et une lecture unique risque alors de servir de
// base à un PUT qui écrase silencieusement une écriture plus récente sans même déclencher
// de conflit 409 (les deux lectures/écritures touchant alors le même réplica en retard).
// Contrairement aux voies client (fetchFreshStateStable / rvFetchStableQuestionsJs /
// fetchStableQuestionsJs, qui réessaient jusqu'à 45 s), le Worker existe pour rester rapide
// (~1-2 s) — on borne donc l'attente à 2 confirmations rapprochées (4 s max) plutôt qu'une
// boucle longue : ça réduit sensiblement la fenêtre de risque sans sacrifier l'essentiel de
// l'avantage de vitesse qui justifie l'existence même du Worker.
async function fetchQuestionsRawStable(token) {
  let last = await fetchQuestionsRaw(token);
  for (let i = 0; i < 2; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const again = await fetchQuestionsRaw(token);
    if (again.sha === last.sha) return again;
    last = again;
  }
  return last; // meilleur effort après 3 lectures — n'attend pas indéfiniment
}

// ── Backup + élagage (fire-and-forget via ctx.waitUntil) ─────────────────────

async function doBackupAndPrune(token, content) {
  const ts = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const backupName = `questions-${ts}.js`;

  // Écrire le backup
  await fetch(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${BACKUPS_PATH}/${backupName}`,
    {
      method: 'PUT',
      headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'hqccssbf-worker' },
      body: JSON.stringify({ message: `Backup auto ${ts}`, content: utf8b64(content), branch: BRANCH }),
    }
  ).catch(() => {});

  // Élaguer les anciens backups
  try {
    const listResp = await fetch(
      `https://api.github.com/repos/${OWNER}/${REPO}/contents/${BACKUPS_PATH}?ref=${BRANCH}&t=${Date.now()}`,
      { headers: { Authorization: `token ${token}`, 'User-Agent': 'hqccssbf-worker' }, cache: 'no-store' }
    );
    if (!listResp.ok) return;
    const files = await listResp.json();
    const backups = files
      .filter(f => f.name.startsWith('questions-') && f.name.endsWith('.js'))
      .sort((a, b) => b.name.localeCompare(a.name));
    const toDelete = backups.slice(BACKUPS_KEEP);
    for (const f of toDelete) {
      await fetch(
        `https://api.github.com/repos/${OWNER}/${REPO}/contents/${BACKUPS_PATH}/${encodeURIComponent(f.name)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'hqccssbf-worker' },
          body: JSON.stringify({ message: `Élaguer backup ${f.name}`, sha: f.sha, branch: BRANCH }),
        }
      ).catch(() => {});
    }
  } catch (_) {}
}

// ── Handler principal ─────────────────────────────────────────────────────────

const _INDEX_FIELDS = ['id','niveau','oi','periode','points','soustag','aspects','enonce','updatedAt'];
function generateIndexJs(questions) {
  const slim = questions.map(q => {
    const s = {};
    _INDEX_FIELDS.forEach(k => { if(q[k] !== undefined) s[k] = q[k]; });
    return s;
  });
  return 'const QUESTIONS = [\n' + slim.map(q => serializeValue(q,0)).join(',\n') + '\n]\n';
}

// Limite locale par instance ; une protection Cloudflare distribuée reste à configurer.
const hits=new Map();
function allowed(key) {
 const now=Date.now(),windowMs=60000;
 if(hits.size>2000) for(const [k,v] of hits)if(now-v.start>=windowMs)hits.delete(k);
 if(hits.size>=2000&&!hits.has(key))return false;
 let v=hits.get(key);if(!v||now-v.start>=windowMs)v={start:now,count:0};
 if(v.count>=20)return false;v.count++;hits.set(key,v);return true;
}
async function readBounded(request,max) {
 const reader=request.body?.getReader();if(!reader)throw new Error('JSON invalide');
 let size=0;const chunks=[];
 try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max){await reader.cancel();const e=new Error('Payload trop volumineux');e.status=413;throw e;}chunks.push(value);}}
 finally{reader.releaseLock();}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
 return JSON.parse(new TextDecoder().decode(bytes));
}
function safeObject(value,depth=0) {
 if(depth>40)return false;
 if(value===null||typeof value!=='object')return true;
 return Object.keys(value).every(k=>!['__proto__','prototype','constructor'].includes(k)&&safeObject(value[k],depth+1));
}
async function handlePublish(request, env, ctx) {
  if(request.headers.get('origin') && request.headers.get('origin')!=='https://sbergeronencp002.github.io')return errResp('Origine non autorisée',403);
  if(!allowed(request.headers.get('cf-connecting-ip')||'unknown'))return errResp('Trop de requêtes',429);
  const MAX_BODY_BYTES=100*1024;
  if(Number(request.headers.get('content-length'))>MAX_BODY_BYTES)return errResp('Payload trop volumineux',413);
  let body;try{body=await readBounded(request,MAX_BODY_BYTES);}catch(e){return errResp(e.status===413?'Payload trop volumineux':'JSON invalide',e.status||400);}
  if(!body||typeof body!=='object'||Array.isArray(body)||!safeObject(body))return errResp('JSON invalide');
  const {secret,action,question,reglette,editingId,expectedQuestion}=body;
  if(!secret||!timingSafeEqual(secret,env.WORKER_SECRET))return errResp('Non autorisé',401);
  if(!['upsert','delete'].includes(action)||typeof question?.id!=='string'||!/^Q[1-9]\d*$/.test(question.id))return errResp('Action ou identifiant invalide');
  if(editingId&&editingId!==question.id)return errResp('Identifiant modifié',409);
  if(action==='upsert'){
    if(!reglette||typeof reglette!=='object'||Array.isArray(reglette)||reglette.oi!==question.oi)return errResp('Réglette invalide');
    const invalid=validateQuestionPayload(question);if(invalid)return errResp(invalid);
    if(!question.enonce.trim()||!Number.isInteger(question.points)||question.points<1||question.points>3)return errResp('Énoncé ou points invalides');
  }
  const token=env.GITHUB_PAT;
  try {
    const {sha,content}=await fetchQuestionsRaw(token);
    const {QUESTIONS,REGLETTES,IMAGE_DB}=parseBank(content);
    const idx=QUESTIONS.findIndex(q=>q.id===question.id);
    if(action==='delete'||editingId){
      if(idx<0||!expectedQuestion||JSON.stringify(QUESTIONS[idx])!==JSON.stringify(expectedQuestion))return errResp('Question modifiée depuis son ouverture. Rechargez avant de publier.',409);
    }else if(idx>=0)return errResp('Identifiant déjà utilisé',409);
    if(action==='delete'){QUESTIONS.splice(idx,1);delete REGLETTES[question.id];}
    else {if(idx<0)QUESTIONS.push(question);else QUESTIONS[idx]=question;REGLETTES[question.id]=reglette;}
    const message=action==='delete'?'Supprimer '+question.id:(editingId?'Modifier ':'Ajouter ')+question.id+' — '+question.oi;
    const result=await hqcCommitBank({token,expectedSha:sha,bank:generateQuestionsJs(QUESTIONS,REGLETTES,IMAGE_DB),index:generateIndexJs(QUESTIONS),message,request:(url,opts)=>fetch(url,{...opts,headers:{...opts.headers,'User-Agent':'hqccssbf-worker'}})});
    ctx.waitUntil(doBackupAndPrune(token,content));
    const nextId='Q'+(Math.max(0,...QUESTIONS.map(q=>Number(q.id.slice(1))))+1);
    return jsonResp({ok:true,sha:result.sha,nextId});
  }catch(e){console.error('Publication HQC',e.message);return errResp(e.status===409?'Conflit de publication : rechargez la banque.':'Publication non confirmée : vérifiez la banque avant de réessayer.',e.status===409?409:502);}
}

// ── Point d'entrée ────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === '/publish' && request.method === 'POST') {
      return handlePublish(request, env, ctx);
    }

    return new Response('HQC CSSBF Worker — OK', { status: 200 });
  },
};
