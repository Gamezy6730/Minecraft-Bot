'use strict';

/**
 * Bot AFK Minecraft multi akun (Node.js + mineflayer)
 *
 * Fitur:
 *  - Banyak akun (slot) sekaligus, tiap slot punya join command & delay sendiri, bisa di-disable
 *  - Auto reconnect (default 7 detik) saat koneksi putus / di-kick / error
 *  - Join commands: kirim pesan atau command (banyak sekaligus) setelah join
 *  - Bicara ke server lewat console hosting dengan awalan !say
 *  - Semua pesan dari server dicatat ke console + file logs/TANGGAL.log
 *  - Auto attack (combat.js): serang mob sekitar, kiting, hindari jurang, smart delay
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const mineflayer = require('mineflayer');
const { attachCombat, mergeCombatConfig } = require('./combat');

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const DEFAULTS = {
  host: 'localhost',
  port: 25565,
  version: false, // false = deteksi otomatis, atau isi misal "1.21.4"
  auth: 'offline', // 'offline' = server cracked/offline-mode, 'microsoft' = akun premium
  reconnectDelay: 7000,
  connectGap: 5000, // jeda minimum antar percobaan koneksi (anti "Connection throttled")
  joinDelay: 2000,
  commandDelay: 1500,
  dedupeChat: true, // pesan server yang sama dari beberapa akun dicatat sekali saja
  timezone: 'Asia/Jakarta',
  logToFile: true,
  logActionBar: false,
  antiAfk: { enabled: false, interval: 30000 },
  combat: {}, // lihat bagian "combat" di config.json (default ada di combat.js)
  accounts: [],
};

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

function loadConfig() {
  const file = path.join(__dirname, 'config.json');
  let user;
  try {
    user = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`[ERROR] Gagal membaca config.json: ${err.message}`);
    process.exit(1);
  }
  return {
    ...DEFAULTS,
    ...user,
    antiAfk: { ...DEFAULTS.antiAfk, ...(user.antiAfk || {}) },
    combat: user.combat && typeof user.combat === 'object' ? user.combat : {},
  };
}

const cfg = loadConfig();

/* ------------------------------------------------------------------ */
/* Logger (console + file harian)                                      */
/* ------------------------------------------------------------------ */

const LOG_DIR = path.join(__dirname, 'logs');
if (cfg.logToFile) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch {
    cfg.logToFile = false;
  }
}

function stamp() {
  try {
    return new Date().toLocaleString('sv-SE', { timeZone: cfg.timezone });
  } catch {
    return new Date().toLocaleString('sv-SE'); // timezone tidak valid -> pakai zona server
  }
}

function log(tag, text, acc) {
  const [date, time] = stamp().split(/\s/);
  const who = acc ? `[#${acc.slot} ${acc.name}] ` : '';
  const line = `[${time}] ${who}[${tag}] ${text}`;
  console.log(line);
  if (cfg.logToFile) {
    fs.appendFile(path.join(LOG_DIR, `${date}.log`), line + '\n', () => {});
  }
}

/* ------------------------------------------------------------------ */
/* Helper                                                              */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => Math.round(ms / 100) / 10;

// Ambil teks polos dari objek chat Minecraft (JSON biasa maupun format NBT versi baru)
function plainText(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(plainText).join('');
  if (typeof x === 'object') {
    if ('type' in x && 'value' in x) return plainText(x.value);
    let out = '';
    if (x.text !== undefined) out += plainText(x.text);
    else if (x.translate !== undefined) out += plainText(x.translate);
    if (x.extra !== undefined) out += plainText(x.extra);
    return out;
  }
  return String(x);
}

function kickReason(reason) {
  try {
    const data = typeof reason === 'string' ? JSON.parse(reason) : reason;
    return plainText(data).trim() || JSON.stringify(data);
  } catch {
    return typeof reason === 'string' ? reason : JSON.stringify(reason);
  }
}

// Sembunyikan password di log untuk /login dan /register
function maskSecret(text) {
  return text.replace(/^(\/(?:login|l|log|register|reg)\s+).*$/i, '$1********');
}

/* ------------------------------------------------------------------ */
/* Antrean koneksi: jaga jeda antar akun supaya tidak kena throttle    */
/* ------------------------------------------------------------------ */

