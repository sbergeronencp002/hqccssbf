// Publication atomique : la banque et son index sont toujours dans le même commit.
export async function hqcCommitBank({token, expectedSha, bank, index, message, owner='sbergeronencp002', repo='hqccssbf', branch='main', imageChanges=[], request=fetch}) {
 const base = 'https://api.github.com/repos/'+owner+'/'+repo+'/git/';
 const headers = {Authorization:'Bearer '+token, Accept:'application/vnd.github+json', 'Content-Type':'application/json', 'X-GitHub-Api-Version':'2022-11-28'};
 async function api(path, method='GET', body) {
   const r = await request(base+path,{method,headers,cache:'no-store',signal:AbortSignal.timeout(20000),...(body===undefined?{}:{body:JSON.stringify(body)})});
   const data=await r.json().catch(()=>({}));
   if(!r.ok) {const error=new Error('GitHub '+r.status+' : '+(data.message||path));error.status=r.status;throw error;}
   return data;
 }
 function conflict(){const e=new Error('La banque a changé. Rechargez avant de modifier de nouveau.');e.status=409;throw e;}
 const ref=await api('ref/heads/'+branch);
 const parent=ref.object.sha;
 const commit=await api('commits/'+parent);
 const oldTree=await api('trees/'+commit.tree.sha);
 if(oldTree.tree.find(x=>x.path==='questions.js')?.sha!==expectedSha) conflict();
 const entries=[{path:'questions.js',mode:'100644',type:'blob',content:bank},{path:'questions-index.js',mode:'100644',type:'blob',content:index}];
 if(imageChanges.length){
  const dir=oldTree.tree.find(x=>x.path==='images'&&x.type==='tree');
  if(!dir)throw new Error('Dossier images absent');
  const current=await api('trees/'+dir.sha);
  for(const change of imageChanges){
   if(!/^images\/[^/\\]+\.(?:png|jpe?g|webp|gif)$/i.test(change.path))throw new Error('Chemin image invalide');
   const before=current.tree.find(x=>x.path===change.path.slice(7))?.sha??null;
   if(before!==change.expectedSha)conflict();
   entries.push({path:change.path,mode:'100644',type:'blob',sha:change.sha});
  }
 }
 const tree=await api('trees','POST',{base_tree:commit.tree.sha,tree:entries});
 const sha=tree.tree.find(x=>x.path==='questions.js')?.sha;
 if(!sha) throw new Error('GitHub : SHA de la banque absent');
 const next=await api('commits','POST',{message,tree:tree.sha,parents:[parent]});
 try {await api('refs/heads/'+branch,'PATCH',{sha:next.sha,force:false});}
 catch(e){if(e.status===409 || (e.status===422 && /fast.forward|reference update|not a fast/i.test(e.message))) conflict();throw e;}
 return {sha,commit:next.sha};
}

// Une lecture de mutation doit correspondre exactement au SHA du blob, jamais à une URL main mutable.
export async function hqcReadBankBlob(headers={},request=fetch) {
 const base='https://api.github.com/repos/sbergeronencp002/hqccssbf/';
 const opts={headers:{...headers,Accept:'application/vnd.github+json'},cache:'no-store',signal:AbortSignal.timeout(20000)};
 const r=await request(base+'contents/questions.js?ref=main',opts);
 if(!r.ok)throw new Error('Lecture banque : '+r.status);
 const meta=await r.json();
 if(typeof meta.sha!=='string')throw new Error('SHA banque absent');
 let encoded=meta.content;
 if(!encoded){
  const b=await request(base+'git/blobs/'+meta.sha,opts);
  if(!b.ok)throw new Error('Lecture blob : '+b.status);
  const blob=await b.json();
  if(blob.sha!==meta.sha||blob.encoding!=='base64')throw new Error('Blob incohérent');
  encoded=blob.content;
 }
 if(typeof encoded!=='string'||!encoded)throw new Error('Contenu banque absent');
 return {sha:meta.sha,content:new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/\s/g,'')),c=>c.charCodeAt(0)))};
}
