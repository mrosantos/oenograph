// Oenograph standalone layer: accounts, cloud sync, photos, optional Claude key.
// It provides the same small "window.claude" surface the app was written against,
// so the app code itself barely changes.
import {initializeApp} from 'firebase/app';
import {getAuth,onAuthStateChanged,signInWithEmailAndPassword,sendPasswordResetEmail,signOut,deleteUser,reauthenticateWithCredential,EmailAuthProvider,OAuthProvider,signInWithPopup,reauthenticateWithPopup,getAdditionalUserInfo,revokeAccessToken} from 'firebase/auth';
import {initializeFirestore,persistentLocalCache,persistentMultipleTabManager,doc,getDoc,getDocFromCache,setDoc,deleteDoc,collection,getDocs,getDocsFromCache,updateDoc,writeBatch,waitForPendingWrites,terminate,clearIndexedDbPersistence,onSnapshot,deleteField} from 'firebase/firestore';

const firebaseConfig={
  apiKey:"AIzaSyCrJ_OyhjxzG5rQa8gzwT2hM5u14FeJJzI",
  authDomain:"oenograph.firebaseapp.com",
  projectId:"oenograph",
  storageBucket:"oenograph.firebasestorage.app",
  messagingSenderId:"966833982974",
  appId:"1:966833982974:web:9c969e10c02904894ac4af"
};

const DATA_KEYS=['oeno','oenoC','oenoP','oenoX','oenoI','oenoD','oenoL','oenoW'];
const LS={
  get:k=>{try{return localStorage.getItem(k)}catch(e){return null}},
  set:(k,v)=>{try{localStorage.setItem(k,v)}catch(e){}},
  del:k=>{try{localStorage.removeItem(k)}catch(e){}}
};
// Start on the Cellar tab after signing in, signing out or creating an account.
const homeTab=()=>{try{sessionStorage.setItem('oenoT','cellar')}catch(e){}};
const timeout=(ms,msg)=>new Promise((_,no)=>setTimeout(()=>no(new Error(msg||'timeout')),ms));