let shuttingDown = false;
let nextConnectAt = 0;

// Kembalikan delay (ms) sebelum boleh konek; akun pertama tetap tepat waktu,
// akun berikutnya digeser minimal `connectGap` dari percobaan sebelumnya.
function reserveConnectSlot(wantedDelay) {
  const now = Date.now();
  const at = Math.max(now + wantedDelay, nextConnectAt);
  nextConnectAt = at + num(cfg.connectGap, 5000);
  return at - now;
}

/* ------------------------------------------------------------------ */
/* Dedupe log: pesan global yang sama diterima semua akun              */
/* ------------------------------------------------------------------ */

const DEDUPE_MS = 2000;
const recentMessages = new Map();

function isDuplicateMessage(text, slot) {
  const now = Date.now();
  if (recentMessages.size > 200) {
    for (const [key, v] of recentMessages) if (now - v.t > DEDUPE_MS) recentMessages.delete(key);
  }
  const prev = recentMessages.get(text);
  if (prev && prev.slot !== slot && now - prev.t < DEDUPE_MS) return true;
  recentMessages.set(text, { t: now, slot });
  return false;
}

/* ------------------------------------------------------------------ */
/* Akun / slot                                                         */
/* ------------------------------------------------------------------ */

class Account {
  constructor(slot, conf) {
    this.slot = slot;
    this.conf = conf;
    this.name = conf.username || `slot${slot}`;
    this.enabled = true;
    this.bot = null;
    this.timer = null;
    this.attempt = 0;
    this.combat = null; // modul auto attack untuk bot yang sedang aktif
    this.combatOverride = null; // null = ikut config, true/false = diatur lewat !combat on/off
  }

  get online() {
    return Boolean(this.bot && !this.bot.__ended);
  }

  log(tag, text) {
    log(tag, text, this);
  }

  // Kirim chat biasa atau command (diawali "/")
  send(text) {
    if (!this.online) {
      this.log('BOT', 'Belum terhubung, pesan tidak terkirim.');
      return false;
    }
    this.log('SEND', maskSecret(text));
    try {
      this.bot.chat(text);
      return true;
    } catch (err) {
      this.log('ERROR', `Gagal mengirim pesan: ${err.message}`);
      return false;
    }
  }

  /* ---- koneksi ---- */

