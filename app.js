'use strict';
const $ = id => document.getElementById(id);
const cfg = window.PC_CONFIG;
const STORE_KEY = 'pc_power_session_v1';
const HISTORY_KEY = 'pc_power_history_v1';
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CONFIRM_MS = 4000;
const MAX_HISTORY = 8;
const TEMP_WARN_C = 65;
const TEMP_CLEAR_C = 60;
let tempWarning = false;
let lastActivityWrite = 0;

let token = '', refreshToken = '', expires = 0, refreshJob = null, generation = 0;
let rememberMe = false, sessionUntil = 0;
let status = null, command = null, busy = false, syncing = false, lastSync = 0, revision = 0, netErr = false;
let confirmUntil = 0, historyItems = [], historySig = '';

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
function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.slice(0, MAX_HISTORY) : [];
  } catch { return []; }
}
function saveHistory(items) {
  historyItems = items.slice(0, MAX_HISTORY);
  try {
    if (!historyItems.length) localStorage.removeItem(HISTORY_KEY);
    else localStorage.setItem(HISTORY_KEY, JSON.stringify(historyItems));
  } catch {}
}
function recordHistory(cmd) {
  if (!cmd || !cmd.id || !cmd.action) return;
  const entry = {
    id: String(cmd.id),
    action: cmd.action === 'force' ? 'force' : 'press',
    state: String(cmd.state || ''),
    at: typeof cmd.issuedAt === 'number' ? cmd.issuedAt : Date.now()
  };
  const next = historyItems.filter(x => x.id !== entry.id);
  next.unshift(entry);
  next.sort((a, b) => (b.at || 0) - (a.at || 0));
  saveHistory(next);
}
function fmtAgo(ms) {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 2) return 'vừa xong';
  if (s < 60) return s + ' giây trước';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' phút trước';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' giờ trước';
  return Math.floor(h / 24) + ' ngày trước';
}
function fmtUptime(sec) {
  if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec);
  if (s < 60) return s + ' giây';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' phút';
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm ? `${h}g ${rm}p` : `${h} giờ`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d} ngày ${rh}g` : `${d} ngày`;
}
function fmtRssi(rssi) {
  if (typeof rssi !== 'number' || !isFinite(rssi)) return '—';
  const q = rssi >= -60 ? 'Tốt' : (rssi >= -75 ? 'Ổn' : 'Yếu');
  return `${rssi} dBm · ${q}`;
}
function fmtChipTemp(value) {
  if (!Number.isFinite(value) || value < -40 || value > 125) return '—';
  return value.toFixed(1).replace('.', ',') + ' °C';
}
function fmtClock(ms) {
  if (typeof ms !== 'number' || !isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function stateLabel(state, active) {
  return ({
    pending: active ? 'Đang chờ ESP32 nhận lệnh' : 'Hết hạn (không tự gửi lại)',
    claimed: active ? 'ESP32 đang xử lý' : 'Không rõ kết quả',
    done: 'Đã phát xung',
    skipped: 'Bị bỏ qua'
  })[state] || 'Chưa rõ';
}
function renderHistory() {
  const box = $('historyBox'), list = $('historyList');
  if (!box || !list) return;
  const now = Date.now();
  const labels = historyItems.map(item => stateLabel(item.state, now - item.at <= 35000));
  const sig = JSON.stringify([historyItems, labels]);
  if (sig === historySig) return;
  historySig = sig;
  box.hidden = !historyItems.length;
  if (!historyItems.length) { list.textContent = ''; return; }
  if (typeof document.createElement !== 'function') return;
  list.textContent = '';
  for (const [index, item] of historyItems.entries()) {
    const li = document.createElement('li');
    const left = document.createElement('span');
    const act = item.action === 'force' ? '5s' : '0,3s';
    left.textContent = `${act} · ${labels[index]}`;
    const right = document.createElement('span');
    right.className = 'h-time';
    right.textContent = fmtClock(item.at);
    li.appendChild(left);
    li.appendChild(right);
    list.appendChild(li);
  }
}
function clearSession(notice = '') {
  lastActivityWrite = 0;
  generation++;
  token = refreshToken = '';
  expires = sessionUntil = lastSync = confirmUntil = 0;
  rememberMe = false;
  refreshJob = null;
  status = command = null;
  busy = syncing = netErr = false;
  saveSession('');
  saveHistory([]);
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
    clearSession('Phiên đăng nhập đã hết hạn (90 ngày không sử dụng). Vui lòng đăng nhập lại.');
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
        if (rememberMe) { sessionUntil = Date.now() + SESSION_TTL_MS; saveSession(refreshToken, sessionUntil); }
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
  const on=online(), active=locked(), canAct=on&&!active&&!busy&&!!token;
  if (!canAct) confirmUntil = 0;
  const armed = canAct && Date.now() < confirmUntil;
  const remSec = armed ? Math.max(1, Math.ceil((confirmUntil - Date.now()) / 1000)) : 0;

  $('connection').textContent=on?'● Đang kết nối':'● Ngoại tuyến / chưa xác định';
  $('connection').className=on?'online':'offline';
  $('seen').textContent=status&&typeof status.seenAt==='number'
    ?(on?`Cập nhật ${fmtAgo(status.seenAt)}`:`Lần kết nối cuối: ${fmtAgo(status.seenAt)}`)
    :'Chưa có nhịp tim từ thiết bị.';
  $('rssi').textContent=on?fmtRssi(status.rssi):'—';
  const chipTemp = $('chipTemp');
  const tempAlert = $('tempAlert');
  const temperature = on ? status.chipTempC : null;
  const reading = fmtChipTemp(temperature);
  if (reading === '—' || temperature <= TEMP_CLEAR_C) tempWarning = false;
  else if (temperature >= TEMP_WARN_C) tempWarning = true;
  if (chipTemp) {
    chipTemp.textContent = reading;
    chipTemp.className = tempWarning ? 'hot' : '';
  }
  if (tempAlert) tempAlert.hidden = !tempWarning;
  $('uptime').textContent=on?fmtUptime(status.uptime):'—';
  $('version').textContent=on?(status.version||'—'):'—';

  const pressBtn = $('press');
  pressBtn.disabled = !canAct;
  pressBtn.className = armed ? 'primary arming' : 'primary';
  pressBtn.textContent = armed ? `Bấm lại để xác nhận · ${remSec}s` : 'Nhấn nút nguồn · 0,3 giây';
  $('force').disabled = !canAct;

  if (command) {
    const tStr = typeof command.issuedAt === 'number' ? ' · ' + fmtClock(command.issuedAt) : '';
    const actStr = command.action === 'force' ? '5 giây' : '0,3 giây';
    $('command').textContent = `${stateLabel(command.state, active)} · ${actStr}${tStr}`;
  } else {
    $('command').textContent = 'Chưa có lệnh.';
  }
  renderHistory();
}
function signalActivity() {
  if (document.hidden || !online() || Date.now() - lastActivityWrite < 20000) return;
  lastActivityWrite = Date.now();
  // Older rules can reject this optional signal. Keep command handling independent.
  db('activityAt', {'.sv':'timestamp'}).catch(() => {
    console.warn('Kiểm tra mạng và Firebase Rules cho activityAt.');
  });
}
async function sync(){
  if(!(token||refreshToken)||syncing||busy||document.hidden)return;
  syncing=true; const g=generation, rev=revision;
  try{
    const data=await db('');
    if(g!==generation||rev!==revision)return;
    if (status?.session !== data?.status?.session) tempWarning = false;
    status=data?.status||null;
    command=data?.command||null;
    lastSync=Date.now();
    signalActivity();
    if(command) recordHistory(command);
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
  confirmUntil=0;
  if(action==='force'&&!confirm('Giữ nút nguồn 5 giây có thể làm mất dữ liệu chưa lưu. Tiếp tục?'))return;
  const g=generation;revision++;busy=true;render();msg('');
  try{
    const sent=await db('command',{id:crypto.randomUUID(),action,session:status.session,issuedAt:{'.sv':'timestamp'},state:'pending'});
    if(g===generation){command=sent;recordHistory(sent);}
  }
  catch(e){if(g===generation){msg('Không xác nhận được việc gửi lệnh. Không gửi lại tự động; kiểm tra trạng thái trước.');lastSync=0;}}
  finally{if(g===generation){busy=false;render();await sync();}}
}
function onPressClick(){
  if(!online()||locked()||busy||!token)return;
  if(Date.now()<confirmUntil){send('press');return;}
  confirmUntil=Date.now()+CONFIRM_MS;
  render();
}
async function restoreSession(){
  historyItems = loadHistory();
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
$('press').onclick=onPressClick;
$('force').onclick=()=>{confirmUntil=0;send('force');};
$('clearHistory').onclick=()=>{saveHistory([]);render();};
setInterval(render,1000);
setInterval(sync, 5000);
setInterval(() => {
  if (locked() && !netErr && Date.now() - lastSync >= 900) sync();
}, 1000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){render();sync();}});
if(typeof window.addEventListener==='function'){
  window.addEventListener('online',()=>sync());
  window.addEventListener('storage',e=>{if(e.key===STORE_KEY&&!e.newValue&&rememberMe)clearSession('');});
}
if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
restoreSession();