/* ---------- local photo store (IndexedDB), also read by the service worker ---------- */
const idb=()=>new Promise((ok,no)=>{const r=indexedDB.open('oeno-photos',1);r.onupgradeneeded=()=>r.result.createObjectStore('p',{keyPath:'id'});r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
const tx=async(mode,fn)=>{const d=await idb();return new Promise((ok,no)=>{const t=d.transaction('p',mode),s=t.objectStore('p'),r=fn(s);t.oncomplete=()=>{d.close();ok(r&&r.result)};t.onerror=()=>{d.close();no(t.error)}})};
const photoPut=(id,blob)=>tx('readwrite',s=>s.put({id,blob}));
const photoGet=id=>tx('readonly',s=>s.get(id));
const photoDel=id=>tx('readwrite',s=>s.delete(id));
const photoClear=()=>tx('readwrite',s=>s.clear());
const photoHas=async id=>!!(await photoGet(id));
const toDataURL=b=>new Promise((ok,no)=>{const f=new FileReader();f.onload=()=>ok(f.result);f.onerror=()=>no(f.error);f.readAsDataURL(b)});
const hex=()=>[...crypto.getRandomValues(new Uint8Array(16))].map(x=>x.toString(16).padStart(2,'0')).join('');

/* ---------- boot ---------- */
let resolveReady;
const ready=window.claudeReady||new Promise(r=>{resolveReady=r});
if(window.__cr)resolveReady=window.__cr;
const finish=v=>{(resolveReady||(()=>{}))(v);document.documentElement.classList.remove('gate')};

let app,auth,fs,user=null;
const OENO=window.OENO={
  // No-account mode is for local testing only (localhost); visitors to the site must sign in.
  local:LS.get('oenoLocal')==='1'&&/^(localhost|127\.0\.0\.1)$/.test(location.hostname),
  get email(){return user?user.email:''},
  // Signed in with Apple (accounts can have Apple, a password, or both).
  get apple(){return !!user&&user.providerData.some(p=>p.providerId==='apple.com')},
  get hiddenEmail(){return !!user&&/@privaterelay\.appleid\.com$/i.test(user.email||'')},
  get signedIn(){return !!user},
  hasKey:()=>!!LS.get('oenoKey'),
  get hasServer(){return srvOK},
  async setKey(k){
    k=(k||'').trim();
    if(!/^sk-ant-/.test(k))throw new Error('That doesn’t look like an Anthropic key. It should start with sk-ant-');
    await callClaude('Reply with the single word: ok',{modelTier:'quick',maxTokens:8,key:k});
    LS.set('oenoKey',k);location.reload()
  },
  clearKey(){LS.del('oenoKey');location.reload()},
  async signOut(){
    try{if(auth)await signOut(auth)}catch(e){}
    // Keep the local copy so nothing is lost if the cloud copy was never saved.
    // It is only cleared when a different account signs in.
    LS.del('oenoLocal');LS.del('oenoSrv');homeTab();
    location.reload()
  },
  // Saved addresses: users/{uid}/data/addresses, one field per address, same as the app.
  // Only the changed address is ever written (merge), so other devices' addresses are never touched.
  addr:{
    ref:()=>doc(fs,'users',user.uid,'data','addresses'),
    local(){try{return JSON.parse(LS.get('oenoA')||'{}')}catch(e){return {}}},
    watch(cb){if(!user){if(OENO.local)cb(this.local());return}onSnapshot(this.ref(),s=>cb(s.exists()?s.data():{}),()=>{})},
    async put(id,v){
      if(!user){const a=this.local();a[id]={...a[id],...v};LS.set('oenoA',JSON.stringify(a));return}
      const w={};for(const k of Object.keys(v))w[k]=v[k]===undefined?deleteField():v[k];
      await setDoc(this.ref(),{[id]:w},{merge:true});
    },
    async del(id){
      if(!user){const a=this.local();delete a[id];LS.set('oenoA',JSON.stringify(a));return}
      await setDoc(this.ref(),{[id]:deleteField()},{merge:true});
    }
  },
  // The Apple Maps token is kept in Cloudflare and given only to signed-in people.
  async mapsToken(){
    if(!user)return '';
    const r=await fetch('/api/maps-token',{headers:{authorization:'Bearer '+await user.getIdToken()}});
    return r.ok?(await r.json()).token||'':'';
  },
  goLogin(){LS.del('oenoLocal');location.reload()},
  // Permanently delete the signed-in account and everything stored for it.
  async deleteAccount(password){
    if(!user)throw {code:'no-user',message:'You are not signed in.'};
    if(OENO.apple){
      // Apple confirms it's them, then the link to their Apple Account is cut (Apple asks for this).
      try{
        const r=await reauthenticateWithPopup(user,appleProvider());
        const c=OAuthProvider.credentialFromResult(r);
        if(c&&c.accessToken){try{await revokeAccessToken(auth,c.accessToken)}catch(e){}}
      }catch(e){throw {code:e.code||'auth',message:ERR[e.code]||'Apple couldn’t confirm it’s you. Please try again.'}}
    }else{
      try{await reauthenticateWithCredential(user,EmailAuthProvider.credential(user.email,password||''))}
      catch(e){throw {code:e.code||'auth',message:ERR[e.code]||'That password isn’t right.'}}
    }
    const uid=user.uid;
    for(const sub of ['data','photos',...PARTS.map(p=>p[1])]){
      const snap=await getDocs(collection(fs,'users',uid,sub));
      let b=writeBatch(fs),n=0;
      for(const d of snap.docs){b.delete(d.ref);if(++n===400){await b.commit();b=writeBatch(fs);n=0}}
      if(n)await b.commit();
    }
    await deleteUser(user);
    DATA_KEYS.concat(['oenoUid','oenoLocal','oenoKey','oenoAIok','oenoSrv']).forEach(LS.del);
    try{await photoClear()}catch(e){}
    try{await terminate(fs);await clearIndexedDbPersistence(fs)}catch(e){}
    homeTab();location.reload();
  }
};

/* ---------- Claude (user's own key) ---------- */
const MODELS={quick:'claude-haiku-4-5-20251001',default:'claude-sonnet-5-5',complex:'claude-opus-5-5'};
const b64=async b=>(await toDataURL(b)).split(',')[1];
// Claude via the owner's server, for invited accounts without their own key.
let srvOK=LS.get('oenoSrv')==='1';
async function checkServer(){
  if(!user||navigator.onLine===false)return srvOK;
  try{
    const r=await Promise.race([fetch('/api/claude/status',{headers:{authorization:'Bearer '+await user.getIdToken()}}),timeout(5000)]);
    srvOK=r.ok;
    if(r.status===401||r.status===403||r.status===503||r.ok)LS.set('oenoSrv',srvOK?'1':'0');
  }catch(e){}
  return srvOK;
}
async function callClaude(input,opts={}){
  const key=opts.key||LS.get('oenoKey'),viaSrv=!key&&user&&srvOK;
  if(!key&&!viaSrv)throw {code:'not_granted',message:'Add your Claude key in Settings first.'};
  let messages;
  if(Array.isArray(input))messages=input.map(m=>({role:m.role,content:m.content}));
  else{
    const content=[];
    const imgs=opts.images?(Array.isArray(opts.images)?opts.images:[opts.images]):[];
    for(const im of imgs)content.push({type:'image',source:{type:'base64',media_type:im.type||'image/jpeg',data:await b64(im)}});
    content.push({type:'text',text:String(input)});
    messages=[{role:'user',content}];
  }
  let r;
  if(viaSrv){
    try{
      r=await fetch('/api/claude?tier='+encodeURIComponent(opts.modelTier||'default')+'&max='+(opts.maxTokens||4096)+(opts.web?'&web='+opts.web:''),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+await user.getIdToken()},body:JSON.stringify(messages)});
    }catch(e){throw {code:'network',message:'Couldn’t reach Claude. Check your connection.'}}
    if(!r.ok){
      let j={};try{j=await r.json()}catch(e){}
      if(j.error==='daily_limit')throw {code:'rate_limited',message:j.message};
      if(j.error==='not_invited'||j.error==='signin'){if(j.error==='not_invited')LS.set('oenoSrv','0');throw {code:'not_granted',message:j.message}}
      if(r.status===429)throw {code:'rate_limited',message:'Claude is busy. Try again shortly.'};
      throw {code:'error',message:(j.error&&j.error.message)||j.message||('Claude error '+r.status)};
    }
    const j=await r.json();
    if(j.stop_reason==='pause_turn'&&opts.web&&(opts._turn||0)<2)return more(j);
    return done(j);
  }
  try{
    r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{
      'content-type':'application/json','x-api-key':key,'anthropic-version':'2023-06-01',
      'anthropic-dangerous-direct-browser-access':'true'},
      body:JSON.stringify({model:MODELS[opts.modelTier]||MODELS.default,max_tokens:opts.maxTokens||4096,messages,...(opts.web?{tools:[{type:'web_search_20250305',name:'web_search',max_uses:opts.web}]}:{})})});
  }catch(e){throw {code:'network',message:'Couldn’t reach Claude. Check your connection.'}}
  if(!r.ok){
    let m='';try{m=(await r.json()).error.message||''}catch(e){}
    if(r.status===401||r.status===403)throw {code:'not_granted',message:'Your Claude key was rejected. Check it in Settings.'};
    if(r.status===429)throw {code:'rate_limited',message:'Claude is busy or your limit was reached. Try again shortly.'};
    if(/credit balance/i.test(m))throw {code:'billing',message:'Your Anthropic account is out of credit.'};
    throw {code:'error',message:m||('Claude error '+r.status)};
  }
  const j=await r.json();
  if(j.stop_reason==='pause_turn'&&opts.web&&(opts._turn||0)<2)return more(j);
  return done(j);
  // A long web search can pause; send the turn back so Claude carries on.
  async function more(j){
    const nx=await callClaude([...messages,{role:'assistant',content:j.content}],{...opts,_turn:(opts._turn||0)+1});
    nx.sources=mergeSrc(srcOf(j.content||[]),nx.sources);return nx;
  }
  function done(j){
    const c=j.content||[];
    return {text:c.filter(b=>b.type==='text').map(b=>b.text).join(''),truncated:j.stop_reason==='max_tokens',sources:mergeSrc(opts._prev,srcOf(c))};
  }
}
function srcOf(c){
  const cited=[],results=[];
  for(const b of c){
    if(b.type==='text'&&Array.isArray(b.citations))for(const x of b.citations)if(x&&x.url)cited.push({url:x.url,title:x.title||''});
    if(b.type==='web_search_tool_result'&&Array.isArray(b.content))for(const x of b.content)if(x&&x.url)results.push({url:x.url,title:x.title||''});
  }
  return {cited,results};
}
function mergeSrc(a,b){a=a||{cited:[],results:[]};b=b||{cited:[],results:[]};return {cited:[...a.cited,...b.cited],results:[...a.results,...b.results]}}
function parseJSON(t){
  t=String(t).replace(/```(?:json)?/gi,'').trim();
  const a=t.search(/[\[{]/),z=Math.max(t.lastIndexOf('}'),t.lastIndexOf(']'));
  if(a<0||z<a)throw {code:'parse',message:'Claude’s answer couldn’t be read. Try again.'};
  try{return JSON.parse(t.slice(a,z+1))}catch(e){throw {code:'parse',message:'Claude’s answer couldn’t be read. Try again.'}}
}
// Ask once before anything is sent to Anthropic (Apple guideline 5.1.2).
async function aiConsent(){
  if(LS.get('oenoAIok')==='1')return;
  const ask=window.choose;
  if(typeof ask!=='function')return;
  const v=await ask('Send to Claude?','To suggest pairings, drink windows and notes, Oenograph sends details of the wines involved (producer, name, vintage, region, grapes and similar) to Anthropic’s Claude. When you scan a label, the photo is sent too. Your email, account and location are never shared.',[['ok','Allow',1],['no','Don’t allow']]);
  if(v!=='ok')throw {code:'declined',message:'Nothing was sent to Claude.'};
  LS.set('oenoAIok','1');
}
function makeSample(){
  const s=async(i,o)=>{await aiConsent();return callClaude(i,o||{})};
  s.json=async(i,o)=>{await aiConsent();return parseJSON((await callClaude(i,o||{})).text)};
  s.limits=async()=>({images:{mediaTypes:['image/jpeg','image/png','image/gif','image/webp'],maxInputBytes:3500000}});
  return s;
}

/* ---------- cloud database (one record per wine, log entry and wishlist item) ----------
   Same layout as the iPhone app (Oenograph/Sync.swift):
     users/{uid}/wines/{id}  wishlist/{id}  log/{id}  deleted/{id}
     users/{uid}/data/meta    places, picks, xcur, rinfo and anything else
     users/{uid}/data/cellar  the old single document, kept as a copy; marked movedAt once moved
   Saving sends only what changed since the last read, so edits made on another device
   to other wines are never overwritten, and no record nears Firestore's 1 MiB limit. */
const PARTS=[['bottles','wines'],['wishlist','wishlist'],['consumed','log'],['deleted','deleted']];
const LISTS=new Set(PARTS.map(p=>p[0]));
const recKey=it=>{const v=it&&it.id;if(v===undefined||v===null||v==='')return null;const k=String(v).replace(/\//g,'_');return k==='.'||k==='..'?'_'+k:k};
const same=(a,b)=>JSON.stringify(sortKeys(a))===JSON.stringify(sortKeys(b));
const sortKeys=v=>Array.isArray(v)?v.map(sortKeys):v&&typeof v==='object'?Object.keys(v).sort().reduce((o,k)=>(o[k]=sortKeys(v[k]),o),{}):v;
function splitDoc(d){
  const out={items:{},meta:{}};let n=0;
  for(const[list,col]of PARTS){const m={};for(const raw of(d[list]||[])){let it={...raw},k=recKey(it);while(k===null||m[k]){n++;it.id=(k||'m')+'~'+n;k=recKey(it)}m[k]=it}out.items[col]=m}
  for(const k of Object.keys(d))if(!LISTS.has(k)&&k!=='movedAt')out.meta[k]=d[k];
  return out;
}
const num=k=>{const m=/^\d+/.exec(k);return m?Number(m[0]):Infinity};
function joinDoc(s){
  const d={...s.meta};
  for(const[list,col]of PARTS)d[list]=Object.entries(s.items[col]||{}).sort((a,b)=>num(a[0])-num(b[0])||(a[0]<b[0]?-1:a[0]>b[0]?1:0)).map(e=>e[1]);
  return d;
}
function diffDocs(o,n){
  const puts=[],dels=[];
  for(const[,col]of PARTS){const a=o.items[col]||{},b=n.items[col]||{};
    for(const id of Object.keys(b))if(!a[id]||!same(a[id],b[id]))puts.push([col,id,b[id]]);
    for(const id of Object.keys(a))if(!b[id])dels.push([col,id])}
  return {puts,dels,meta:same(o.meta,n.meta)?null:n.meta};
}
function makeDb(){
  const U=()=>doc(fs,'users',user.uid);
  const legacy=()=>doc(fs,'users',user.uid,'data','cellar'),meta=()=>doc(fs,'users',user.uid,'data','meta');
  const col=c=>collection(fs,'users',user.uid,c);
  const plain=v=>JSON.parse(JSON.stringify(v));
  let synced=null;   // what the cloud held when last read or written; saves send only the difference
  let queued=false;  // edits made offline are waiting in Firestore's own queue on this device
  // With wait=false (offline) the batches are only handed to that queue: it survives closing the
  // tab and is sent by itself next time the site is open online.
  async function write(c,wait=true){
    let b=writeBatch(fs),n=0;
    const send=()=>{const p=b.commit();if(wait)return p;p.catch(()=>{})};
    const step=async()=>{if(++n===450){await send();b=writeBatch(fs);n=0}};
    for(const[c2,id,it]of c.puts){b.set(doc(col(c2),id),plain(it));await step()}
    for(const[c2,id]of c.dels){b.delete(doc(col(c2),id));await step()}
    if(c.meta){b.set(meta(),plain(c.meta));await step()}
    if(n)await send();
  }
  async function readAll(fromCache){
    const s={items:{},meta:{}};
    const m=fromCache?await getDocFromCache(meta()).catch(()=>null):await getDoc(meta());
    s.meta=m&&m.exists()?m.data():{};
    for(const[,c]of PARTS){const q=fromCache?await getDocsFromCache(col(c)):await getDocs(col(c));s.items[c]={};q.forEach(d=>{s.items[c][d.id]=d.data()})}
    return {s,exists:!!(m&&m.exists())};
  }
  // Moves the old single document over, once. Safe to repeat: if records already exist it only
  // adds missing ones, so newer edits are never undone. The old document is kept, marked movedAt.
  async function migrate(old){
    const from=splitDoc(old),have=await readAll(false),c={puts:[],dels:[],meta:have.exists?null:from.meta};
    for(const[,cn]of PARTS)for(const[id,it]of Object.entries(from.items[cn]))if(!have.s.items[cn][id])c.puts.push([cn,id,it]);
    await write(c);
    const now=await readAll(false);
    for(const[,cn]of PARTS)for(const id of Object.keys(from.items[cn]))if(!now.s.items[cn][id])throw new Error('some of '+cn+' didn\u2019t arrive');
    await updateDoc(legacy(),{movedAt:Date.now()});
  }
  async function load(){
    if(navigator.onLine===false){
      const r=await readAll(true);
      if(!r.exists){const l=await getDocFromCache(legacy()).catch(()=>null);if(l&&l.exists()&&!l.data().movedAt)return {exists:true,data:()=>l.data()}}
      synced=r.s;return {exists:r.exists,data:()=>plain(joinDoc(r.s))};
    }
    const l=await getDoc(legacy());
    if(l.exists()&&!l.data().movedAt)await migrate(l.data());
    const r=await readAll(false);
    synced=r.s;
    return {exists:r.exists||l.exists(),data:()=>plain(joinDoc(r.s))};
  }
  return {doc:p=>({
    // The page tidies what it loads (empty years, totals…). That tidied copy is the starting point
    // for the next save, so tidying alone never counts as an edit and never overwrites a wine
    // that was changed on another device in the meantime.
    base(data){
      if(!synced)return;
      const n=splitDoc(plain(data));
      for(const[,c]of PARTS)for(const id of Object.keys(synced.items[c]||{}))if(n.items[c][id])synced.items[c][id]=n.items[c][id];
      for(const k of Object.keys(n.meta))synced.meta={...synced.meta,[k]:n.meta[k]};
    },
    async get(){
      try{return await Promise.race([load(),timeout(15000)])}
      catch(e){
        // Can't reach the database (or the move didn't finish): show what this device last saw.
        const l=await getDocFromCache(legacy()).catch(()=>null);
        if(l&&l.exists()&&!l.data().movedAt){synced=null;return {exists:true,data:()=>l.data()}}
        const r=await readAll(true);synced=r.s;return {exists:r.exists,data:()=>plain(joinDoc(r.s))}}
    },
    async set(data){
      if(!synced)await this.get();
      const off=navigator.onLine===false;
      if(!synced)throw new Error(off?'offline':'can\u2019t reach the database');
      const next=splitDoc(plain(data)),c=diffDocs(synced,next),none=!c.puts.length&&!c.dels.length&&!c.meta;
      if(off){if(!none){await write(c,false);synced=next;queued=true}throw new Error('offline')}
      if(none){if(queued){await Promise.race([waitForPendingWrites(fs),timeout(20000,'sync timed out (can\u2019t reach the database)')]);queued=false}return}
      await Promise.race([write(c),timeout(20000,'sync timed out (can\u2019t reach the database)')]);
      synced=next;queued=false;
    }
  })};
}

/* ---------- photos ---------- */
const photoDoc=id=>doc(fs,'users',user.uid,'photos',id);
function makeAssets(){
  return {
    async upload(blob){
      const id=hex();
      await photoPut(id,blob);
      if(user){
        toDataURL(blob).then(d=>{
          if(d.length>900000)return; // too big for one cloud document: stays on this device
          return setDoc(photoDoc(id),{d,ct:blob.type||'image/jpeg',t:Date.now()});
        }).catch(()=>{});
      }
      return {id,url:'_blob/'+id,sizeBytes:blob.size,contentType:blob.type};
    },
    async delete(id){
      try{await photoDel(id)}catch(e){}
      if(user)deleteDoc(photoDoc(id)).catch(()=>{});
    }
  };
}
async function pullPhotos(ids){
  if(!user||!ids||!ids.length||navigator.onLine===false)return 0;
  let n=0;const q=ids.slice();
  const worker=async()=>{while(q.length){
    const id=q.shift();
    try{
      if(await photoHas(id))continue;
      const s=await getDoc(photoDoc(id));
      if(s.exists()){const b=await (await fetch(s.data().d)).blob();await photoPut(id,b);n++}
    }catch(e){}
  }};
  await Promise.all([worker(),worker(),worker()]);
  return n;
}
// Push any local photos the cloud doesn't have yet (e.g. added while offline).
async function pushPhotos(ids){
  if(!user||!ids||navigator.onLine===false)return;
  for(const id of ids){
    try{
      const s=await getDoc(photoDoc(id));
      if(s.exists())continue;
      const row=await photoGet(id);if(!row)continue;
      const d=await toDataURL(row.blob);if(d.length>900000)continue;
      await setDoc(photoDoc(id),{d,ct:row.blob.type||'image/jpeg',t:Date.now()});
    }catch(e){}
  }
}

/* ---------- downloads ---------- */
const downloads={
  async save({filename,data}){
    const blob=data instanceof Blob?data:new Blob([data],{type:/\.json$/.test(filename)?'application/json':'text/plain'});
    const file=new File([blob],filename,{type:blob.type});
    if(navigator.canShare&&navigator.canShare({files:[file]})){
      try{await navigator.share({files:[file]});return}
      catch(e){if(e&&e.name==='AbortError')throw {code:'declined'}}
    }
    const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=filename;
    document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},4000);
  }
};

/* ---------- login screen ---------- */
function injectStyle(){
  const s=document.createElement('style');
  s.textContent=`
  html.gate #app{visibility:hidden}
  #gate{position:fixed;inset:0;z-index:99999;background:var(--bg,#faf8f5);color:var(--fg,#1f1b18);display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto;font:16px/1.4 -apple-system,system-ui,"Segoe UI",sans-serif}
  #gate .gc{width:100%;max-width:340px;text-align:center}
  #gate h1{font:400 46px/1.1 Italiana,Georgia,serif;margin:0 0 6px;letter-spacing:.6px}
  #gate h1 .oo{letter-spacing:-.11em}
  #gate p{margin:0 0 22px;color:var(--mut,#8a817a);font-size:15px}
  #gate input{display:block;width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:13px 14px;margin:0 0 10px;border:1px solid var(--line,#e8e2db);border-radius:12px;background:var(--card,#fff);color:inherit;outline:none;-webkit-appearance:none}
  #gate input:focus{border-color:var(--acc,#7a2e3b)}
  #gate button{font:inherit;font-size:16px;cursor:pointer;border:0;border-radius:12px;padding:13px 14px;width:100%}
  #gate .pri{background:var(--acc,#7a2e3b);color:#fff;font-weight:600;margin-top:2px}
  #gate .pri:disabled{opacity:.6}
  #gate .apl{background:#000;color:#fff;font-weight:500;display:flex;align-items:center;justify-content:center;gap:8px}
  #gate .apl:disabled{opacity:.6}
  #gate .or{display:flex;align-items:center;gap:12px;margin:16px 0;color:var(--mut,#8a817a);font-size:13px}
  #gate .or:before,#gate .or:after{content:"";flex:1;height:1px;background:var(--line,#e8e2db)}
  #gate .lnk{background:none;color:var(--acc,#7a2e3b);padding:10px 4px;width:auto;font-size:15px}
  #gate .mut{background:none;color:var(--mut,#8a817a);padding:8px;font-size:14px;width:auto}
  #gate .err{min-height:20px;margin:2px 0 8px;color:#b3261e;font-size:14px}
  #gate .ok{color:var(--acc,#7a2e3b)}
  #gate .row{display:flex;justify-content:space-between;align-items:center}
  @media (prefers-color-scheme:dark){#gate .err{color:#ff8a80}#gate .apl{background:#fff;color:#000}}`;
  document.head.appendChild(s);
}
const ERR={
  'auth/invalid-credential':'That email or password isn’t right.',
  'auth/wrong-password':'That email or password isn’t right.',
  'auth/user-not-found':'That email or password isn’t right.',
  'auth/invalid-email':'That email address doesn’t look right.',
  'auth/email-already-in-use':'An account with that email already exists. Try signing in.',
  'auth/weak-password':'Please use at least 6 characters.',
  'auth/network-request-failed':'Can’t reach the server. Check your connection.',
  'auth/too-many-requests':'Too many attempts. Wait a moment and try again.',
  'auth/missing-password':'Please enter your password.',
  'auth/popup-blocked':'Your browser blocked the Apple window. Allow pop-ups for this site and try again.',
  'auth/account-exists-with-different-credential':'This email already has an œnograph account. Sign in with your email and password, or add Apple to it in the œnograph app.',
  'auth/operation-not-allowed':'Sign in with Apple isn’t available yet. Please use your email for now.',
  'auth/user-mismatch':'That’s a different Apple Account from the one this account uses.'
};
const appleProvider=()=>{const p=new OAuthProvider('apple.com');p.addScope('email');return p};
const quietAuth=c=>c==='auth/popup-closed-by-user'||c==='auth/cancelled-popup-request'||c==='auth/user-cancelled';
function showGate(){
  return new Promise(done=>{
    injectStyle();
    const g=document.createElement('div');g.id='gate';
    const draw=()=>{
      g.innerHTML=`<div class="gc"><h1><span class="oo">o</span>enograph</h1>
      <p>All your wines in one place.</p>
      <form id="gf" novalidate>
        <input id="ge" type="email" inputmode="email" autocomplete="email" autocapitalize="none" autocorrect="off" placeholder="Email" aria-label="Email">
        <input id="gp" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password">
        <div class="err" id="gerr" role="alert"></div>
        <button class="pri" id="gb" type="submit">Sign in</button>
      </form>
      <div class="or"><span>or</span></div>
      <button class="apl" id="ga" type="button"><svg viewBox="0 0 17 20" width="15" height="18" aria-hidden="true"><path fill="currentColor" d="M14.1 10.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9-1.7 0-3.3 1-4.2 2.6-1.8 3.1-.5 7.7 1.3 10.2.8 1.2 1.8 2.6 3.1 2.5 1.3-.1 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.4.9-1.4 1.3-2.7 1.4-2.8-.1 0-2.6-1-2.6-4.2zM11.6 3c.7-.8 1.1-2 1-3.1-1 0-2.2.7-2.9 1.5-.6.7-1.2 1.9-1 3 1.1.1 2.2-.6 2.9-1.4z"/></svg>Continue with Apple</button>
      <div class="row" style="margin-top:6px">
        <button class="lnk" id="gr" type="button">Forgot password?</button>
      </div>
      <p class="new" style="margin-top:10px;font-size:13px;opacity:.75">New accounts are created in the œnograph app, with Apple or an email.</p>
</div>`;
      const E=g.querySelector('#ge'),P=g.querySelector('#gp'),X=g.querySelector('#gerr'),B=g.querySelector('#gb');
      const gr=g.querySelector('#gr');
      if(gr)gr.onclick=async()=>{
        X.className='err';
        if(!E.value.trim()){X.textContent='Enter your email above first.';return}
        try{await sendPasswordResetEmail(auth,E.value.trim());X.className='err ok';X.textContent='Reset link sent. Check your email.'}
        catch(e){X.textContent=ERR[e.code]||'Couldn’t send the reset email.'}
      };
      const signedIn=async()=>{
        const u=auth.currentUser,prev=LS.get('oenoUid');
        if(prev&&u&&prev!==u.uid){DATA_KEYS.forEach(LS.del);try{await photoClear()}catch(e){}}
        if(u)LS.set('oenoUid',u.uid);
        // Wines kept without an account go into the account if its cellar is still empty.
        if(LS.get('oenoLocal')==='1')LS.set('oenoWasLocal','1');
        LS.del('oenoLocal');LS.del('oenoSrv');homeTab();
        location.reload();
      };
      const A=g.querySelector('#ga');
      // Apple here only signs in to accounts made in the app. If Firebase had to make a brand-new
      // account for this tap, that new, empty account is removed again at once: only one made by
      // this very sign-in, never one that existed before (those come back with isNewUser false).
      A.onclick=async()=>{
        X.className='err';X.textContent='';A.disabled=true;window.__loggingIn=1;
        try{
          const r=await signInWithPopup(auth,appleProvider());
          const info=getAdditionalUserInfo(r),u=r.user;
          if(info&&info.isNewUser){
            const onlyApple=u.providerData.length===1&&u.providerData[0].providerId==='apple.com';
            const t0=Date.parse(u.metadata.creationTime),t1=Date.parse(u.metadata.lastSignInTime);
            const justMade=onlyApple&&Math.abs(t1-t0)<120000&&Date.now()-t0<600000;
            if(justMade){try{await deleteUser(u)}catch(e){}}
            try{await signOut(auth)}catch(e){}
            X.textContent='There’s no œnograph account for this Apple Account yet. Create one in the œnograph app first, then sign in here.';
            A.disabled=false;window.__loggingIn=0;return;
          }
          await signedIn();
        }catch(e){
          if(!quietAuth(e.code))X.textContent=ERR[e.code]||('Something went wrong ('+(e.code||e.message||'unknown')+').');
          A.disabled=false;window.__loggingIn=0;
        }
      };
      g.querySelector('#gf').onsubmit=async ev=>{
        ev.preventDefault();X.className='err';X.textContent='';
        if(!E.value.trim()||!P.value){X.textContent='Enter your email and password.';return}
        B.disabled=true;window.__loggingIn=1;
        try{
          await signInWithEmailAndPassword(auth,E.value.trim(),P.value);
          await signedIn();
        }catch(e){X.textContent=ERR[e.code]||('Something went wrong ('+(e.code||e.message||'unknown')+').');B.disabled=false;window.__loggingIn=0}
      };
    };
    draw();document.body.appendChild(g);
  });
}

/* ---------- service worker ---------- */
if('serviceWorker' in navigator){
  addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));
}

