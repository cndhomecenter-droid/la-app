/* KinTiew web runtime: provides the same `claude.use()` surface the app already
   speaks (db / user / assets), backed by the KinTiew REST API instead of claude.ai.
   Configure with <meta name="kt-api" content="https://api.example.com">.
   No API configured → no shim → the app runs in local preview mode. */
(function () {
  const meta = document.querySelector('meta[name="kt-api"]');
  const BASE = (meta && meta.content || '').replace(/\/+$/, '');
  if (!BASE || window.claude) return;

  const POLL_MS = 15000;
  const tokenKey = 'kt-token';
  const getToken = () => { try { return localStorage.getItem(tokenKey) || ''; } catch (e) { return ''; } };
  const err = (code, message) => Object.assign(new Error(message || code), { code });

  async function api(method, path, body) {
    const headers = { 'Accept': 'application/json' };
    const t = getToken();
    if (t) headers['Authorization'] = 'Bearer ' + t;
    let init = { method, headers };
    if (body instanceof Blob) { headers['Content-Type'] = body.type || 'application/octet-stream'; init.body = body; }
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    let res;
    try { res = await fetch(BASE + path, init); } catch (e) { throw err('unavailable', 'network'); }
    if (res.status === 401 || res.status === 403) throw err('invalid_argument', 'not allowed');
    if (res.status === 413) throw err('quota_exceeded', 'too large');
    if (!res.ok) throw err('unavailable', 'HTTP ' + res.status);
    return res.status === 204 ? null : res.json();
  }

  // Collections the app reads with orderBy/limit/onSnapshot → GET /<col> polled.
  const COLS = { posts: '/posts', stories: '/stories', comments: '/comments', shopposts: '/shopposts', shops: '/shops' };
  // Normalize API rows to the field names the app uses (accepts both shapes).
  const authorId = a => a == null ? undefined : (typeof a === 'object' ? (a.id || a.userId) : a);
  const norm = (r) => {
    if (!r || typeof r !== 'object') return r;
    const o = { ...r };
    if (o.shop === undefined && o.shopId !== undefined) o.shop = o.shopId;
    if (o.photo === undefined) o.photo = o.photoUrl || o.photoId || o.cover || null;
    // API may return server-relative upload paths (/uploads/x.jpg): make them absolute against the API base.
    const abs = v => (typeof v === 'string' && v.startsWith('/uploads/') && /^https:\/\//.test(BASE)) ? BASE.replace(/\/+$/, '') + v : v;
    o.photo = abs(o.photo); if (o.logo !== undefined) o.logo = abs(o.logo);
    if (o.by === undefined) o.by = authorId(o.author) || o.userId;
    if (o.ts === undefined && o.createdAt) o.ts = Date.parse(o.createdAt) || undefined;
    if (o.post === undefined && o.postId !== undefined) o.post = o.postId;
    return o;
  };
  // Outgoing: send both spellings so either backend shape accepts it.
  const out = (d) => { const o = { ...d }; if (o.shop !== undefined) o.shopId = o.shop; if (o.photo !== undefined) { o.photoId = o.photo; o.cover = o.photo; } if (o.post !== undefined) o.postId = o.post; return o; };
  const snapOf = (rows) => {
    const docs = rows.map(norm).map(r => ({ id: String(r.id), exists: true, data: () => r, metadata: { fromCache: false, hasPendingWrites: false } }));
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] };
  };
  const listeners = new Map(); // path -> Set(refresh fn)
  const refreshPath = (p) => { const s = listeners.get(p); if (s) s.forEach(fn => fn()); };

  function query(col) {
    const path = COLS[col];
    if (!path) throw new TypeError('unknown collection ' + col);
    let lim = 200;
    const q = {
      orderBy() { return q; }, where() { return q; },
      limit(n) { lim = n; return q; },
      onSnapshot(next, onError) {
        let dead = false;
        const run = async () => {
          if (dead) return;
          try { const rows = await api('GET', path + '?limit=' + lim); if (!dead) next(snapOf(Array.isArray(rows) ? rows : [])); }
          catch (e) { /* transient: keep polling silently, like the platform does */ }
        };
        const set = listeners.get(path) || new Set(); set.add(run); listeners.set(path, set);
        run(); const t = setInterval(run, POLL_MS);
        return () => { dead = true; clearInterval(t); set.delete(run); };
      },
      async add(data) { const r = await api('POST', path, out(data)); refreshPath(path); return { id: r && r.id }; },
      doc(id) { return docRef(col + '/' + id); },
      async get() { return snapOf(await api('GET', path + '?limit=' + lim)); }
    };
    return q;
  }

  function docRef(p) {
    const [col, id] = p.split('/');
    if (col === 'shared' && id === 'state') {
      return {
        path: p,
        onSnapshot(next) {
          let dead = false;
          const run = async () => {
            if (dead) return;
            try { const b = await api('GET', '/state'); if (!dead) next({ id: 'state', exists: !!b, data: () => b || undefined, metadata: { fromCache: false, hasPendingWrites: false } }); }
            catch (e) { }
          };
          const set = listeners.get('/state') || new Set(); set.add(run); listeners.set('/state', set);
          run(); const t = setInterval(run, POLL_MS);
          return () => { dead = true; clearInterval(t); set.delete(run); };
        },
        async set(body) { await api('PUT', '/state', body); refreshPath('/state'); },
        async get() { const b = await api('GET', '/state'); return { id: 'state', exists: !!b, data: () => b }; }
      };
    }
    const path = COLS[col];
    return {
      path: p,
      async delete() { await api('DELETE', path + '/' + encodeURIComponent(id)); refreshPath(path); },
      async set(body) { await api('PUT', path + '/' + encodeURIComponent(id), body); refreshPath(path); },
      onSnapshot() { return () => { }; }
    };
  }

  const db = { collection: query, doc: docRef };

  let me = null;
  const storedUser = () => { try { return JSON.parse(localStorage.getItem('kt-user') || 'null'); } catch (e) { return null; } };
  const loadMe = async () => {
    if (me) return me;
    if (!getToken()) return (me = { id: null });
    try { me = await api('GET', '/me'); }
    catch (e) { const u = storedUser(); me = u ? { id: u.id || null, name: u.name || '', owner: false, admin: u.role === 'admin' } : { id: null }; }
    return me;
  };
  const nameCache = {};
  const user = {
    async id() { return (await loadMe()).id || null; },
    async can(what) { if (what !== 'data.write') return null; return !!(await loadMe()).id; },
    async isOwner() { return !!(await loadMe()).owner; },
    async canEdit() { return !!(await loadMe()).admin; },
    async me() { const m = await loadMe(); return { id: m.id || null, name: m.name || '', avatarUrl: '', color: '#e3b04b', email: null, isOwner: !!m.owner, canEdit: !!m.admin }; },
    async profiles(ids) {
      const list = [].concat(ids).filter(Boolean);
      const need = list.filter(i => !(i in nameCache));
      if (need.length) { try { const r = await api('GET', '/users?ids=' + need.map(encodeURIComponent).join(',')); (r || []).forEach(u => { nameCache[u.id] = u.name || ''; }); } catch (e) { } need.forEach(i => { if (!(i in nameCache)) nameCache[i] = ''; }); }
      return Object.fromEntries(list.map(i => [i, { id: i, name: nameCache[i] || '', avatarUrl: '', color: '#e3b04b', email: null, isMe: me && me.id === i, guest: false, roles: null }]));
    }
  };

  const assets = { async upload(blob) { const r = await api('POST', '/upload', blob); return { id: r.url, url: r.url, sizeBytes: blob.size, contentType: blob.type }; } };

  window.claude = { use: async (n) => n === 'db' ? db : n === 'user' ? user : n === 'assets' ? (getToken() ? assets : null) : null };
  const setToken = (t, u) => { try { localStorage.setItem(tokenKey, t || ''); localStorage.setItem('kt-user', JSON.stringify(u || null)); } catch (e) { } me = null; };
  window.KT = { api, BASE, setToken, getToken };

  /* ---------- ເຂົ້າສູ່ລະບົບດ້ວຍເບີໂທ + OTP ---------- */
  function loginUI() {
    const css = document.createElement('style');
    css.textContent = `.kt-login-btn{font:inherit;font-size:.8rem;font-weight:700;border:1px solid #e3b04b;background:#e3b04b;color:#1a1205;border-radius:10px;padding:6px 10px;cursor:pointer;white-space:nowrap}
.kt-dlg{position:fixed;inset:0;z-index:60;background:rgba(4,7,15,.9);display:grid;place-items:center;padding:20px}
.kt-box{width:100%;max-width:380px;background:#111a30;border:1px solid rgba(227,176,75,.4);border-radius:20px;padding:22px;display:flex;flex-direction:column;gap:12px;color:#eef2fb;font-family:'Noto Sans Lao',system-ui,sans-serif}
.kt-box h2{margin:0;font-family:'Phetsarath','Noto Sans Lao',sans-serif;font-size:1.3rem;color:#f3e3b5}
.kt-box input{font:inherit;font-size:1.1rem;border:1px solid rgba(255,255,255,.2);background:#0b1224;color:#eef2fb;border-radius:12px;padding:12px;letter-spacing:.05em}
.kt-box button{font:inherit;font-weight:700;border-radius:12px;padding:12px;cursor:pointer;border:0}
.kt-box .pri{background:#e3b04b;color:#1a1205}.kt-box .sec{background:transparent;color:#9aa6c2;border:1px solid rgba(255,255,255,.15)}
.kt-box .msg{font-size:.85rem;color:#ff8a7a;min-height:1.2em}`;
    document.head.appendChild(css);
    const tools = document.querySelector('.tools');
    if (!tools) return;
    const btn = document.createElement('button');
    btn.className = 'kt-login-btn';
    const paintBtn = () => { btn.textContent = getToken() ? 'ອອກຈາກລະບົບ' : 'ເຂົ້າສູ່ລະບົບ'; };
    paintBtn();
    tools.insertBefore(btn, tools.firstChild);
    btn.onclick = () => {
      if (getToken()) { setToken('', null); location.reload(); return; }
      const d = document.createElement('div'); d.className = 'kt-dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'ເຂົ້າສູ່ລະບົບ');
      d.innerHTML = `<div class="kt-box"><h2>ເຂົ້າສູ່ລະບົບ ລາ</h2>
        <div style="font-size:.9rem;color:#9aa6c2">ໃສ່ເບີໂທ ເພື່ອຮັບລະຫັດ OTP. ໃຊ້ເພື່ອໂພສ ຣີວິວ ເອົາຄິວ ແລະລົງທະບຽນຮ້ານ</div>
        <label for="kt-phone" style="font-size:.8rem;color:#9aa6c2">ເບີໂທ</label><input id="kt-phone" inputmode="tel" autocomplete="tel" placeholder="020 xxxx xxxx">
        <div id="kt-otp-row" hidden><label for="kt-otp" style="font-size:.8rem;color:#9aa6c2">ລະຫັດ OTP</label><input id="kt-otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="xxxxxx" style="width:100%;box-sizing:border-box"></div>
        <div class="msg" id="kt-msg" role="status"></div>
        <button class="pri" id="kt-go">ຂໍລະຫັດ OTP</button><button class="sec" id="kt-cancel">ຍົກເລີກ</button></div>`;
      document.body.appendChild(d);
      const $ = s => d.querySelector(s); let step = 1;
      $('#kt-cancel').onclick = () => d.remove();
      $('#kt-phone').focus();
      $('#kt-go').onclick = async () => {
        const phone = $('#kt-phone').value.replace(/[^0-9+]/g, '');
        if (phone.length < 8) { $('#kt-msg').textContent = 'ເບີໂທບໍ່ຖືກຕ້ອງ'; return; }
        $('#kt-go').disabled = true; $('#kt-msg').textContent = '';
        try {
          if (step === 1) { await api('POST', '/auth/otp/request', { phone }); step = 2; $('#kt-otp-row').hidden = false; $('#kt-go').textContent = 'ຢືນຢັນ'; $('#kt-otp').focus(); }
          else {
            const r = await api('POST', '/auth/otp/verify', { phone, otp: $('#kt-otp').value.trim() });
            if (!r || !r.token) throw Object.assign(new Error('bad'), { code: 'invalid_argument' });
            setToken(r.token, r.user || null); location.reload();
          }
        } catch (e) { $('#kt-msg').textContent = step === 2 ? 'ລະຫັດບໍ່ຖືກ ຫຼືໝົດອາຍຸ' : 'ສົ່ງລະຫັດບໍ່ສຳເລັດ ລອງອີກຄັ້ງ'; }
        finally { $('#kt-go').disabled = false; }
      };
    };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loginUI); else loginUI();
})();
