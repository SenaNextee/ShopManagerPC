const { app, BrowserWindow, ipcMain, shell, safeStorage } = require('electron');
const path = require('path'), fs = require('fs'), http = require('http'), crypto = require('crypto');
let cfg = { clientId: '', clientSecret: '' };
try { cfg = require('./config.json'); } catch (e) {}
const SCOPES = 'https://www.googleapis.com/auth/drive.appdata openid https://www.googleapis.com/auth/userinfo.email';
const FILE = 'senanextee-backup.json'; // same file the Android plugin uses
let tok = { access: '', exp: 0, refresh: '', email: '' };
const authFile = () => path.join(app.getPath('userData'), 'drive-auth.bin');
function loadAuth() { try { const b = fs.readFileSync(authFile()); const j = JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(b) : b.toString()); tok.refresh = j.refresh || ''; tok.email = j.email || ''; } catch (e) {} }
function saveAuth() { try { const s = JSON.stringify({ refresh: tok.refresh, email: tok.email }); fs.writeFileSync(authFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(s) : Buffer.from(s)); } catch (e) {} }
async function tokenReq(p) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...p }) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error_description || j.error || 'Google token error'); return j;
}
function applyTok(j) { tok.access = j.access_token; tok.exp = Date.now() + (j.expires_in - 60) * 1000; if (j.refresh_token) tok.refresh = j.refresh_token; }
async function signIn() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(8).toString('hex');
  let redirect = '';
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { srv.close(); reject(new Error('Google sign-in timed out.')); }, 180000);
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const c = u.searchParams.get('code'), err = u.searchParams.get('error');
      if (!c && !err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h2 style="font-family:sans-serif">Done. You can close this tab and return to Shop Manager.</h2>');
      clearTimeout(timer); srv.close();
      if (c && u.searchParams.get('state') === state) resolve(c); else reject(new Error(err || 'Google sign-in was cancelled.'));
    });
    srv.listen(0, '127.0.0.1', () => {
      redirect = 'http://127.0.0.1:' + srv.address().port;
      const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', state });
      shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + q);
    });
  });
  applyTok(await tokenReq({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect }));
  const u = await (await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: 'Bearer ' + tok.access } })).json();
  tok.email = u.email || ''; saveAuth();
}
async function ensure() {
  if (tok.access && Date.now() < tok.exp) return tok.access;
  if (!tok.refresh) throw new Error('Please connect your Google account first.');
  applyTok(await tokenReq({ grant_type: 'refresh_token', refresh_token: tok.refresh })); return tok.access;
}
async function g(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + await ensure(), Accept: 'application/json', ...(opt.headers || {}) } });
  const t = await r.text(); if (!r.ok) throw new Error('Google Drive HTTP ' + r.status + ': ' + t); return t;
}
async function findBackup() {
  const q = "'appDataFolder' in parents and name = '" + FILE + "' and trashed = false";
  const j = JSON.parse(await g('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=1&fields=files(id,name,modifiedTime)&q=' + encodeURIComponent(q)));
  return j.files && j.files[0] || null;
}
const status = () => ({ connected: !!tok.email, email: tok.email, authorized: !!tok.access && Date.now() < tok.exp });
const api = {
  status: async () => status(),
  connect: async () => { await signIn(); return status(); },
  refresh: async () => { try { if (tok.refresh) await ensure(); } catch (e) {} return status(); },
  disconnect: async () => { tok = { access: '', exp: 0, refresh: '', email: '' }; try { fs.unlinkSync(authFile()); } catch (e) {} return {}; },
  meta: async () => { const f = await findBackup(); return f ? { found: true, modifiedTime: f.modifiedTime || '' } : { found: false }; },
  download: async () => {
    const f = await findBackup(); if (!f) return { found: false, email: tok.email };
    const json = await g('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(f.id) + '?alt=media');
    return { found: true, json, modifiedTime: f.modifiedTime || '', email: tok.email };
  },
  upload: async ({ json, expectedModifiedTime }) => {
    if (!json || !json.trim()) throw new Error('Backup data is empty.');
    const expected = expectedModifiedTime || '', f = await findBackup(); let mod;
    if (f) {
      if (!expected || expected !== f.modifiedTime) throw new Error('DRIVE_CONFLICT: Drive backup was changed on another device.');
      mod = JSON.parse(await g('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(f.id) + '?uploadType=media&fields=id,modifiedTime', { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: json })).modifiedTime;
    } else {
      if (expected) throw new Error('DRIVE_CONFLICT: The Drive backup file is missing or was removed.');
      const b = 'Sena_' + crypto.randomBytes(8).toString('hex');
      const body = '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name: FILE, mimeType: 'application/json', parents: ['appDataFolder'] }) + '\r\n--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + json + '\r\n--' + b + '--';
      mod = JSON.parse(await g('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body })).modifiedTime;
    }
    return { uploaded: true, modifiedTime: mod || '', email: tok.email };
  }
};
ipcMain.handle('drive', (e, m, a) => api[m](a));
// Windows/Electron bug: after alert()/confirm() the page stops receiving keyboard input. Give focus back.
ipcMain.on('refocus', e => { const w = BrowserWindow.fromWebContents(e.sender); if (w && !w.isDestroyed()) { w.blur(); w.focus(); e.sender.focus(); } });
const DIALOG_FIX = `(()=>{if(window.__dlgFix)return;window.__dlgFix=1;const f=()=>setTimeout(()=>{try{window.DesktopDrive.refocus()}catch(e){}},0);for(const n of ['alert','confirm','prompt']){const o=window[n];window[n]=function(){const r=o.apply(window,arguments);f();return r}}})()`;
function createWindow() {
  const w = new BrowserWindow({ width: 1280, height: 820, autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  w.setMenuBarVisibility(false);
  w.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  w.webContents.on('dom-ready', () => { w.webContents.executeJavaScript(DIALOG_FIX).catch(() => {}); });
  w.on('focus', () => { if (!w.isDestroyed()) w.webContents.focus(); });
  w.loadFile(path.join(__dirname, 'app', 'index.html'));
}
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(() => { loadAuth(); createWindow(); });
app.on('window-all-closed', () => app.quit());