/* ---------- start ---------- */
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
(async()=>{
  try{
    app=initializeApp(firebaseConfig);
    auth=getAuth(app);
    fs=initializeFirestore(app,{experimentalAutoDetectLongPolling:true,localCache:persistentLocalCache({tabManager:persistentMultipleTabManager()})});
    user=await new Promise(ok=>{let d=0;const off=onAuthStateChanged(auth,u=>{if(!d){d=1;off();ok(u)}});setTimeout(()=>{if(!d){d=1;ok(auth.currentUser)}},5000)});
    if(!user&&!OENO.local){
      // If a saved sign-in turns up late, don't leave the login screen up.
      onAuthStateChanged(auth,u=>{if(u&&!window.__loggingIn){LS.set('oenoUid',LS.get('oenoUid')||u.uid);homeTab();location.reload()}});
      await showGate();return} // page reloads after sign-in
    if(user&&!LS.get('oenoUid'))LS.set('oenoUid',user.uid);
    if(user&&!LS.get('oenoKey')){const p=checkServer();if(LS.get('oenoSrv')!=='1')await Promise.race([p,new Promise(r=>setTimeout(r,2500))])}
    const sample=(LS.get('oenoKey')||(user&&srvOK))?makeSample():null,assets=makeAssets(),db=user?makeDb():null;
    const namespaces={
      user:user?{id:async()=>user.uid,isOwner:()=>true,canEdit:()=>true}:null,
      db,sample,downloads,assets
    };
    finish({use:async n=>namespaces[n]||null,pullPhotos,pushPhotos});
  }catch(e){
    console.error('Standalone layer failed',e);
    finish({use:async n=>({downloads,assets:makeAssets()}[n]||null),pullPhotos:async()=>0,pushPhotos:async()=>{}});
  }
})();
