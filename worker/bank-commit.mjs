// Publication atomique : la banque et son index sont toujours dans le même commit.
export async function hqcCommitBank({token, expectedSha, bank, index, message, owner='sbergeronencp002', repo='hqccssbf', branch='main', request=fetch}) {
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
 const tree=await api('trees','POST',{base_tree:commit.tree.sha,tree:[{path:'questions.js',mode:'100644',type:'blob',content:bank},{path:'questions-index.js',mode:'100644',type:'blob',content:index}]});
 const sha=tree.tree.find(x=>x.path==='questions.js')?.sha;
 if(!sha) throw new Error('GitHub : SHA de la banque absent');
 const next=await api('commits','POST',{message,tree:tree.sha,parents:[parent]});
 try {await api('refs/heads/'+branch,'PATCH',{sha:next.sha,force:false});}
 catch(e){if(e.status===409 || (e.status===422 && /fast.forward|reference update|not a fast/i.test(e.message))) conflict();throw e;}
 return {sha,commit:next.sha};
}
