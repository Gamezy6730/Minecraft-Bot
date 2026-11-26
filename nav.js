'use strict';

/**
 * Navigasi lokal untuk combat.js
 *  - Membaca bentuk collision blok (block.shapes): tangga, slab, pagar, tembok, pintu, dll
 *  - Tinggi permukaan yang bisa diinjak dihitung dari bentuk asli blok:
 *      selisih <= 0.55 blok  -> jalan biasa (slab, tangga setengah blok)
 *      selisih <= 1.1 blok   -> perlu lompat (blok penuh)
 *      lebih tinggi          -> penghalang (pagar 1.5, tembok, blok 2 tinggi)
 *  - A* di grid 8 arah (dengan pengecekan sudut supaya tidak menyangkut di pojok)
 *  - Dijkstra untuk jalur kabur yang menghitung SEMUA mob sekaligus
 */

const BODY_H = 1.8; // tinggi badan pemain
const FOOT_LO = 0.2; // telapak kaki 0.6 blok di tengah sel
const FOOT_HI = 0.8;
const NO_JUMP = 0.55; // naik sampai ini tanpa lompat (step height vanilla 0.6)
const MAX_UP = 1.1; // naik sampai ini dengan lompat (lompat vanilla 1.25)
const NO_STAND = /fence|_wall$|iron_bars|_pane$|chain$|_gate$/; // boleh jadi penghalang, bukan pijakan
const DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

