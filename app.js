'use strict';
const $ = id => document.getElementById(id);
const cfg = window.PC_CONFIG;
let token = '', refreshToken = '', expires = 0, refreshJob = null, generation = 0;
let status = null, command = null, busy = false, syncing = false, lastSync = 0, revision = 0;
function msg(s) { $('message').textContent = s; }
async function jsonFetch(url, options={}) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), 10000) : 0;
  try {
    const r = await fetch(url, {...options, cache:'no-store', ...(ac ? {signal: ac.signal} : {})});
    if (!r.ok) throw new Error('HTTP ' + r.status);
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
  if (!token) throw Error('login');
  if(Date.now()<expires-60000) return token;
  if(!refreshJob) {
    const g=generation;
    refreshJob=(async()=>{ const j=await jsonFetch('https://securetoken.googleapis.com/v1/token?key='+encodeURIComponent(cfg.apiKey),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:refreshToken})}); if(g!==generation) throw Error('session'); token=j.id_token; refreshToken=j.refresh_token; expires=Date.now()+Number(j.expires_in)*1000; return token; })();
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
  $('pcState').textContent='PC: '+(!on?'Chưa xác định':({on:'Đang bật',off:'Đang tắt',unknown:'Chưa xác định'}[status.pcState]||'Chưa xác định'));
  $('rssi').textContent=on?status.rssi+' dBm':'—'; $('version').textContent=on?status.version:'—';
  $('press').disabled=$('force').disabled=!on||active||busy||!token;
  $('command').textContent=command?((({pending:active?'Đang chờ ESP32 nhận lệnh':'Lệnh hết hạn; không tự gửi lại',claimed:active?'ESP32 đã nhận, chưa xác nhận kết quả':'Không rõ kết quả; kiểm tra PC trước khi thử lại',done:'Đã phát xung nút nguồn',skipped:'Lệnh bị bỏ qua'}[command.state])||'Trạng thái chưa rõ')+' · '+(command.action==='force'?'5 giây':'0,3 giây')):'Chưa có lệnh.';
}
async function sync(){
  if(!token||syncing||busy||document.hidden)return;
  syncing=true; const g=generation, rev=revision;
  try{ const data=await db(''); if(g!==generation||rev!==revision)return; status=data?.status||null;command=data?.command||null;lastSync=Date.now(); }
  catch(e){if(g===generation&&rev===revision){lastSync=0;msg('Không đọc được dữ liệu. Kiểm tra mạng, tài khoản và Firebase Rules.');}}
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
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();if(!configured()){msg('Chưa cấu hình web/config.js. Xem README.');return;}const b=e.currentTarget.querySelector('button');b.disabled=true;msg('');try{await auth($('email').value.trim(),$('password').value);$('login').hidden=true;$('dashboard').hidden=false;$('logout').hidden=false;await sync();}catch(e){msg('Đăng nhập thất bại. Kiểm tra cấu hình hoặc thông tin đăng nhập.');}finally{$('password').value='';b.disabled=false;}});
$('logout').onclick=()=>{generation++;token=refreshToken='';refreshJob=null;status=command=null;lastSync=0;busy=false;$('login').hidden=false;$('dashboard').hidden=true;$('logout').hidden=true;msg('');render();};
$('press').onclick=()=>send('press');$('force').onclick=()=>send('force');
setInterval(()=>{render();sync();},5000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync();});
if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
render();