  arm(delay) {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (shuttingDown) return;
      this.destroyBot();
      this.connect();
    }, delay);
  }

  start() {
    const delay = reserveConnectSlot(0);
    if (delay > 0) this.log('BOT', `Menunggu giliran koneksi ${seconds(delay)} detik...`);
    this.arm(delay);
  }

  scheduleReconnect() {
    if (shuttingDown || this.timer) return; // sudah terjadwal / sedang dimatikan
    const delay = reserveConnectSlot(this.conf.reconnectDelay);
    this.log('BOT', `Mencoba terhubung lagi dalam ${seconds(delay)} detik...`);
    this.arm(delay);
  }

  reconnectNow() {
    clearTimeout(this.timer);
    this.timer = null;
    this.destroyBot();
    this.arm(reserveConnectSlot(0));
  }

  // Matikan bot lama dengan aman (tanpa memicu reconnect ganda)
  destroyBot() {
    if (!this.bot) return;
    const old = this.bot;
    this.stopCombat();
    this.bot = null;
    old.__ended = true;
    try {
      old.end();
    } catch {}
  }

  stop(reason) {
    clearTimeout(this.timer);
    this.timer = null;
    this.stopCombat();
    try {
      if (this.bot) this.bot.quit(reason);
    } catch {}
  }

  connect() {
    const c = this.conf;
    this.attempt += 1;
    this.log('BOT', `Menghubungkan ke ${c.host}:${c.port} (percobaan #${this.attempt})...`);

    let b;
    try {
      b = mineflayer.createBot({
        host: c.host,
        port: c.port,
        username: c.username,
        auth: c.auth,
        version: c.version || false,
        viewDistance: 'tiny', // hemat RAM & bandwidth untuk bot AFK
      });
    } catch (err) {
      this.log('ERROR', `Gagal membuat bot: ${err.message}`);
      this.scheduleReconnect();
      return;
    }
    b.__ended = false;
    this.bot = b;

    b.once('login', () => {
      if (b !== this.bot) return;
      this.log('BOT', 'Login berhasil.');
    });

    b.once('spawn', () => {
      if (b !== this.bot) return;
      this.attempt = 0;
      this.log('BOT', 'Bot sudah masuk ke dunia.');
      this.setupCombat(b);
      this.runJoinCommands(b)
        .catch((err) => this.log('ERROR', `Join command gagal: ${err.message}`))
        .then(() => this.startCombatLater(b));
      this.startAntiAfk(b);
    });

    // Semua pesan dari server (chat pemain, pesan sistem, broadcast, dll)
    b.on('messagestr', (message, position) => {
      if (b !== this.bot) return;
      if (position === 'game_info' && !cfg.logActionBar) return;
      if (!message || !message.trim()) return;
      if (cfg.dedupeChat && isDuplicateMessage(message, this.slot)) return;
      const tag = position === 'chat' ? 'CHAT' : position === 'game_info' ? 'ACTIONBAR' : 'SERVER';
      this.log(tag, message);
    });

    b.on('death', () => {
      if (b !== this.bot) return;
      this.log('BOT', 'Bot mati, respawn otomatis.');
    });

    b.on('kicked', (reason) => {
      if (b !== this.bot) return;
      this.log('KICK', kickReason(reason));
    });

    b.on('error', (err) => {
      if (b !== this.bot) return;
      this.log('ERROR', err && err.message ? err.message : String(err));
      this.stopCombat();
      this.scheduleReconnect();
    });

    b.on('end', (reason) => {
      if (b !== this.bot) return;
      b.__ended = true;
      this.log('BOT', `Koneksi terputus${reason ? ` (${reason})` : ''}.`);
      this.stopCombat();
      this.scheduleReconnect();
    });
  }

  /* ---- aksi setelah join ---- */

  // Jalankan join commands berurutan; berhenti otomatis kalau koneksi putus
  async runJoinCommands(b) {
    const items = this.conf.joinCommands;
    if (!Array.isArray(items) || items.length === 0) return;

    await sleep(this.conf.joinDelay);
    for (const item of items) {
      if (b !== this.bot || b.__ended) return;

      if (item && typeof item === 'object') {
        const ms = num(item.wait, 0);
        if (ms > 0) {
          this.log('JOIN', `Menunggu ${ms} ms...`);
          await sleep(ms);
        }
        continue;
      }

      const text = String(item).trim();
      if (!text) continue;
      this.send(text);
      await sleep(this.conf.commandDelay);
    }
    if (b === this.bot && !b.__ended) this.log('JOIN', 'Semua join command selesai dijalankan.');
  }

  /* ---- auto attack ---- */

  // Pasang modul combat ke bot (belum dijalankan). Aman dipanggil berulang.
  setupCombat(b) {
    if (this.combat || b !== this.bot) return this.combat;
    try {
      this.combat = attachCombat(b, this.conf.combat, { log: (tag, text) => this.log(tag, text) });
    } catch (err) {
      this.combat = null;
      this.log('ERROR', `Auto attack gagal dipasang: ${err.message}`);
    }
    return this.combat;
  }

  get combatWanted() {
    return this.combatOverride !== null ? this.combatOverride : this.conf.combat.enabled !== false;
  }

  // Combat jalan setelah join command selesai + startDelay (supaya titik asal = lokasi AFK sebenarnya)
  async startCombatLater(b) {
    if (!this.combat || b !== this.bot || b.__ended || !this.combatWanted) return;
    const combat = this.combat;
    await sleep(num(this.conf.combat.startDelay, 3000));
    if (b !== this.bot || b.__ended || this.combat !== combat || !this.combatWanted) return;
    try {
      combat.start();
    } catch (err) {
      this.log('ERROR', `Auto attack gagal dimulai: ${err.message}`);
    }
  }

  stopCombat() {
    const c = this.combat;
    this.combat = null;
    if (!c) return;
    try {
      c.stop();
    } catch {}
  }

  // Dipanggil dari !combat on|off
  setCombat(on) {
    this.combatOverride = on;
    if (!this.online) return this.log('COMBAT', `Disimpan: auto attack ${on ? 'ON' : 'OFF'} (berlaku saat bot online).`);
    const c = this.setupCombat(this.bot);
    if (!c) return;
    if (on) {
      c.start();
    } else {
      c.stop();
      this.log('COMBAT', 'Auto attack dimatikan.');
    }
  }

  // Gerakan kecil supaya tidak dikira idle (opsional, lihat antiAfk di config.json)
  startAntiAfk(b) {
    if (!this.conf.antiAfk.enabled) return;
    const timer = setInterval(() => {
      if (b !== this.bot || b.__ended) return;
      if (this.combat && this.combat.busy) return; // jangan ganggu bot saat bertarung
      try {
        const yaw = (Math.random() * 2 - 1) * Math.PI;
        Promise.resolve(b.look(yaw, 0, true)).catch(() => {});
        b.setControlState('jump', true);
        setTimeout(() => {
          try {
            b.setControlState('jump', false);
          } catch {}
        }, 300);
      } catch {}
    }, num(this.conf.antiAfk.interval, 30000) || 30000);
    b.once('end', () => clearInterval(timer));
  }
}

