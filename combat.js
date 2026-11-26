'use strict';

/**
 * combat.js - Auto attack untuk bot AFK (tanpa dependency tambahan)
 *
 *  - Deteksi mob di sekitar (default 16 blok), target = mob hostile terdekat
 *  - Smart delay: delay serangan manual, atau otomatis dari attribute attack_speed
 *    yang dikirim server (sudah termasuk modifier senjata / efek / plugin custom)
 *  - Kiting: maju ke mob, pukul, mundur/lari supaya jarak >= keepDistance (default 2 blok)
 *  - Zona: tidak pernah lebih jauh dari maxDistance (default 18 blok) dari titik asal
 *  - Hindari jurang (fall damage), lava, api, kaktus, dsb
 *  - Auto look instan ke mob; serangan dikirim 1 tick setelah rotasi supaya server sudah sinkron
 *  - Tambahan: auto equip senjata, auto makan, kabur saat HP rendah, hindari creeper/warden
 */

/* ------------------------------------------------------------------ */
/* Default & data                                                      */
/* ------------------------------------------------------------------ */

const { createNav } = require('./nav');

const COMBAT_DEFAULTS = {
  enabled: true,
  startDelay: 3000, // jeda setelah join command selesai, sebelum titik asal dicatat
  detectRange: 16, // jarak deteksi mob
  maxDistance: 18, // batas zona dari titik asal
  returnRadius: 1.5, // kalau lebih jauh dari ini dan tidak ada mob, kembali ke titik asal
  keepDistance: 2, // jarak minimal dari mob (blok)
  attackRange: 'auto', // 'auto' = baca attribute server (default 3.0), atau angka
  maxSafeDrop: 2, // tinggi jatuh maksimal yang masih dianggap aman (fall damage mulai > 3)
  lineOfSight: true, // jangan pukul mob yang terhalang blok
  autoEquip: true,
  targets: { include: [], exclude: [] },
  avoid: ['creeper', 'warden', 'ender_dragon', 'wither'],
  delay: { mode: 'auto', manual: 625, margin: 40, min: 100, max: 3000, attribute: 'attack_speed' },
  autoEat: { enabled: true, below: 14 },
  lowHealth: { flee: 8, resume: 14 },
  log: true,
};

const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'spider', 'cave_spider', 'slime', 'magma_cube', 'witch', 'pillager', 'vindicator', 'evoker',
  'illusioner', 'ravager', 'vex', 'phantom', 'silverfish', 'endermite', 'blaze', 'ghast',
  'guardian', 'elder_guardian', 'hoglin', 'zoglin', 'piglin_brute', 'shulker', 'breeze', 'creaking',
  'giant',
]);
// Netral: tidak diserang kecuali dimasukkan ke targets.include
const NEUTRAL = new Set([
  'enderman', 'zombified_piglin', 'piglin', 'iron_golem', 'wolf', 'bee', 'polar_bear', 'llama',
  'trader_llama', 'panda', 'goat', 'dolphin', 'fox', 'snow_golem',
]);
// Mob jarak jauh: tidak perlu dijauhi, justru didekati
const RANGED = new Set([
  'skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast', 'breeze', 'evoker', 'illusioner',
]);
const DANGER = new Set([
  'lava', 'fire', 'soul_fire', 'cactus', 'sweet_berry_bush', 'magma_block', 'campfire',
  'soul_campfire', 'wither_rose', 'powder_snow', 'cobweb',
]);
const BAD_FOOD = new Set([
  'rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chicken', 'golden_apple',
  'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew', 'raw_chicken',
]);
const GOOD_FOOD = new Set([
  'bread', 'apple', 'carrot', 'golden_carrot', 'baked_potato', 'cooked_beef', 'cooked_porkchop',
  'cooked_mutton', 'cooked_chicken', 'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'melon_slice',
  'pumpkin_pie', 'cookie', 'beetroot', 'sweet_berries', 'mushroom_stew', 'rabbit_stew', 'beetroot_soup',
]);
const WEAPON_TIER = { netherite: 6, diamond: 5, iron: 4, stone: 3, golden: 2, gold: 2, wooden: 1, wood: 1 };

const KEYS = ['forward', 'back', 'left', 'right', 'sprint'];
const OFFSETS = [0, 22.5, 45, 67.5, 90].map((d) => (d * Math.PI) / 180);
const SAMPLES = [0.7, 1.4];
const SIDE_MARGIN = 0.45;
const EYE = 1.62;

/* ------------------------------------------------------------------ */
/* Config helper                                                       */
/* ------------------------------------------------------------------ */

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