class Heap {
  constructor() {
    this.a = [];
  }
  get size() {
    return this.a.length;
  }
  push(f, v) {
    const a = this.a;
    a.push([f, v]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

function createNav(bot, cfg) {
  const Vec3 = cfg.Vec3;
  const danger = cfg.danger || new Set();
  const maxDrop = Number.isFinite(cfg.maxSafeDrop) ? cfg.maxSafeDrop : 2;
  const TTL = cfg.ttl || 2500;
  const cache = new Map();
  const stats = { columns: 0, searches: 0, lastMs: 0, lastNodes: 0 };

  /* ---------------- kolom dunia ---------------- */

  function closedDoor(b) {
    if (!/_door$/.test(b.name)) return false;
    try {
      const p = typeof b.getProperties === 'function' ? b.getProperties() : null;
      return Boolean(p) && p.open === false;
    } catch {
      return false;
    }
  }

  function merge(list) {
    if (list.length < 2) return list;
    list.sort((p, q) => p[0] - q[0]);
    const out = [list[0].slice()];
    for (let i = 1; i < list.length; i += 1) {
      const last = out[out.length - 1];
      if (list[i][0] <= last[1] + 0.011) last[1] = Math.max(last[1], list[i][1]);
      else out.push(list[i].slice());
    }
    return out;
  }

  function buildColumn(bx, bz, yRef) {
    const base = Math.floor(yRef);
    const winLo = base - 6;
    const winHi = base + 7;
    const col = { t: Date.now(), winLo, winHi, unloaded: false, iv: [], stand: [], hz: [], wet: [] };
    const all = [];
    const st = [];
    for (let by = winLo; by <= winHi; by += 1) {
      let b = null;
      try {
        b = bot.blockAt(new Vec3(bx, by, bz));
      } catch {
        b = null;
      }
      if (!b) {
        if (by >= base - 3 && by <= base + 3) {
          col.unloaded = true;
          break;
        }
        continue;
      }
      const name = b.name || '';
      if (danger.has(name)) col.hz.push([by, by + 1]);
      if (name === 'water' || name === 'bubble_column') col.wet.push([by, by + 1]);
      let shapes = null;
      if (closedDoor(b)) shapes = [[0, 0, 0, 1, 1, 1]];
      else if (b.boundingBox === 'block') shapes = Array.isArray(b.shapes) ? b.shapes : [[0, 0, 0, 1, 1, 1]];
      if (!shapes) continue;
      const nostand = NO_STAND.test(name);
      for (const s of shapes) {
        if (s[0] < FOOT_HI && s[3] > FOOT_LO && s[2] < FOOT_HI && s[5] > FOOT_LO) {
          const seg = [by + s[1], by + s[4]];
          all.push(seg);
          if (!nostand) st.push(seg);
        }
      }
    }
    col.iv = merge(all);
    col.stand = merge(st);
    stats.columns += 1;
    return col;
  }

  function column(bx, bz, yRef) {
    const k = `${bx},${bz}`;
    const now = Date.now();
    let col = cache.get(k);
    if (!col || now - col.t > TTL || yRef - maxDrop - 2 < col.winLo || yRef + 4.5 > col.winHi) {
      col = buildColumn(bx, bz, yRef);
      cache.set(k, col);
      if (cache.size > 6000) {
        for (const [key, v] of cache) if (now - v.t > TTL) cache.delete(key);
        if (cache.size > 6000) cache.clear();
      }
    }
    return col;
  }

  function clearCache() {
    cache.clear();
  }

  /* ---------------- permukaan yang bisa diinjak ---------------- */

  // Permukaan tertinggi di kolom yang bisa dicapai dari tinggi y0 (naik <= 1.1, turun <= maxDrop)
  function surfaceAt(col, y0) {
    if (col.unloaded) return null;
    const maxUp = y0 + MAX_UP + 1e-6;
    const st = col.stand;
    for (let i = st.length - 1; i >= 0; i -= 1) {
      const t = st[i][1];
      if (t > maxUp) continue;
      if (t < y0 - maxDrop - 1e-6) return null; // jurang
      const need = Math.max(t, y0) + BODY_H;
      for (const iv of col.iv) {
        if (iv[0] < need - 1e-3 && iv[1] > t + 1e-3) return null; // kepala/badan terbentur (dinding, pagar, atap)
      }
      for (const hz of col.hz) {
        if (hz[1] > t - 0.01 && hz[0] < need) return null; // lava, api, kaktus, dll
      }
      let wet = false;
      for (const w of col.wet) {
        if (w[1] > t + 0.05 && w[0] < t + 1) {
          wet = true;
          break;
        }
      }
      return { y: t, wet };
    }
    return null;
  }

  // Info langkah dari kolom col0 (tinggi y0) ke kolom col1
  function stepInfo(col0, y0, col1, diag) {
    const s = surfaceAt(col1, y0);
    if (!s) return null;
    const jump = s.y - y0 > NO_JUMP;
    if (jump) {
      if (diag) return null; // lompat hanya lurus
      const topNew = s.y + BODY_H;
      for (const iv of col0.iv) {
        if (iv[0] < topNew - 1e-3 && iv[1] > y0 + BODY_H + 1e-3) return null; // atap rendah di titik lompat
      }
    }
    return { y: s.y, jump, wet: s.wet };
  }

  // Apakah titik (x,z) pada ketinggian y dekat berdiri aman? (dipakai untuk status/debug)
  function standable(x, z, y) {
    const bx = Math.floor(x);
    const bz = Math.floor(z);
    return surfaceAt(column(bx, bz, y), y);
  }

  /* ---------------- pencarian ---------------- */

  /**
   * explore(start, o)
   *  o.goal(idx,N)   -> true kalau node tujuan (A*), opsional
   *  o.h(bx,bz,y)    -> heuristik, default 0
   *  o.node(bx,bz,y,len,par,N) -> null = dilarang, atau { pen, data }
   *  o.zone {x,y,z,hard}, o.blocked Map("bx,bz"->expiry), o.maxNodes, o.maxLen
   */
  function explore(start, o) {
    const t0 = Date.now();
    stats.searches += 1;
    const sx = Math.floor(start.x);
    const sz = Math.floor(start.z);
    const maxNodes = o.maxNodes || 900;
    const maxLen = o.maxLen || 60;
    const zone = o.zone || null;
    const blocked = o.blocked || null;
    const h = o.h || (() => 0);
    const N = { bx: [sx], bz: [sz], y: [start.y], g: [0], len: [0], par: [-1], jmp: [false], zd: [0], data: [null] };
    if (zone) N.zd[0] = Math.hypot(start.x - zone.x, start.y - zone.y, start.z - zone.z);
    const nodeKey = (bx, bz, y) => ((bx - sx + 80) * 160 + (bz - sz + 80)) * 4096 + Math.round(y * 4) + 512;
    const best = new Map();
    best.set(nodeKey(sx, sz, start.y), 0);
    const heap = new Heap();
    heap.push(h(sx, sz, start.y), 0);
    const closed = new Set();
    let goalIdx = -1;
    let bestH = Infinity;
    let bestHIdx = 0;
    let expanded = 0;
    const now = Date.now();
    if (o.node) {
      const r0 = o.node(sx, sz, start.y, 0, -1, N, true);
      N.data[0] = r0 ? r0.data : null;
    }

    while (heap.size && expanded < maxNodes) {
      const [, idx] = heap.pop();
      if (closed.has(idx)) continue;
      closed.add(idx);
      expanded += 1;
      const bx = N.bx[idx];
      const bz = N.bz[idx];
      const y = N.y[idx];
      if (o.goal && o.goal(idx, N)) {
        goalIdx = idx;
        break;
      }
      const hv = h(bx, bz, y);
      if (hv < bestH) {
        bestH = hv;
        bestHIdx = idx;
      }
      const col0 = column(bx, bz, y);
      for (let di = 0; di < 8; di += 1) {
        const dx = DIRS[di][0];
        const dz = DIRS[di][1];
        const nx = bx + dx;
        const nz = bz + dz;
        if (Math.abs(nx - sx) > 70 || Math.abs(nz - sz) > 70) continue;
        if (blocked) {
          const until = blocked.get(`${nx},${nz}`);
          if (until && until > now) continue;
        }
        const diag = dx !== 0 && dz !== 0;
        const col1 = column(nx, nz, y);
        const info = stepInfo(col0, y, col1, diag);
        if (!info) continue;
        if (diag) {
          const sA = surfaceAt(column(bx + dx, bz, y), y);
          const sB = surfaceAt(column(bx, bz + dz, y), y);
          const lim = Math.max(y, info.y) + NO_JUMP;
          if (!sA || !sB || sA.y > lim || sB.y > lim) continue;
        }
        let zd = 0;
        if (zone) {
          zd = Math.hypot(nx + 0.5 - zone.x, info.y - zone.y, nz + 0.5 - zone.z);
          if (!(zd <= zone.hard || zd < N.zd[idx] - 0.02)) continue;
        }
        const step = diag ? 1.4142 : 1;
        const len = N.len[idx] + step;
        if (len > maxLen) continue;
        let pen = 0;
        let data = null;
        if (o.node) {
          const r = o.node(nx, nz, info.y, len, idx, N, false);
          if (!r) continue;
          pen = r.pen || 0;
          data = r.data;
        }
        const g = N.g[idx] + step + (info.jump ? 0.7 : 0) + (info.wet ? 1.2 : 0) + pen;
        const k = nodeKey(nx, nz, info.y);
        const prev = best.get(k);
        if (prev !== undefined && prev <= g + 1e-9) continue;
        best.set(k, g);
        const ni = N.bx.length;
        N.bx.push(nx);
        N.bz.push(nz);
        N.y.push(info.y);
        N.g.push(g);
        N.len.push(len);
        N.par.push(idx);
        N.jmp.push(info.jump);
        N.zd.push(zd);
        N.data.push(data);
        heap.push(g + h(nx, nz, info.y), ni);
      }
    }
    stats.lastMs = Date.now() - t0;
    stats.lastNodes = expanded;
    return { N, goalIdx, bestHIdx, expanded, closed };
  }

  function pathOf(N, idx) {
    const pts = [];
    for (let i = idx; i > 0; i = N.par[i]) {
      pts.push({ x: N.bx[i] + 0.5, z: N.bz[i] + 0.5, y: N.y[i], jump: N.jmp[i] });
    }
    return pts.reverse();
  }

  /**
   * Cari jalur ke tujuan.
   *  o.goal / o.h seperti explore; o.partial = true -> kalau tidak ketemu, kembalikan jalur ke titik terdekat
   * Hasil: { pts, complete, len } atau null
   */
  function findPath(start, o) {
    const r = explore(start, o);
    if (r.goalIdx >= 0) return { pts: pathOf(r.N, r.goalIdx), complete: true, len: r.N.len[r.goalIdx], expanded: r.expanded };
    if (o.partial && r.bestHIdx > 0) {
      return { pts: pathOf(r.N, r.bestHIdx), complete: false, len: r.N.len[r.bestHIdx], expanded: r.expanded };
    }
    return null;
  }

  /**
   * Jalur kabur dari beberapa mob sekaligus.
   *  threats: [{x,y,z,ratio}]  ratio = kecepatan mob / kecepatan bot
   *  o.want: jarak aman yang diinginkan (blok), o.zone, o.blocked, o.prev {x,z} tujuan sebelumnya, o.maxLen
   * Titik tujuan dinilai dari jarak aman TERKECIL terhadap semua mob setelah bot tiba
   * (jarak mob ke titik - ratio * panjang jalur), jadi celah di antara 2 mob atau lebih ikut dihitung.
   */
  function escape(start, threats, o) {
    const want = o.want || 5;
    const cap = want + 2;
    const horizon = o.horizon || 5; // diam di tempat dianggap mob sempat mendekat sejauh ini
    const margin = (x, y, z, len) => {
      let m = Infinity;
      for (const t of threats) {
        const d = Math.hypot(x - t.x, (y - t.y) * 0.8, z - t.z) - t.ratio * len;
        if (d < m) m = d;
      }
      return m;
    };
    const m0 = margin(start.x, start.y, start.z, 0);
    if (!threats.length) return { pts: [], m0, m: m0, pm: Infinity, len: 0, dest: { x: start.x, z: start.z }, nodes: 0 };
    const r = explore(start, {
      zone: o.zone,
      blocked: o.blocked,
      maxNodes: o.maxNodes || 1000,
      maxLen: o.maxLen || 16,
      node(bx, bz, y, len, par, N, isStart) {
        const m = margin(bx + 0.5, y, bz + 0.5, len);
        const mh = margin(bx + 0.5, y, bz + 0.5, Math.max(len, horizon));
        if (isStart) return { pen: 0, data: { m: m0, mh, pm: Infinity } };
        if (m < 0.35) return null; // mob sampai duluan
        const parent = N.data[par];
        const pm = Math.min(parent ? parent.pm : Infinity, m);
        return { pen: Math.max(0, want - m) * 0.45, data: { m, mh, pm } };
      },
    });
    const { N } = r;
    const cand = [];
    for (let idx = 0; idx < N.bx.length; idx += 1) {
      const d = N.data[idx];
      if (!d) continue;
      const len = N.len[idx];
      let dOrig = 0;
      if (o.zone) dOrig = Math.hypot(N.bx[idx] + 0.5 - o.zone.x, N.y[idx] - o.zone.y, N.bz[idx] + 0.5 - o.zone.z);
      let s = 2 * Math.min(d.mh, cap) + Math.min(Number.isFinite(d.pm) ? d.pm : d.mh, 2.5) - 0.05 * len;
      s -= 0.12 * Math.max(0, dOrig - 5);
      if (o.prev && Math.hypot(N.bx[idx] + 0.5 - o.prev.x, N.bz[idx] + 0.5 - o.prev.z) < 1.6) s += 0.8;
      cand.push({ idx, s, m: d.mh, pm: d.pm });
    }
    cand.sort((a, b) => b.s - a.s);
    // ruang gerak di titik tujuan: hindari lorong buntu
    let top = null;
    for (const c of cand.slice(0, 10)) {
      let open = 0;
      const y = N.y[c.idx];
      const col0 = column(N.bx[c.idx], N.bz[c.idx], y);
      for (let di = 0; di < 4; di += 1) {
        const col1 = column(N.bx[c.idx] + DIRS[di][0], N.bz[c.idx] + DIRS[di][1], y);
        if (stepInfo(col0, y, col1, false)) open += 1;
      }
      c.s += 0.35 * open - (open <= 1 && c.idx !== 0 ? 1 : 0);
      c.open = open;
      if (!top || c.s > top.s) top = c;
    }
    if (!top) top = { idx: 0, s: 0, m: m0, pm: Infinity, open: 0 };
    return {
      pts: pathOf(N, top.idx),
      m0,
      m: top.m,
      pm: top.pm,
      len: N.len[top.idx],
      dest: { x: N.bx[top.idx] + 0.5, z: N.bz[top.idx] + 0.5 },
      nodes: r.expanded,
    };
  }

  return { findPath, explore, escape, pathOf, column, surfaceAt, stepInfo, standable, clearCache, stats };
}

module.exports = { createNav, NO_JUMP, MAX_UP, BODY_H };