/* Bangun daftar akun dari config.accounts (slot 1, 2, 3, ...) */
function buildAccounts() {
  const slots = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  if (slots.length === 0) {
    console.error('[ERROR] config.json belum punya daftar "accounts".');
    process.exit(1);
  }

  const usedNames = new Set();
  return slots.map((raw, i) => {
    const slot = i + 1;
    const s = raw && typeof raw === 'object' ? raw : {};
    const acc = new Account(slot, {
      host: s.host ?? cfg.host,
      port: num(s.port ?? cfg.port, 25565) || 25565,
      version: s.version ?? cfg.version,
      auth: s.auth ?? cfg.auth,
      username: String(s.username ?? '').trim(),
      reconnectDelay: num(s.reconnectDelay ?? cfg.reconnectDelay, 7000),
      joinDelay: num(s.joinDelay ?? cfg.joinDelay, 2000),
      commandDelay: num(s.commandDelay ?? cfg.commandDelay, 1500),
      joinCommands: Array.isArray(s.joinCommands) ? s.joinCommands : [],
      antiAfk: { ...cfg.antiAfk, ...(s.antiAfk || {}) },
      combat: mergeCombatConfig(cfg.combat, s.combat), // default <- config global <- slot
    });

    if (s.enabled === false) {
      acc.enabled = false;
      log('BOT', 'Disable di config, dilewati.', acc);
    } else if (!acc.conf.username) {
      acc.enabled = false;
      log('ERROR', 'Username kosong, slot dilewati.', acc);
    } else if (usedNames.has(acc.conf.username.toLowerCase())) {
      acc.enabled = false;
      log('ERROR', 'Username sama dengan slot lain, slot dilewati.', acc);
    } else {
      usedNames.add(acc.conf.username.toLowerCase());
    }
    return acc;
  });
}

const accounts = buildAccounts();
const enabledAccounts = accounts.filter((a) => a.enabled);

if (enabledAccounts.length === 0) {
  console.error('[ERROR] Tidak ada akun aktif. Set "enabled": true pada minimal satu slot di config.json.');
  process.exit(1);
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('BOT', 'Mematikan semua bot...');
  enabledAccounts.forEach((a) => a.stop('Bot dimatikan'));
  setTimeout(() => process.exit(0), 500);
}

/* ------------------------------------------------------------------ */
/* Console input: semua harus diawali "!"                              */
/* ------------------------------------------------------------------ */

const HELP = [
  'Bicara ke server (wajib diawali !say):',
  '  !say (pesan)     kirim lewat SEMUA akun yang online',
  '  !say1 (pesan)    kirim lewat slot 1 saja (!say2, !say3, dst)',
  '  !say /home afk   command juga bisa, awali dengan /',
  'Perintah bot:',
  '  !status          lihat status semua slot',
  '  !reconnect [N]   sambung ulang semua akun / slot N',
  'Auto attack:',
  '  !combat [N]      status auto attack (semua slot / slot N)',
  '  !combat on|off [N]  nyalakan / matikan auto attack',
  '  !origin [N]      jadikan posisi bot sekarang sebagai titik asal',
  '  !quit            matikan semua bot',
].join('\n');