// defaults <- config global <- config slot
function mergeCombatConfig(globalConf, slotConf) {
  return deepMerge(deepMerge(COMBAT_DEFAULTS, globalConf || {}), slotConf || {});
}

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const normAngle = (a) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};
const unit = (dx, dz) => {
  const l = Math.hypot(dx, dz);
  return l < 1e-6 ? null : { x: dx / l, z: dz / l };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Nilai akhir attribute = base + modifier (operasi 0 add, 1 multiply base, 2 multiply total)
function attrValue(a) {
  if (typeof a === 'number') return a;
  if (!a || typeof a !== 'object') return null;
  const base = Number(a.value !== undefined ? a.value : a.base);
  if (!Number.isFinite(base)) return null;
  const mods = Array.isArray(a.modifiers) ? a.modifiers : [];
  const opOf = (m) => {
    if (typeof m.operation === 'number') return m.operation;
    const s = String(m.operation).toLowerCase();
    if (s.includes('total')) return 2;
    if (s.includes('multiply')) return 1;
    return 0;
  };
  let x = base;
  for (const m of mods) if (opOf(m) === 0) x += Number(m.amount) || 0;
  let y = x;
  for (const m of mods) if (opOf(m) === 1) y += x * (Number(m.amount) || 0);
  for (const m of mods) if (opOf(m) === 2) y *= 1 + (Number(m.amount) || 0);
  return y;
}

/* ------------------------------------------------------------------ */
/* Modul utama                                                         */
/* ------------------------------------------------------------------ */

function attachCombat(bot, rawConf, io) {
  const conf = mergeCombatConfig({}, rawConf);
  conf.detectRange = num(conf.detectRange, 16);
  conf.maxDistance = num(conf.maxDistance, 18);
  conf.keepDistance = num(conf.keepDistance, 2);
  conf.returnRadius = num(conf.returnRadius, 1.5);
  conf.maxSafeDrop = num(conf.maxSafeDrop, 2);

  const say = (text) => {
    if (conf.log) io.log('COMBAT', text);
  };
  const Vec3 = bot.entity.position.constructor; // Vec3 dari mineflayer, tanpa require tambahan
  const lowerSet = (arr) => new Set((arr || []).map((s) => String(s).toLowerCase()));
  const includeSet = lowerSet(conf.targets.include);
  const excludeSet = lowerSet(conf.targets.exclude);
  const avoidSet = lowerSet(conf.avoid);
  const hardRadius = Math.max(conf.maxDistance - 0.6, 1);

  // ---- state ----
  let active = false;
  let origin = null;
  let lastPos = null;
  let tickN = 0;
  let mode = 'idle';
  let target = null;
  let retreating = false;
  let approaching = false;
  let returning = false;
  let fleeing = false;
  let eating = false;
  let equipping = false;
  let preferSign = 1;
  let stuck = 0;
  let approachTrack = null;
  let lastAttackAt = 0;
  let weaponCheckAt = 0;
  let nextFoodCheck = 0;
  let lastNoFoodLog = 0;
  let lastTargetLog = 0;
  let lastModeLog = 0;
  let lastModeName = 'idle';
  let losBlockedAt = 0;
  let eatId = 0;
  let lastDelayLog = 0;
  let lastDelayMs = null;
  let hits = 0;
  let kills = 0;
  let errCount = 0;
  let reanchor = false;
  const hist = [];
  const ignored = new Map();
  const dead = new Map();
  const hitMap = new Map();

  /* ---------------- attribute & delay ---------------- */

  function readAttr(pattern) {
    const attrs = bot.entity && bot.entity.attributes;
    if (!attrs) return null;
    const want = String(pattern).toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const [key, a] of Object.entries(attrs)) {
      if (String(key).toLowerCase().replace(/[^a-z0-9]/g, '').endsWith(want)) {
        const v = attrValue(a);
        if (v !== null) return v;
      }
    }
    return null;
  }

  function computeDelay() {
    const d = conf.delay;
    const min = num(d.min, 100);
    const max = num(d.max, 3000);
    let ms;
    let source;
    if (d.mode === 'manual') {
      ms = num(d.manual, 625);
      source = 'manual';
    } else {
      const speed = readAttr(d.attribute || 'attack_speed');
      if (speed !== null && speed > 0) {
        ms = 1000 / speed + num(d.margin, 40);
        source = `auto dari attack_speed ${Math.round(speed * 100) / 100}`;
      } else {
        ms = num(d.manual, 625);
        source = 'auto, attribute tidak ada -> pakai delay manual';
      }
    }
    return { ms: clamp(ms, min, Math.max(min, max)), source };
  }

  function attackDelay() {
    const { ms, source } = computeDelay();
    const now = Date.now();
    if ((lastDelayMs === null || Math.abs(ms - lastDelayMs) > 5) && now - lastDelayLog > 2000) {
      say(`Delay serangan ${Math.round(ms)} ms (${source})`);
      lastDelayMs = ms;
      lastDelayLog = now;
    }
    return ms;
  }

  function currentReach() {
    if (conf.attackRange !== 'auto') return num(conf.attackRange, 2.9);
    const r = readAttr('entityinteractionrange');
    if (r !== null && r >= 1 && r <= 8) return r - 0.1;
    return 2.9;
  }

  /* ---------------- dunia & navigasi ---------------- */

  const nav = createNav(bot, { Vec3, danger: DANGER, maxSafeDrop: conf.maxSafeDrop });
  const blocked = new Map(); // "bx,bz" -> waktu kedaluwarsa: sel yang terbukti tidak bisa dilewati
  let blockedVer = 0;
  let path = null;
  let forceJump = 0;

  function blockCell(x, z, ms) {
    blocked.set(`${Math.floor(x)},${Math.floor(z)}`, Date.now() + ms);
    blockedVer += 1;
  }
  const distOrigin = (p) => (origin ? Math.hypot(p.x - origin.x, p.y - origin.y, p.z - origin.z) : 0);
  const zoneObj = () => ({ x: origin.x, y: origin.y, z: origin.z, hard: hardRadius });

  // Jarak dari mata (berdiri di px,py,pz) ke hitbox mob (seperti pengecekan reach server)
  function reachFrom(px, py, pz, e) {
    const ey = py + EYE;
    const w = (Number(e.width) || 0.6) / 2;
    const h = Number(e.height) || 1.8;
    const cx = clamp(px, e.position.x - w, e.position.x + w);
    const cy = clamp(ey, e.position.y, e.position.y + h);
    const cz = clamp(pz, e.position.z - w, e.position.z + w);
    return Math.hypot(px - cx, ey - cy, pz - cz);
  }
  const reachDist = (e) => {
    const p = bot.entity.position;
    return reachFrom(p.x, p.y, p.z, e);
  };

  function aimAt(e) {
    const p = bot.entity.position;
    const ey = p.y + EYE;
    const h = Number(e.height) || 1.8;
    const ax = e.position.x;
    const az = e.position.z;
    const ay = clamp(ey, e.position.y + 0.15, e.position.y + h - 0.15);
    const dx = ax - p.x;
    const dz = az - p.z;
    return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(ay - ey, Math.hypot(dx, dz)) };
  }

  // true kalau tidak ada blok di antara mata (ex,ey,ez) dan badan mob
  function rayClearFrom(ex, ey, ez, e) {
    if (!bot.world || typeof bot.world.raycast !== 'function') return true;
    try {
      const eye = new Vec3(ex, ey, ez);
      const h = Number(e.height) || 1.8;
      const to = new Vec3(e.position.x, clamp(ey, e.position.y + 0.15, e.position.y + h - 0.15), e.position.z);
      const dir = to.minus(eye);
      const len = dir.norm();
      if (len < 0.05) return true;
      const hit = bot.world.raycast(eye, dir.scaled(1 / len), len);
      if (!hit) return true;
      const hp = hit.intersect || hit.position;
      return eye.distanceTo(hp) >= len - 0.25;
    } catch {
      return true;
    }
  }
  const rayClear = (e) => {
    const p = bot.entity.position;
    return rayClearFrom(p.x, p.y + EYE, p.z, e);
  };
  const hasLineOfSight = (e) => !conf.lineOfSight || rayClear(e);

  /* ---------------- klasifikasi mob ---------------- */

  function classify(e, name) {
    if (excludeSet.has(name)) return null;
    if (avoidSet.has(name)) return 'avoid';
    if (includeSet.has(name) || HOSTILE.has(name)) return 'hostile';
    if (NEUTRAL.has(name)) return null;
    if (/hostile/i.test(String(e.kind || '')) || e.type === 'hostile') return 'hostile';
    return null;
  }

  // kecepatan jalan mob (blok per tick); dipakai untuk menghitung jalur kabur
  const BASE_SPEED = {
    spider: 0.27, cave_spider: 0.27, skeleton: 0.22, stray: 0.22, bogged: 0.22, wither_skeleton: 0.24,
    creeper: 0.22, slime: 0.2, magma_cube: 0.2, witch: 0.22, pillager: 0.22, vindicator: 0.31, evoker: 0.22,
    ravager: 0.27, vex: 0.45, phantom: 0.45, silverfish: 0.23, endermite: 0.23, blaze: 0.23, hoglin: 0.27,
    zoglin: 0.27, piglin: 0.31, piglin_brute: 0.31, warden: 0.3,
  };
  const speedTrack = new Map();
  function mobSpeed(e, name) {
    const base = BASE_SPEED[name] || 0.21;
    const r = speedTrack.get(e.id);
    if (!r) {
      speedTrack.set(e.id, { x: e.position.x, z: e.position.z, t: tickN, v: 0 });
      return base;
    }
    const dt = tickN - r.t;
    if (dt > 0) {
      const vi = Math.hypot(e.position.x - r.x, e.position.z - r.z) / dt;
      r.v = r.v * 0.7 + Math.min(vi, 1) * 0.3;
      r.x = e.position.x;
      r.z = e.position.z;
      r.t = tickN;
    }
    return Math.max(base, Math.min(r.v, base * 1.6));
  }

  // apakah mob terlihat langsung dari mata bot (false = ada blok di antara, mis. di balik tembok)
  const visCache = new Map();
  function isVisible(m, now) {
    const c = visCache.get(m.e.id);
    if (c && now - c.t < 150) return c.v;
    const v = rayClear(m.e);
    visCache.set(m.e.id, { t: now, v });
    return v;
  }

  function scan(pos) {
    const list = [];
    const entities = bot.entities || {};
    for (const key of Object.keys(entities)) {
      const e = entities[key];
      if (!e || e === bot.entity || !e.position) continue;
      if (e.isValid === false || dead.has(e.id)) continue;
      const t = e.type;
      if (t === 'player' || t === 'object' || t === 'orb' || t === 'global' || t === 'projectile') continue;
      const name = String(e.name || '').toLowerCase();
      if (!name) continue;
      const d = pos.distanceTo(e.position);
      if (d > conf.detectRange) continue;
      const kind = classify(e, name);
      if (kind) list.push({ e, name, d, kind, dEye: Infinity, visible: undefined, speed: mobSpeed(e, name) });
    }
    list.sort((a, b) => a.d - b.d);
    return list;
  }

  const mobReach = (e) => {
    const w = Number(e.width) || 0.6;
    return Math.sqrt(w * 2 * (w * 2) + 0.6);
  };
  const keepOf = (m) => (RANGED.has(m.name) ? 0 : Math.max(conf.keepDistance, mobReach(m.e) + 0.25));
  const avoidDistance = (name) => (name === 'creeper' ? 7 : 16);

  /* ---------------- kontrol gerak ---------------- */

  function setKey(key, value) {
    try {
      if (bot.getControlState(key) !== value) bot.setControlState(key, value);
    } catch {}
  }

  function release() {
    KEYS.forEach((k) => setKey(k, false));
    setKey('jump', false);
  }

  function applyMove(cx, cz, faceYaw, wantSprint, jump) {
    const sin = Math.sin(faceYaw);
    const cos = Math.cos(faceYaw);
    const f = cx * -sin + cz * -cos; // komponen maju
    const r = cx * cos + cz * -sin; // komponen kanan
    const forward = f > 0.35;
    const back = f < -0.35;
    setKey('forward', forward);
    setKey('back', back);
    setKey('right', r > 0.35);
    setKey('left', r < -0.35);
    setKey('sprint', Boolean(wantSprint) && forward && (typeof bot.food !== 'number' || bot.food > 6));
    setKey('jump', Boolean(jump));
  }

  // true kalau perlu putar besar (serangan ditunda 1 tick supaya server sudah menerima rotasi)
  function look(yaw, pitch) {
    const ent = bot.entity;
    const errYaw = Math.abs(normAngle(yaw - ent.yaw));
    const errPitch = Math.abs(pitch - ent.pitch);
    if (errYaw > 0.005 || errPitch > 0.005) {
      try {
        Promise.resolve(bot.look(yaw, pitch, true)).catch(() => {});
      } catch {}
    }
    return errYaw > 0.1 || errPitch > 0.15;
  }

  /* ---------------- senjata & makan ---------------- */

  function weaponRank(name) {
    const m = /^([a-z]+)_(sword|axe)$/.exec(String(name || ''));
    if (!m) return 0;
    const tier = WEAPON_TIER[m[1]] || 0;
    return tier * 10 + (m[2] === 'sword' ? 5 : 0);
  }

  async function equipWeapon(item) {
    equipping = true;
    try {
      await bot.equip(item, 'hand');
      lastAttackAt = Date.now(); // ganti item mereset cooldown serangan
      say(`Senjata dipakai: ${item.name}`);
    } catch (err) {
      say(`Gagal equip ${item.name}: ${err.message}`);
    } finally {
      equipping = false;
    }
  }

  function maintainWeapon(now) {
    if (!conf.autoEquip || eating || equipping || now < weaponCheckAt) return;
    weaponCheckAt = now + 3000;
    let best = null;
    for (const it of bot.inventory.items()) {
      const r = weaponRank(it.name);
      if (r > 0 && (!best || r > best.rank)) best = { item: it, rank: r };
    }
    if (!best) return;
    const held = bot.heldItem;
    if (weaponRank(held && held.name) < best.rank) equipWeapon(best.item);
  }

  function pickFood() {
    let best = null;
    for (const it of bot.inventory.items()) {
      if (BAD_FOOD.has(it.name)) continue;
      const info = bot.registry && bot.registry.foods && bot.registry.foods[it.type];
      const points = info ? Number(info.foodPoints) || 0 : GOOD_FOOD.has(it.name) ? 4 : 0;
      if (points > 0 && (!best || points > best.points)) best = { item: it, points };
    }
    return best && best.item;
  }

  async function doEat(food, id) {
    try {
      await bot.equip(food, 'hand');
      await Promise.race([bot.consume(), sleep(6000)]);
    } catch {
      /* dibatalkan atau gagal */
    } finally {
      if (id === eatId) {
        try {
          bot.deactivateItem();
        } catch {}
        eating = false;
        weaponCheckAt = 0;
        lastAttackAt = Date.now();
      }
    }
  }

  // Batalkan makan karena ada ancaman; senjata dipasang lagi oleh maintainWeapon
  function cancelEating() {
    eatId += 1;
    eating = false;
    weaponCheckAt = 0;
    try {
      bot.deactivateItem();
    } catch {}
  }

  function maybeStartEating(now, hostiles, avoidNear) {
    if (!conf.autoEat.enabled || typeof bot.food !== 'number' || bot.food > num(conf.autoEat.below, 14)) return false;
    if (now < nextFoodCheck || avoidNear.length || hostiles.some((m) => m.d < 12)) return false;
    nextFoodCheck = now + 5000;
    const food = pickFood();
    if (!food) {
      if (now - lastNoFoodLog > 60000) {
        say('Lapar tapi tidak ada makanan yang aman di inventory.');
        lastNoFoodLog = now;
      }
      return false;
    }
    eating = true;
    eatId += 1;
    release();
    say(`Makan ${food.name} (food ${bot.food})`);
    doEat(food, eatId);
    return true;
  }

  /* ---------------- utilitas keputusan ---------------- */

  function setOrigin(reason) {
    const p = bot.entity.position;
    origin = { x: p.x, y: p.y, z: p.z };
    returning = false;
    stuck = 0;
    path = null;
    blocked.clear();
    nav.clearCache();
    say(`Titik asal: ${origin.x.toFixed(1)} ${origin.y.toFixed(1)} ${origin.z.toFixed(1)} (${reason})`);
  }

  const toward = (pos, px, pz) => unit(px - pos.x, pz - pos.z);

  // mob yang terlihat langsung diutamakan; yang di balik tembok dihitung lebih jauh
  const eff = (m) => m.d + (m.visible === false ? 4 : 0);
  function pickTarget(pool) {
    if (pool.length === 0) return null;
    let best = pool[0];
    for (const m of pool) if (eff(m) < eff(best)) best = m;
    if (target) {
      const cur = pool.find((m) => m.e.id === target.e.id);
      if (cur && eff(cur) <= eff(best) + 1.5) return cur;
    }
    return best;
  }

  function ignore(m, ms, why) {
    ignored.set(m.e.id, Date.now() + ms);
    say(`Mob ${m.name} diabaikan ${Math.round(ms / 1000)} detik (${why})`);
  }

  /* ---------------- navigasi (jalur) ---------------- */

  const BOT_SPRINT = 0.28; // kecepatan lari bot (blok per tick)
  const TURN_COS = Math.cos((40 * Math.PI) / 180);

  // tandai titik jalur yang berbelok tajam (perlu didekati lebih presisi supaya tidak menyangkut di pojok)
  function markTurns(pts, from) {
    let px = from.x;
    let pz = from.z;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      const n = pts[i + 1];
      p.turn = false;
      if (n) {
        const ax = p.x - px;
        const az = p.z - pz;
        const bx = n.x - p.x;
        const bz = n.z - p.z;
        const la = Math.hypot(ax, az);
        const lb = Math.hypot(bx, bz);
        if (la > 0 && lb > 0 && (ax * bx + az * bz) / (la * lb) < TURN_COS) p.turn = true;
      }
      px = p.x;
      pz = p.z;
    }
  }

  function remainingLen(p, pos) {
    if (!p || p.i >= p.pts.length) return 0;
    let len = Math.hypot(p.pts[p.i].x - pos.x, p.pts[p.i].z - pos.z);
    for (let k = p.i + 1; k < p.pts.length; k += 1) {
      len += Math.hypot(p.pts[k].x - p.pts[k - 1].x, p.pts[k].z - p.pts[k - 1].z);
    }
    return len;
  }

  const threatList = (list) =>
    list.map((m) => ({
      x: m.e.position.x,
      y: m.e.position.y,
      z: m.e.position.z,
      ratio: clamp(m.speed / BOT_SPRINT, 0.4, 1.4),
    }));

  function originGoal(sig, tol, finalTo) {
    return {
      kind: 'goto',
      sig,
      every: 900,
      goal: (i, N) =>
        Math.hypot(N.bx[i] + 0.5 - origin.x, N.bz[i] + 0.5 - origin.z) <= tol && Math.abs(N.y[i] - origin.y) < 2.5,
      h: (bx, bz) => Math.max(0, Math.hypot(bx + 0.5 - origin.x, bz + 0.5 - origin.z) - tol),
      partial: true,
      maxNodes: 1100,
      finalTo,
      finalTol: 0.35,
    };
  }

  // Tujuan: titik di mana mob bisa dipukul (dalam reach, ada garis pandang, tidak terlalu dekat mob lain)
  function approachGoal(tg, hostiles, R) {
    const tx = tg.e.position.x;
    const tz = tg.e.position.z;
    const others = hostiles.filter((m) => m.e.id !== tg.e.id && m.d < 12);
    const reachOk = R - 0.35;
    const base = (i, N) => {
      const x = N.bx[i] + 0.5;
      const z = N.bz[i] + 0.5;
      const y = N.y[i];
      if (reachFrom(x, y, z, tg.e) > reachOk) return false;
      if (conf.lineOfSight && !rayClearFrom(x, y + EYE, z, tg.e)) return false;
      return true;
    };
    return {
      kind: 'approach',
      sig: `ap:${tg.e.id}`,
      every: 350,
      goal: (i, N) => {
        if (!base(i, N)) return false;
        const x = N.bx[i] + 0.5;
        const z = N.bz[i] + 0.5;
        for (const o of others) {
          if (Math.hypot(x - o.e.position.x, z - o.e.position.z) < keepOf(o) + 0.4) return false;
        }
        return true;
      },
      goal2: base, // cadangan: abaikan mob lain kalau tidak ada titik yang benar-benar aman
      h: (bx, bz) => Math.max(0, Math.hypot(bx + 0.5 - tx, bz + 0.5 - tz) - reachOk),
      maxNodes: 900,
    };
  }

  // g = { kind, sig, every, ... } -> { cx, cz, jump, arrived } atau { failed: true }
  function navigate(g, pos, now) {
    const stale =
      !path || path.kind !== g.kind || path.sig !== g.sig || path.ver !== blockedVer || now - path.planAt >= g.every;
    if (stale) {
      const start = { x: pos.x, y: pos.y, z: pos.z };
      const prev = path && path.kind === g.kind && path.sig === g.sig ? path : null;
      let plan = null;
      if (g.kind === 'escape') {
        const r = nav.escape(start, g.threats, { want: g.want, zone: zoneObj(), blocked, prev: prev && prev.dest });
        plan = { pts: r.pts, complete: true, len: r.len, esc: r, dest: r.dest };
      } else {
        const o = { goal: g.goal, h: g.h, zone: zoneObj(), blocked, maxNodes: g.maxNodes || 900, partial: g.partial };
        let r = nav.findPath(start, o);
        if (!r && g.goal2) r = nav.findPath(start, { ...o, goal: g.goal2 });
        if (r) plan = { pts: r.pts, complete: r.complete, len: r.len, dest: r.pts.length ? r.pts[r.pts.length - 1] : null };
      }
      if (plan) markTurns(plan.pts, pos);
      path = {
        kind: g.kind,
        sig: g.sig,
        ver: blockedVer,
        planAt: now,
        i: 0,
        best: Infinity,
        pts: plan ? plan.pts : [],
        complete: plan ? plan.complete : false,
        len: plan ? plan.len : 0,
        esc: plan ? plan.esc : null,
        dest: plan ? plan.dest : null,
        failed: !plan,
      };
    }
    const p = path;
    if (p.failed) return { failed: true };

    while (p.i < p.pts.length) {
      const w = p.pts[p.i];
      const d = Math.hypot(pos.x - w.x, pos.z - w.z);
      const tol = w.turn ? 0.22 : 0.4;
      const passed = p.best < 0.6 && d > p.best + 0.05; // sudah melewati titik ini
      if ((d < tol && pos.y >= w.y - 1.2) || passed) {
        p.i += 1;
        p.best = Infinity;
        continue;
      }
      p.best = Math.min(p.best, d);
      break;
    }

    const w = p.pts[p.i];
    let tx;
    let tz;
    let jump = false;
    if (w) {
      tx = w.x;
      tz = w.z;
      const d = Math.hypot(tx - pos.x, tz - pos.z);
      jump = (w.jump || w.y - pos.y > 0.6) && d < 1.7;
    } else if (g.finalTo && Math.hypot(g.finalTo.x - pos.x, g.finalTo.z - pos.z) > (g.finalTol || 0.5)) {
      tx = g.finalTo.x;
      tz = g.finalTo.z;
    } else {
      return { arrived: true };
    }
    const dx = tx - pos.x;
    const dz = tz - pos.z;
    const l = Math.hypot(dx, dz) || 1;
    return { cx: dx / l, cz: dz / l, jump, arrived: false };
  }

  const MODE_TEXT = {
    avoid: 'Ada mob berbahaya (creeper/warden), menjauh',
    zone: 'Di luar zona, kembali ke titik asal',
    flee: 'HP rendah, menghindari mob',
    evade: 'Banyak mob mendekat, menjauh supaya kerumunan terpecah',
    cornered: 'Tidak ada jalur kabur yang aman, bertahan dan melawan',
    return: 'Tidak ada mob, kembali ke titik asal',
  };

  const behindLogged = new Set();
  const seenStats = { total: 0, behind: 0 };
  let evading = false;
  let evadeSince = 0;
  let evadeCooldownUntil = 0;
  const EVADE_MAX_MS = 6000;
  const FIGHT_WINDOW_MS = 7000;
  let holdCrowdSince = 0;
  let forceApproachUntil = 0;
  let lastStuckLog = 0;

  /* ---------------- loop utama ---------------- */

  function tick() {
    if (!active || !bot.entity) return;
    tickN += 1;
    const now = Date.now();
    const pos = bot.entity.position;

    if (lastPos && pos.distanceTo(lastPos) > 25) {
      setOrigin('teleport terdeteksi');
      target = null;
    }
    lastPos = pos.clone();

    if (typeof bot.health === 'number' && bot.health <= 0) {
      release();
      return;
    }

    hist.push({ x: pos.x, z: pos.z });
    if (hist.length > 11) hist.shift();

    const hostiles = [];
    const avoidNear = [];
    for (const m of scan(pos)) {
      if (m.kind === 'hostile') {
        m.dEye = m.d < 8 ? reachDist(m.e) : Infinity;
        m.visible = m.d < 14 ? isVisible(m, now) : undefined;
        hostiles.push(m);
      } else if (m.d < avoidDistance(m.name)) {
        avoidNear.push(m);
      }
    }
    const R = currentReach();
    seenStats.total = hostiles.length;
    seenStats.behind = hostiles.filter((m) => m.visible === false).length;

    if (typeof bot.health === 'number') {
      if (!fleeing && bot.health <= num(conf.lowHealth.flee, 8)) {
        fleeing = true;
        say(`HP rendah (${bot.health}), mode menghindar`);
      } else if (fleeing && bot.health >= num(conf.lowHealth.resume, 14)) {
        fleeing = false;
        say(`HP pulih (${bot.health}), kembali bertarung`);
      }
    }

    if (eating) {
      if (avoidNear.length || hostiles.some((m) => m.d < 6)) cancelEating();
      else return;
    }
    if (!eating && maybeStartEating(now, hostiles, avoidNear)) return;
    maintainWeapon(now);

    const originD = distOrigin(pos);
    const chaseRadius = hardRadius + R - 0.4;
    const pool = hostiles.filter((m) => {
      const until = ignored.get(m.e.id);
      if (until && until > now) return false;
      return Math.hypot(m.e.position.x - origin.x, m.e.position.y - origin.y, m.e.position.z - origin.z) <= chaseRadius;
    });
    const prevTarget = target;
    target = pickTarget(pool);
    if (target && (!prevTarget || prevTarget.e.id !== target.e.id) && now - lastTargetLog > 1500) {
      say(`Target: ${target.name} (jarak ${target.d.toFixed(1)}${target.visible === false ? ', di balik tembok' : ''})`);
      lastTargetLog = now;
    }
    for (const m of hostiles) {
      if (m.visible === false && m.d < 12 && !behindLogged.has(m.e.id)) {
        behindLogged.add(m.e.id);
        if (behindLogged.size > 300) behindLogged.clear();
        say(`Mob terdeteksi di balik tembok: ${m.name} (jarak ${m.d.toFixed(1)})`);
      }
    }

    // ---- tentukan mode & tujuan ----
    let goal = null;
    let wantSprint = false;
    let faceTarget = false;
    mode = 'idle';

    const near = hostiles.filter((m) => m.d < keepOf(m) + (retreating ? 0.5 : 0) && (m.visible !== false || m.d < 1.3));
    const crowd = hostiles.filter((m) => m.d < 7 && !RANGED.has(m.name) && (m.visible !== false || m.d < 2));
    // kerumunan: 3+ mob jarak dekat sekaligus -> jangan ditunggu di tempat, cari celah dan menjauh
    const pack = hostiles.filter((m) => m.d < 9 && !RANGED.has(m.name) && (m.visible !== false || m.d < 3));
    let evadeNow = false;
    if (now >= evadeCooldownUntil && (pack.length >= 3 || (evading && pack.length >= 2))) {
      if (!evading) {
        evading = true;
        evadeSince = now;
      }
      if (now - evadeSince > EVADE_MAX_MS && (typeof bot.health !== 'number' || bot.health >= num(conf.lowHealth.flee, 8) + 4)) {
        // sudah lama menghindar dan HP masih sehat: saatnya melawan yang terdekat sebentar
        evading = false;
        evadeCooldownUntil = now + FIGHT_WINDOW_MS;
        say('Selesai menghindar, melawan mob terdekat');
      } else {
        evadeNow = true;
      }
    } else {
      evading = false;
    }

    if (avoidNear.length) {
      mode = 'avoid';
      const want = Math.min(10, Math.max(...avoidNear.map((m) => avoidDistance(m.name))) + 1);
      goal = {
        kind: 'escape',
        sig: 'esc',
        every: 150,
        threats: threatList(avoidNear.concat(hostiles.filter((m) => m.d < 9))),
        want,
      };
      wantSprint = true;
    } else if (originD > conf.maxDistance) {
      mode = 'zone';
      goal = originGoal('zone', Math.max(hardRadius - 3, 1), null);
      wantSprint = true;
    } else if (fleeing && hostiles.some((m) => m.d < 10)) {
      mode = 'flee';
      goal = {
        kind: 'escape',
        sig: 'esc',
        every: 150,
        threats: threatList(hostiles.filter((m) => m.d < 14)),
        want: 7,
      };
      wantSprint = true;
    } else if (evadeNow) {
      retreating = true;
      approaching = false;
      mode = 'evade';
      goal = {
        kind: 'escape',
        sig: 'esc',
        every: 150,
        threats: threatList(hostiles.filter((m) => m.d < 12 && (m.visible !== false || m.d < 4))),
        want: 6,
      };
      wantSprint = true;
    } else if (near.length) {
      retreating = true;
      approaching = false;
      mode = 'retreat';
      goal = {
        kind: 'escape',
        sig: 'esc',
        every: 150,
        threats: threatList(hostiles.filter((m) => m.d < 9 && (m.visible !== false || m.d < 4))),
        want: Math.max(...near.map(keepOf)) + 1.5,
      };
      wantSprint = true;
    } else if (target) {
      retreating = false;
      const inReach = target.dEye <= R - (approaching ? 0.25 : 0);
      const canHit = inReach && (!conf.lineOfSight || target.visible !== false);
      if (canHit) {
        approaching = false;
        mode = 'hold';
        holdCrowdSince = 0;
        faceTarget = true;
      } else if (crowd.length >= 2 && now >= forceApproachUntil) {
        // banyak mob sekaligus: jangan menyerbu, tunggu mereka datang ke jangkauan pukul
        approaching = false;
        mode = 'hold';
        faceTarget = true;
        if (!holdCrowdSince) holdCrowdSince = now;
        else if (now - holdCrowdSince > 5000) {
          forceApproachUntil = now + 4000;
          holdCrowdSince = 0;
        }
      } else {
        holdCrowdSince = 0;
        approaching = true;
        mode = 'approach';
        goal = approachGoal(target, hostiles, R);
        wantSprint = target.d > 5;
        faceTarget = target.visible !== false;
      }
    } else {
      retreating = false;
      approaching = false;
      if (originD > conf.returnRadius) returning = true;
      if (returning && originD <= 0.7) returning = false;
      if (returning) {
        mode = 'return';
        goal = originGoal('return', 1.0, { x: origin.x, z: origin.z });
        wantSprint = originD > 5;
      }
    }

    // ---- jalur & gerak ----
    let move = null;
    if (goal) {
      const r = navigate(goal, pos, now);
      if (r.failed) {
        if (mode === 'approach' && target) {
          ignore(target, 8000, 'tidak ada jalur ke mob (terhalang tembok/pagar/jurang)');
          target = null;
          approaching = false;
          mode = 'idle';
          path = null;
        } else if (mode === 'return' || mode === 'zone') {
          const dir = toward(pos, origin.x, origin.z);
          if (dir) move = { cx: dir.x, cz: dir.z, jump: false };
        }
      } else if (goal.kind === 'escape') {
        const esc = path.esc;
        if (!path.pts.length || (esc && esc.m < 0.6 && mode !== 'avoid')) {
          mode = 'cornered';
          faceTarget = true;
        } else if (!r.arrived) {
          move = r;
        }
      } else if (!r.arrived) {
        move = r;
      }
    }

    // ---- deteksi macet: loncat sesekali, lalu tandai sel yang tidak bisa dilewati ----
    if (move) {
      const moved = hist.length >= 11 ? Math.hypot(pos.x - hist[0].x, pos.z - hist[0].z) : 1;
      stuck = moved < 0.12 ? stuck + 1 : 0;
    } else {
      stuck = 0;
    }
    if (stuck >= 6 && stuck % 8 === 6) forceJump = 4;
    if (stuck >= 12 && stuck % 12 === 0 && path && path.pts[path.i]) {
      const w = path.pts[path.i];
      blockCell(w.x, w.z, 8000);
      path = null;
      if (now - lastStuckLog > 3000) {
        say(`Tersangkut dekat ${w.x.toFixed(0)}, ${w.z.toFixed(0)}, mencari jalur lain`);
        lastStuckLog = now;
      }
    }
    if (move && forceJump > 0) {
      move.jump = true;
      forceJump -= 1;
    }
    if (stuck >= 60 && mode === 'approach' && target) {
      ignore(target, 6000, 'tidak bisa dijangkau');
      stuck = 0;
    }
    if (stuck >= 200 && (mode === 'return' || mode === 'zone')) {
      setOrigin('tidak bisa kembali ke titik lama');
      stuck = 0;
    }
    if (mode === 'approach' && target && path && path.kind === 'approach' && !path.failed) {
      const rem = remainingLen(path, pos);
      if (!approachTrack || approachTrack.id !== target.e.id) {
        approachTrack = { id: target.e.id, best: rem, at: now };
      } else if (rem < approachTrack.best - 0.3 || (hitMap.get(target.e.id) || 0) > approachTrack.at) {
        approachTrack.best = Math.min(rem, approachTrack.best);
        approachTrack.at = now; // maju mendekat atau berhasil memukul = ada kemajuan
      } else if (now - approachTrack.at > 5000) {
        ignore(target, 8000, 'tidak makin dekat');
        approachTrack = null;
      }
    } else {
      approachTrack = null;
    }

    if (MODE_TEXT[mode] && mode !== 'idle') {
      if (mode !== lastModeName && now - lastModeLog > 1500) {
        say(MODE_TEXT[mode]);
        lastModeLog = now;
      }
    }
    lastModeName = mode;

    // ---- pilih mob yang dipukul ----
    let atk = null;
    if (mode !== 'avoid' && mode !== 'flee' && mode !== 'evade' && !equipping) {
      if (now - lastAttackAt >= attackDelay()) {
        const cands = hostiles
          .filter((m) => m.dEye <= R)
          .sort((a, b) => (b.e === (target && target.e)) - (a.e === (target && target.e)) || a.dEye - b.dEye);
        for (const m of cands.slice(0, 2)) {
          if (hasLineOfSight(m.e)) {
            atk = m;
            break;
          }
        }
      }
    }

    // ---- arah pandang ----
    let faceYaw = null;
    let facePitch = 0;
    if (atk) {
      ({ yaw: faceYaw, pitch: facePitch } = aimAt(atk.e));
    } else if (faceTarget && (target || hostiles[0])) {
      ({ yaw: faceYaw, pitch: facePitch } = aimAt((target || hostiles[0]).e));
    } else if (move) {
      faceYaw = Math.atan2(-move.cx, -move.cz);
      facePitch = 0;
    }
    let needTurn = false;
    if (faceYaw !== null) needTurn = look(faceYaw, facePitch);
    const yawNow = faceYaw !== null ? faceYaw : bot.entity.yaw;

    // ---- gerak ----
    const inWater = Boolean(bot.entity.isInWater);
    if (move) applyMove(move.cx, move.cz, yawNow, wantSprint, move.jump || inWater);
    else {
      release();
      if (inWater) setKey('jump', true);
    }

    // ---- serang (1 tick setelah rotasi supaya server sudah sinkron) ----
    if (atk && !needTurn) {
      try {
        bot.attack(atk.e);
        lastAttackAt = now;
        hits += 1;
        hitMap.set(atk.e.id, now);
      } catch (err) {
        say(`Gagal menyerang: ${err.message}`);
      }
    }
  }

  function onTick() {
    try {
      tick();
    } catch (err) {
      errCount += 1;
      if (errCount <= 3) say(`Error combat: ${err.stack || err.message}`);
      if (errCount > 20) {
        say('Terlalu banyak error, combat dimatikan.');
        stop();
      }
    }
  }

  function onDeath() {
    release();
    target = null;
    reanchor = true;
  }
  function onSpawn() {
    if (!active || !bot.entity) return;
    setOrigin(reanchor ? 'respawn' : 'spawn ulang/pindah dunia');
    reanchor = false;
    weaponCheckAt = 0;
    lastPos = null;
  }
  function onEntityDead(e) {
    if (!e) return;
    dead.set(e.id, Date.now());
    const t = hitMap.get(e.id);
    if (t && Date.now() - t < 6000) {
      kills += 1;
      say(`Mob mati: ${e.name || 'mob'} (total ${kills})`);
    }
  }
  function onEntityGone(e) {
    if (!e) return;
    dead.delete(e.id);
    ignored.delete(e.id);
    hitMap.delete(e.id);
    speedTrack.delete(e.id);
    visCache.delete(e.id);
  }

  /* ---------------- API ---------------- */

  function start() {
    if (active) return;
    active = true;
    setOrigin('combat aktif');
    bot.on('physicsTick', onTick);
    bot.on('death', onDeath);
    bot.on('spawn', onSpawn);
    bot.on('entityDead', onEntityDead);
    bot.on('entityGone', onEntityGone);
    say(
      `Combat aktif: deteksi ${conf.detectRange} blok, zona ${conf.maxDistance} blok, jarak aman ${conf.keepDistance} blok, delay ${conf.delay.mode}`
    );
  }

  function stop() {
    if (!active) return;
    active = false;
    bot.removeListener('physicsTick', onTick);
    bot.removeListener('death', onDeath);
    bot.removeListener('spawn', onSpawn);
    bot.removeListener('entityDead', onEntityDead);
    bot.removeListener('entityGone', onEntityGone);
    path = null;
    try {
      release();
    } catch {}
  }

  function status() {
    const lines = [];
    const pos = bot.entity && bot.entity.position;
    lines.push(`aktif=${active} mode=${mode}${fleeing ? ' (HP rendah)' : ''} hit=${hits} kill=${kills}`);
    if (origin && pos) {
      lines.push(
        `titik asal=${origin.x.toFixed(1)} ${origin.y.toFixed(1)} ${origin.z.toFixed(1)}, jarak=${distOrigin(pos).toFixed(1)}/${conf.maxDistance}`
      );
    }
    lines.push(
      `target=${target ? `${target.name} (${target.d.toFixed(1)} blok${target.visible === false ? ', di balik tembok' : ''})` : '-'} HP=${bot.health} food=${bot.food}`
    );
    lines.push(
      `mob hostile terdeteksi (radius ${conf.detectRange}): ${seenStats.total}, di balik tembok/penghalang: ${seenStats.behind}`
    );
    if (path) {
      lines.push(
        `jalur: ${path.kind}${path.failed ? ' (tidak ada jalur)' : ` ${path.pts.length} titik, sisa ${path.i}/${path.pts.length}`}, sel diblok sementara: ${blocked.size}`
      );
    }
    const d = computeDelay();
    lines.push(`delay=${Math.round(d.ms)} ms [${d.source}], reach=${currentReach().toFixed(2)}`);
    const attrs = (bot.entity && bot.entity.attributes) || {};
    const keys = Object.keys(attrs).filter((k) => /attack|interaction/i.test(k));
    lines.push(`attribute terdeteksi: ${keys.length ? keys.join(', ') : 'tidak ada'}`);
    return lines.join('\n');
  }

  return {
    start,
    stop,
    status,
    setOrigin: (reason) => setOrigin(reason || 'manual'),
    get active() {
      return active;
    },
    get busy() {
      return active && mode !== 'idle';
    },
    get mode() {
      return mode;
    },
  };
}

module.exports = { attachCombat, mergeCombatConfig, COMBAT_DEFAULTS };
