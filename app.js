'use strict';
const $ = id => document.getElementById(id);
const cfg = window.PC_CONFIG;
const STORE_KEY = 'pc_power_session_v1';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let token = '', refreshToken = '', expires = 0, refreshJob = null, generation = 0;
let rememberMe = false, sessionUntil = 0;
let status = null, command = null, busy = false, syncing = false, lastSync = 0, revision = 0, netErr = false;

function msg(s) { $('message').textContent = s; }
function saveSession(rt, until) {
  try {
    if (!rt) { localStorage.removeItem(STORE_KEY); return; }
    localStorage.setItem(STORE_KEY, JSON.stringify({ rt, until: until || (Date.now() + SESSION_TTL_MS) }));
  } catch {}
}
function loadSession() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || typeof s.rt !== 'string' || !s.rt || typeof s.until !== 'number') { saveSession(''); return null; }
    if (Date.now() >= s.until) { saveSession(''); return null; }
    return s;
  } catch { return null; }
}
function clearSession(notice = '') {
  generation++;
  token = refreshToken = '';
  expires = sessionUntil = lastSync = 0;
  rememberMe = false;
  refreshJob = null;
  status = command = null;
  busy = syncing = netErr = false;
  saveSession('');
  $('restoring').hidden = true;
  $('login').hidden = false;
  $('dashboard').hidden = true;
  $('logout').hidden = true;
  msg(notice);
  render();
}
function showDashboard() {
  $('restoring').hidden = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('logout').hidden = false;
}
async function jsonFetch(url, options={}) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), 10000) : 0;
  try {
    const r = await fetch(url, {...options, cache:'no-store', ...(ac ? {signal: ac.signal} : {})});
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return await r.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function configured() { return cfg && cfg.apiKey && !cfg.apiKey.startsWith('YOUR_') && /^https:\/\/[a-z0-9.-]+$/.test(cfg.databaseURL) && !cfg.databaseURL.includes('YOUR_'); }
async function auth(email,password) {
  const data = await jsonFetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key='+encodeURIComponent(cfg.apiKey), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password,returnSecureToken:true})});
  token=data.idToken; refreshToken=data.refreshToken; expires=Date.now()+Number(data.expiresIn)*1000;
}
async function validToken() {
  if (!token && !refreshToken) throw Error('login');
  if (rememberMe && sessionUntil && Date.now() >= sessionUntil) {
    clearSession('Phiên đăng nhập đã hết hạn (30 ngày). Vui lòng đăng nhập lại.');
    throw Error('expired');
  }
  if(token && Date.now()<expires-60000) return token;
  if(!refreshJob) {
    const g=generation;
    refreshJob=(async()=>{
      try {
        const j=await jsonFetch('https://securetoken.googleapis.com/v1/token?key='+encodeURIComponent(cfg.apiKey),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:refreshToken})});
        if(g!==generation) throw Error('session');
        token=j.id_token; refreshToken=j.refresh_token; expires=Date.now()+Number(j.expires_in)*1000;
        if (rememberMe) saveSession(refreshToken, sessionUntil);
        return token;
      } catch (e) {
        if (g===generation && (e.status===400 || e.status===401 || e.status===403)) {
          clearSession('Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.');
        }
        throw e;
      }
    })();
  }
  const job=refreshJob;
  try {return await job;} finally {if(refreshJob===job)refreshJob=null;}
}
async function db(node,body) {
  const t=await validToken();
  const url=cfg.databaseURL+'/devices/'+encodeURIComponent(cfg.deviceId)+(node?'/'+node:'')+'.json?auth='+encodeURIComponent(t);
  return jsonFetch(url, body===undefined?{}:{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
}
function online(){return !!(status && Date.now()-lastSync<15000 && Date.now()-status.seenAt<75000 && status.seenAt-Date.now()<5000);}
function locked(){return !!(command && ['pending','claimed'].includes(command.state) && Date.now()-command.issuedAt<=35000);}
function render(){
  const on=online(), active=locked();
  $('connection').textContent=on?'● Đang kết nối':'● Ngoại tuyến / chưa xác định'; $('connection').className=on?'online':'offline';
  $('rssi').textContent=on?status.rssi+' dBm':'—'; $('version').textContent=on?status.version:'—';
  $('press').disabled=$('force').disabled=!on||active||busy||!token;
  $('command').textContent=command?((({pending:active?'Đang chờ ESP32 nhận lệnh':'Lệnh hết hạn; không tự gửi lại',claimed:active?'ESP32 đã nhận, chưa xác nhận kết quả':'Không rõ kết quả; kiểm tra PC trước khi thử lại',done:'Đã phát xung nút nguồn',skipped:'Lệnh bị bỏ qua'}[command.state])||'Trạng thái chưa rõ')+' · '+(command.action==='force'?'5 giây':'0,3 giây')):'Chưa có lệnh.';
}
async function sync(){
  if(!(token||refreshToken)||syncing||busy||document.hidden)return;
  syncing=true; const g=generation, rev=revision;
  try{
    const data=await db('');
    if(g!==generation||rev!==revision)return;
    status=data?.status||null;command=data?.command||null;lastSync=Date.now();
    if(netErr){netErr=false;msg('');}
  }
  catch(e){
    if(g===generation&&rev===revision){
      lastSync=0;
      if(token||refreshToken){netErr=true;msg('Không đọc được dữ liệu. Kiểm tra mạng, tài khoản và Firebase Rules.');}
    }
  }
  finally{syncing=false;render();}
}
async function send(action){
  if(!online()||locked()||busy||!token)return;
  if(action==='force'&&!confirm('Giữ nút nguồn 5 giây có thể làm mất dữ liệu chưa lưu. Tiếp tục?'))return;
  const g=generation;revision++;busy=true;render();msg('');
  try{ const sent=await db('command',{id:crypto.randomUUID(),action,session:status.session,issuedAt:{'.sv':'timestamp'},state:'pending'}); if(g===generation)command=sent; }
  catch(e){if(g===generation){msg('Không xác nhận được việc gửi lệnh. Không gửi lại tự động; kiểm tra trạng thái trước.');lastSync=0;}}
  finally{if(g===generation){busy=false;render();await sync();}}
}
async function restoreSession(){
  const saved=loadSession();
  if(!saved||!configured()){render();return;}
  const g=generation;
  rememberMe=true; refreshToken=saved.rt; sessionUntil=saved.until;
  $('login').hidden=true; $('restoring').hidden=false;
  try{
    await validToken();
    if(g!==generation)return;
    showDashboard();
    await sync();
  }catch(e){
    if(g!==generation)return;
    if(refreshToken){
      showDashboard();
      netErr=true;
      msg('Đang chờ kết nối mạng để khôi phục phiên đăng nhập…');
      render();
    }
  }
}
$('loginForm').addEventListener('submit',async e=>{
  e.preventDefault();
  if(!configured()){msg('Chưa cấu hình web/config.js. Xem README.');return;}
  const b=e.currentTarget.querySelector('button');b.disabled=true;msg('');
  try{
    await auth($('email').value.trim(),$('password').value);
    rememberMe=!!$('remember')?.checked;
    if(rememberMe){
      sessionUntil=Date.now()+SESSION_TTL_MS;
      saveSession(refreshToken,sessionUntil);
      if(navigator.storage&&navigator.storage.persist)navigator.storage.persist().catch(()=>{});
    }else{
      sessionUntil=0;
      saveSession('');
    }
    showDashboard();
    await sync();
  }catch(e){msg('Đăng nhập thất bại. Kiểm tra cấu hình hoặc thông tin đăng nhập.');}
  finally{$('password').value='';b.disabled=false;}
});
$('logout').onclick=()=>clearSession('');
$('press').onclick=()=>send('press');$('force').onclick=()=>send('force');
setInterval(()=>{render();sync();},5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync();});
if(typeof window.addEventListener==='function'){
  window.addEventListener('online',()=>sync());
  window.addEventListener('storage',e=>{if(e.key===STORE_KEY&&!e.newValue&&rememberMe)clearSession('');});
}
if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
restoreSession();