function findAccount(slot) {
  const acc = accounts[slot - 1];
  if (!acc) {
    log('BOT', `Slot ${slot} tidak ada (tersedia 1-${accounts.length}).`);
    return null;
  }
  if (!acc.enabled) {
    log('BOT', `Slot ${slot} (${acc.name}) sedang disable.`);
    return null;
  }
  return acc;
}

function handleInput(line) {
  const text = line.trim();
  if (!text) return;

  if (!text.startsWith('!')) {
    log('BOT', 'Tidak dikirim. Untuk bicara ke server pakai: !say (pesan). Ketik !help untuk bantuan.');
    return;
  }

  // !say (pesan)  /  !say1 (pesan)
  const say = text.match(/^!say(\d+)?(?:\s+([\s\S]+))?$/i);
  if (say) {
    const [, slotStr, message] = say;
    if (!message) {
      log('BOT', 'Format: !say (pesan)  atau  !say1 (pesan) untuk slot tertentu.');
      return;
    }
    if (slotStr) {
      const acc = findAccount(Number(slotStr));
      if (acc) acc.send(message);
      return;
    }
    const online = enabledAccounts.filter((a) => a.online);
    if (online.length === 0) {
      log('BOT', 'Tidak ada akun yang sedang online.');
      return;
    }
    online.forEach((a) => a.send(message));
    return;
  }

  const [cmd, arg, arg2] = text.slice(1).split(/\s+/);
  switch (cmd.toLowerCase()) {
    case 'status':
      log(
        'BOT',
        'Status akun:\n' +
          accounts
            .map((a) => {
              let state;
              if (!a.enabled) state = 'DISABLE';
              else if (a.online) {
                state = `ONLINE (${a.bot.username})`;
                if (a.combat && a.combat.active) state += ` | combat: ${a.combat.mode}`;
                else if (!a.combatWanted) state += ' | combat: OFF';
              } else if (a.timer) state = 'menunggu giliran / reconnect';
              else state = 'menghubungkan...';
              return `  #${a.slot} ${a.name}: ${state}`;
            })
            .join('\n')
      );
      break;

    case 'reconnect': {
      if (arg) {
        const acc = findAccount(Number(arg));
        if (acc) {
          acc.log('BOT', 'Reconnect manual...');
          acc.reconnectNow();
        }
      } else {
        log('BOT', 'Reconnect manual semua akun...');
        enabledAccounts.forEach((a) => a.reconnectNow());
      }
      break;
    }

    case 'combat': {
      // !combat | !combat N | !combat on|off [N]
      const word = String(arg || '').toLowerCase();
      const isSwitch = word === 'on' || word === 'off';
      const slotArg = isSwitch ? arg2 : arg;
      const targets = slotArg ? [findAccount(Number(slotArg))].filter(Boolean) : enabledAccounts;
      if (isSwitch) {
        targets.forEach((a) => a.setCombat(word === 'on'));
        break;
      }
      targets.forEach((a) => {
        if (!a.online) return a.log('COMBAT', 'Bot belum online.');
        const c = a.setupCombat(a.bot);
        a.log('COMBAT', `Status:\n${c ? c.status() : 'modul tidak aktif'}`);
      });
      break;
    }

    case 'origin': {
      const targets = arg ? [findAccount(Number(arg))].filter(Boolean) : enabledAccounts;
      targets.forEach((a) => {
        if (!a.online || !a.combat) return a.log('COMBAT', 'Bot belum online / combat belum siap.');
        a.combat.setOrigin('manual');
      });
      break;
    }

    case 'quit':
    case 'exit':
      shutdown();
      break;

    default:
      log('BOT', HELP);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', handleInput);
rl.on('close', () => {}); // beberapa hosting menutup stdin; bot tetap jalan

/* ------------------------------------------------------------------ */
/* Proses                                                              */
/* ------------------------------------------------------------------ */

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Error tak terduga jangan sampai mematikan proses (koneksi putus tetap ditangani per akun)
process.on('uncaughtException', (err) => {
  log('ERROR', `uncaughtException: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (err) => {
  log('ERROR', `unhandledRejection: ${err && err.stack ? err.stack : err}`);
});

log('BOT', `Bot AFK dimulai: ${enabledAccounts.length} akun aktif dari ${accounts.length} slot. Ketik !help untuk bantuan.`);
enabledAccounts.forEach((a) => a.start());
