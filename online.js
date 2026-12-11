// Online play for 짹짹이 모여라: rooms, random matching and the shared move log.
// Unity calls MoaNet.call(command, json) through Online.jslib; answers go back with SendMessage("Net", ...).
// The game logic itself stays in C# (OnlineSession): this file only stores and relays.
(function () {
  "use strict";

  const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   // no 0/O or 1/I
  const MAX_PLAYERS = 6;

  const net = { backend: null, uid: null, code: null, started: false, subs: [], ready: null };
  // this file loads alongside the game: calls made before it arrived were queued by the page's stand-in
  const early = (window.MoaNet && window.MoaNet.pending) || [];
  window.MoaNet = net;

  // Unity can call in before the page has its instance (during the first scene load): hold answers until then
  let unity = null;
  const waiting = [];
  Object.defineProperty(net, "unity", {
    get: () => unity,
    set: v => { unity = v; while (unity && waiting.length) unity.SendMessage("Net", ...waiting.shift()); },
  });

  function emit(method, value) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (unity) unity.SendMessage("Net", method, text);
    else waiting.push([method, text]);
  }

  function fail(message, err) {
    if (err) console.error("[MoaNet]", message, err);
    emit("OnNetError", message);
  }

  // ------------------------------------------------------------------ storage backends

  function firebaseBackend(config) {
    firebase.initializeApp(config);
    const auth = firebase.auth();
    const db = firebase.database();
    return {
      name: "firebase",
      async signIn() {
        await auth.setPersistence(firebase.auth.Auth.Persistence.SESSION);   // one player per tab, kept on reload
        const user = auth.currentUser || (await auth.signInAnonymously()).user;
        return user.uid;
      },
      async get(p) { return (await db.ref(p).get()).val(); },
      set(p, v) { return db.ref(p).set(v); },
      update(p, v) { return db.ref(p).update(v); },
      remove(p) { return db.ref(p).remove(); },
      async tx(p, fn) {
        const r = await db.ref(p).transaction(fn, undefined, false);
        return { committed: r.committed, val: r.snapshot.val() };
      },
      onValue(p, cb) { const r = db.ref(p), h = s => cb(s.val()); r.on("value", h); return () => r.off("value", h); },
      onChild(p, cb) { const r = db.ref(p), h = s => cb(s.key, s.val()); r.on("child_added", h); return () => r.off("child_added", h); },
      onDisconnectRemove(p) { return db.ref(p).onDisconnect().remove(); },
      cancelDisconnect(p) { return db.ref(p).onDisconnect().cancel(); },
      async queryEqual(p, child, value, limit) {
        return (await db.ref(p).orderByChild(child).equalTo(value).limitToLast(limit).get()).val() || {};
      },
      now() { return firebase.database.ServerValue.TIMESTAMP; },
    };
  }

  // Stand-in for testing without a server: one JSON tree in localStorage, shared by the tabs of this browser.
  function localBackend() {
    const KEY = "moa.fakedb";
    const read = () => JSON.parse(localStorage.getItem(KEY) || "{}");
    const keys = p => p.split("/").filter(Boolean);
    const getAt = (t, p) => keys(p).reduce((o, k) => (o == null || o[k] === undefined ? null : o[k]), t);
    const clone = v => (v == null ? null : JSON.parse(JSON.stringify(v)));
    const stamp = v => JSON.parse(JSON.stringify(v === undefined ? null : v, (k, x) => (x && x[".sv"] === "timestamp" ? Date.now() : x)));
    function setAt(t, p, v) {
      const ks = keys(p);
      let o = t;
      for (let i = 0; i < ks.length - 1; i++) {
        if (typeof o[ks[i]] !== "object" || o[ks[i]] === null) o[ks[i]] = {};
        o = o[ks[i]];
      }
      if (v === null || v === undefined) delete o[ks[ks.length - 1]];
      else o[ks[ks.length - 1]] = v;
    }
    const subs = [];
    function deliver(s, t) {
      const v = getAt(t, s.path);
      if (s.type === "value") {
        const j = JSON.stringify(v);
        if (j !== s.last) { s.last = j; s.cb(clone(v)); }
      } else if (v && typeof v === "object") {
        for (const k of Object.keys(v)) if (!s.seen.has(k)) { s.seen.add(k); s.cb(k, clone(v[k])); }
      }
    }
    const fire = () => { const t = read(); subs.slice().forEach(s => deliver(s, t)); };
    function write(t) { localStorage.setItem(KEY, JSON.stringify(t)); setTimeout(fire, 0); }
    window.addEventListener("storage", e => { if (e.key === KEY) fire(); });
    const onLeave = [];
    window.addEventListener("pagehide", () => {
      const t = read();
      onLeave.forEach(p => setAt(t, p, null));
      localStorage.setItem(KEY, JSON.stringify(t));
    });
    function sub(path, type, cb) {
      const s = { path, type, cb, seen: new Set(), last: undefined };
      subs.push(s);
      setTimeout(() => deliver(s, read()), 0);
      return () => { const i = subs.indexOf(s); if (i >= 0) subs.splice(i, 1); };
    }
    return {
      name: "local",
      async signIn() {
        let id = sessionStorage.getItem("moa.uid");
        if (!id) { id = "u" + Math.random().toString(36).slice(2, 10); sessionStorage.setItem("moa.uid", id); }
        return id;
      },
      async get(p) { return clone(getAt(read(), p)); },
      async set(p, v) { const t = read(); setAt(t, p, stamp(v)); write(t); },
      async update(p, o) { const t = read(); for (const k in o) setAt(t, p + "/" + k, stamp(o[k])); write(t); },
      async remove(p) { const t = read(); setAt(t, p, null); write(t); },
      async tx(p, fn) {
        const t = read();
        const cur = getAt(t, p);
        const next = fn(clone(cur));
        if (next === undefined) return { committed: false, val: clone(cur) };
        setAt(t, p, stamp(next));
        write(t);
        return { committed: true, val: clone(getAt(t, p)) };
      },
      onValue(p, cb) { return sub(p, "value", cb); },
      onChild(p, cb) { return sub(p, "child", cb); },
      async onDisconnectRemove(p) { onLeave.push(p); },
      async cancelDisconnect(p) { const i = onLeave.indexOf(p); if (i >= 0) onLeave.splice(i, 1); },
      async queryEqual(p, child, value) {
        const all = getAt(read(), p) || {};
        const out = {};
        for (const k of Object.keys(all)) if (all[k] && all[k][child] === value) out[k] = clone(all[k]);
        return out;
      },
      now() { return { ".sv": "timestamp" }; },
    };
  }

  function ensure() {
    if (!net.ready) {
      net.ready = (async () => {
        const cfg = window.FIREBASE_CONFIG;
        net.backend = cfg && window.firebase ? firebaseBackend(cfg) : localBackend();
        net.uid = await net.backend.signIn();
        console.log("[MoaNet] backend", net.backend.name);
      })().catch(e => { net.ready = null; throw e; });
    }
    return net.ready;
  }

  // ------------------------------------------------------------------ rooms

  const B = () => net.backend;
  const roomPath = code => "rooms/" + code;

  function newCode() {
    let s = "";
    for (let i = 0; i < 5; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return s;
  }

  function entry(arg) {
    return { name: String(arg.name || "").slice(0, 8), avatar: arg.avatar | 0, joinedAt: B().now() };
  }

  function sortedPlayers(players) {
    return Object.entries(players || {})
      .map(([id, p]) => ({ id, name: p.name || "", avatar: p.avatar | 0, joinedAt: typeof p.joinedAt === "number" ? p.joinedAt : 0 }))
      .sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
  }

  function link(code) { return location.origin + location.pathname + "?room=" + code; }

  async function create(arg) {
    await ensure();
    await leaveQuietly();
    for (let i = 0; i < 6; i++) {
      const code = newCode();
      const room = {
        createdAt: B().now(), state: "waiting", isPublic: !!arg.isPublic,
        players: { [net.uid]: entry(arg) },
      };
      if (arg.isPublic) room.open = true;
      const r = await B().tx(roomPath(code), cur => (cur === null ? room : undefined));
      if (r.committed) return enter(code);
    }
    fail("방을 만들지 못했어요. 다시 해 주세요.");
  }

  /// Joins a waiting room, or comes back to a game I am seated in. Returns false when not possible.
  async function tryJoin(code, arg) {
    let reason = "";
    const r = await B().tx(roomPath(code), cur => {
      if (cur === null) return null;   // Firebase may call first with no data; null keeps it absent
      cur.players = cur.players || {};
      if (cur.players[net.uid]) return cur;
      const seated = Array.isArray(cur.seats) && cur.seats.some(s => s && s.id === net.uid);
      if (cur.state === "playing" && seated) { cur.players[net.uid] = entry(arg); return cur; }
      if (cur.state !== "waiting") { reason = "이미 게임이 시작된 방이에요."; return; }
      const n = Object.keys(cur.players).length;
      if (n >= MAX_PLAYERS) { reason = "방이 꽉 찼어요."; return; }
      cur.players[net.uid] = entry(arg);
      if (n + 1 >= MAX_PLAYERS) delete cur.open;
      return cur;
    });
    if (r.committed && r.val && r.val.players && r.val.players[net.uid]) return { ok: true };
    return { ok: false, reason: reason || "방을 찾을 수 없어요. 코드를 확인해 주세요." };
  }

  async function join(arg) {
    await ensure();
    const code = String(arg.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 5) return fail("방 코드는 5글자예요.");
    if (net.code !== code) await leaveQuietly();
    const res = await tryJoin(code, arg);
    if (!res.ok) return fail(res.reason);
    enter(code);
  }

  async function quickMatch(arg) {
    await ensure();
    await leaveQuietly();
    const open = await B().queryEqual("rooms", "open", true, 30);
    const rooms = Object.entries(open)
      .map(([code, r]) => ({ code, r, n: Object.keys(r.players || {}).length }))
      .filter(x => x.r.state === "waiting");
    for (const x of rooms.filter(x => x.n === 0)) B().update(roomPath(x.code), { open: null }).catch(() => {});   // abandoned
    const candidates = rooms.filter(x => x.n > 0 && x.n < MAX_PLAYERS).sort((a, b) => b.n - a.n);
    for (const x of candidates) {
      const res = await tryJoin(x.code, arg);
      if (res.ok) return enter(x.code);
    }
    return create(Object.assign({}, arg, { isPublic: true }));
  }

  function enter(code) {
    net.code = code;
    net.started = false;
    const base = roomPath(code);
    B().onDisconnectRemove(base + "/players/" + net.uid);
    let state = "waiting", isPublic = false, players = [];
    const report = () => emit("OnRoom", {
      code, isPublic, myId: net.uid, state, link: link(code), backend: B().name,
      players: players.map(p => ({ id: p.id, name: p.name, avatar: p.avatar })),
    });
    net.subs.push(B().onValue(base + "/isPublic", v => { isPublic = !!v; report(); }));
    net.subs.push(B().onValue(base + "/players", v => { players = sortedPlayers(v); report(); }));
    net.subs.push(B().onValue(base + "/state", async v => {
      state = v || "gone";
      report();
      if (state !== "playing" || net.started) return;
      net.started = true;
      const [seed, level, seats] = await Promise.all([B().get(base + "/seed"), B().get(base + "/level"), B().get(base + "/seats")]);
      const list = (Array.isArray(seats) ? seats : Object.values(seats || {}))
        .map(s => ({ id: (s && s.id) || "", name: (s && s.name) || "", avatar: (s && s.avatar) | 0 }));
      emit("OnStart", { seed: seed | 0, level: level | 0, seats: list });
      net.subs.push(B().onChild(base + "/log", (k, val) => emit("OnLog", k + "|" + val)));
    }));
  }

  async function startGame(arg) {
    if (!net.code) return;
    const total = arg.total | 0, level = arg.level | 0;
    const r = await B().tx(roomPath(net.code), cur => {
      if (cur === null) return null;
      if (cur.state !== "waiting") return;
      const ps = sortedPlayers(cur.players);
      if (!ps.length) return;
      const count = Math.max(2, Math.min(MAX_PLAYERS, Math.max(total, ps.length)));
      const used = new Set(ps.map(p => p.avatar));
      const pool = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].filter(a => !used.has(a)).sort(() => Math.random() - 0.5);
      const seats = ps.map(p => ({ id: p.id, name: p.name, avatar: p.avatar }));
      for (let k = 1; seats.length < count; k++) seats.push({ id: "", name: "AI " + k, avatar: pool.length ? pool.pop() : 1 });
      cur.seats = seats;
      cur.seed = Math.floor(Math.random() * 2000000000);
      cur.level = level;
      cur.state = "playing";
      cur.startedAt = B().now();
      delete cur.open;
      return cur;
    });
    if (!r.committed) fail("게임을 시작하지 못했어요.");
  }

  async function propose(arg) {
    if (!net.code) return;
    const slot = arg.slot | 0, move = String(arg.move || "");
    await B().tx(roomPath(net.code) + "/log/" + slot, cur => (cur === null ? move : undefined));
  }

  function unsubscribe() {
    net.subs.forEach(u => { try { u(); } catch (e) { /* already gone */ } });
    net.subs = [];
  }

  async function leaveQuietly() {
    const code = net.code;
    unsubscribe();
    net.code = null;
    net.started = false;
    if (!code || !net.backend) return;
    const mine = roomPath(code) + "/players/" + net.uid;
    try {
      await B().cancelDisconnect(mine);
      await B().remove(mine);
      await B().tx(roomPath(code), cur => (cur && !cur.players ? null : undefined));   // the last one out removes the room
    } catch (e) { console.warn("[MoaNet] leave", e); }
  }

  function copy(arg) {
    const text = String(arg.text || "");
    const done = ok => emit("OnCopied", ok ? "1" : "0");
    const fallback = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        const ok = document.execCommand("copy");
        ta.remove(); done(ok);
      } catch (e) { done(false); }
    };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(() => done(true), fallback);
    else fallback();
  }

  const commands = {
    create, join, quickMatch, startGame, propose, copy,
    leave: () => leaveQuietly(),
    urlRoom: () => {
      const code = new URLSearchParams(location.search).get("room") || "";
      emit("OnUrlRoom", code.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5));
    },
  };

  net.call = function (cmd, json) {
    let arg = {};
    try { arg = json ? JSON.parse(json) : {}; } catch (e) { /* empty */ }
    const fn = commands[cmd];
    if (!fn) return console.warn("[MoaNet] unknown command", cmd);
    Promise.resolve()
      .then(() => fn(arg))
      .catch(e => fail("서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.", e));
  };

  if (window.Store && window.Store.unity) net.unity = window.Store.unity;
  early.forEach(([cmd, json]) => net.call(cmd, json));
})();
