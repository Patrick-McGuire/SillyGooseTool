// ===================== Debug probe (SWD over CMSIS-DAP) =====================
// Replaces Atmel Studio for bootloader flashing, fuse (NVM user row) programming and memory
// read-out, through an Atmel-ICE or any CMSIS-DAP v1 (HID) probe on the board's SWD header.
// WebHID works in Chrome/Edge and in Electron (main.js picks the probe). SAMD51 (SeriousGoose)
// and SAMD21 (SillyGoose). Reads never halt or reset the target; writes halt it and reset it.

const PROBE_HID_FILTERS = [{ vendorId: 0x03EB, productId: 0x2141 }, { vendorId: 0x0D28, productId: 0x0204 }];
const NVMCTRL = 0x41004000, USER_ROW = 0x00804000, DSU_DID = 0x41002018;
const DHCSR = 0xE000EDF0, DEMCR = 0xE000EDFC, AIRCR = 0xE000ED0C;
const le32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, v >>> 24];
const hex8 = (v) => '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');

class SwdProbe {
    constructor(xfer, packetSize) { this.xfer = xfer; this.packetSize = packetSize; }

    async cmd(bytes, okStatus) {
        const r = await this.xfer(Uint8Array.from(bytes));
        if (r[0] !== bytes[0] || (okStatus && r[1] !== 0)) throw new Error(`debug probe rejected command 0x${bytes[0].toString(16)}`);
        return r;
    }

    // DAP_Transfer: reqs are [request, value] pairs (request bit 0 = AP, bit 1 = read, bits 2-3 = register).
    async transfer(reqs) {
        const out = [0x05, 0, reqs.length];
        for (const [req, val] of reqs) { out.push(req); if (!(req & 2)) out.push(...le32(val)); }
        const r = await this.cmd(out);
        if (r[1] !== reqs.length || r[2] !== 1) {
            await this.cmd([0x05, 0, 1, 0x00, ...le32(0x1E)]).catch(() => {}); // ABORT: clear sticky errors
            throw new Error(`SWD transfer failed (ack ${r[2]})`);
        }
        const dv = new DataView(r.buffer, r.byteOffset);
        return reqs.filter(([req]) => req & 2).map((_, i) => dv.getUint32(3 + i * 4, true));
    }

    async connect() {
        if ((await this.cmd([0x02, 1]))[1] !== 1) throw new Error('debug probe could not start SWD');
        await this.cmd([0x11, ...le32(2000000)], true);           // 2 MHz
        await this.cmd([0x04, 0, 0xE8, 0x03, 0, 0], true);        // 1000 WAIT retries
        await this.cmd([0x13, 0], true);
        const reset = [0x12, 56, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
        for (const seq of [reset, [0x12, 16, 0x9E, 0xE7], reset, [0x12, 8, 0]]) await this.cmd(seq, true);
        const [idcode] = await this.transfer([[0x02]]);
        await this.transfer([[0x00, 0x1E], [0x08, 0], [0x04, 0x50000000]]); // debug + system power-up
        for (let i = 0; ((await this.transfer([[0x06]]))[0] & 0xA0000000) >>> 0 !== 0xA0000000; i++) {
            if (i > 50) throw new Error('target did not power up its debug port');
        }
        await this.transfer([[0x01, 0x23000052]]);                // AHB-AP CSW: 32-bit, auto-increment
        return idcode;
    }

    async disconnect() {
        await this.transfer([[0x04, 0]]).catch(() => {});       // drop the debug power-up request
        await this.cmd([0x03]).catch(() => {});
    }
    async read32(addr) { return (await this.transfer([[0x05, addr], [0x0F]]))[0]; }
    async write32(addr, val) { await this.transfer([[0x05, addr], [0x0D, val]]); }

    // DAP_TransferBlock in chunks that fit a packet and don't cross a 1 KB TAR auto-increment boundary.
    async blockChunks(addr, len, header, fn) {
        for (let o = 0; o < len;) {
            const n = Math.min((this.packetSize - header) >> 2, (len - o) >> 2, (0x400 - ((addr + o) & 0x3FF)) >> 2);
            await this.transfer([[0x05, addr + o]]);
            const r = await fn(o, n);
            if ((r[1] | (r[2] << 8)) !== n || r[3] !== 1) throw new Error(`SWD block transfer failed at ${hex8(addr + o)}`);
            o += n * 4;
        }
    }
    async readMem(addr, len, onProgress) {
        const out = new Uint8Array(len);
        await this.blockChunks(addr, len, 4, async (o, n) => {
            const r = await this.cmd([0x06, 0, n & 0xFF, n >> 8, 0x0F]);
            out.set(r.subarray(4, 4 + n * 4), o);
            if (onProgress) onProgress((o + n * 4) / len);
            return r;
        });
        return out;
    }
    async writeMem(addr, data) {
        await this.blockChunks(addr, data.length, 5, (o, n) => this.cmd([0x06, 0, n & 0xFF, n >> 8, 0x0D, ...data.subarray(o, o + n * 4)]));
    }
}

// Issues an NVMCTRL command, waits for STATUS.READY and checks the error flags.
async function probeNvmCmd(p, chip, cmd, addr) {
    const r = chip.regs;
    await p.write32(NVMCTRL + r.clear[0], r.clear[1]);
    await p.write32(NVMCTRL + r.addr, addr >>> r.addrShift);
    await p.write32(NVMCTRL + r.cmd, 0xA500 | cmd);
    for (const end = Date.now() + 3000; Date.now() < end;) {
        if (!(await p.read32(NVMCTRL + r.ready[0]) & r.ready[1])) continue;
        const err = await p.read32(NVMCTRL + r.error[0]) & r.error[1];
        if (err) throw new Error(`NVM command 0x${cmd.toString(16)} at ${hex8(addr)} failed (flags 0x${err.toString(16)})`);
        return;
    }
    throw new Error(`NVM command 0x${cmd.toString(16)} timed out`);
}

const BOD_ACTIONS = ['none', 'reset', 'interrupt', '3'];
const PROBE_CHIPS = [
    {
        name: 'SAMD51', cpu: 6, userSize: 512, blockPages: 16, userUnit: 16,
        serialAddrs: [0x008061FC, 0x00806010, 0x00806014, 0x00806018],
        regs: { cmd: 0x04, addr: 0x14, addrShift: 0, clear: [0x10, 0xFFFF], ready: [0x10, 1 << 16], error: [0x10, 0x4E] },
        CMD: { ERASE: 0x01, WP: 0x03, ERASE_USER: 0x00, WRITE_USER: 0x04, PBC: 0x15, SBPDIS: 0x1A, CBPDIS: 0x1B },
        keep: [0xC3FF8000, 0x8000FF00],   // BOD12 factory calibration and reserved bits
        // Manual write mode (CTRLA.WMODE = MAN) while programming; returns the restore step.
        async prepare(p) { const a = await p.read32(NVMCTRL); await p.write32(NVMCTRL, a & ~0x30); return () => p.write32(NVMCTRL, a); },
        bootprotBytes: (w0) => (15 - ((w0 >>> 26) & 0xF)) * 8192,
        decode(w0, w1) {
            const lvl = (w0 >>> 1) & 0xFF;
            return [`BOOTPROT ${(w0 >>> 26) & 0xF} (${this.bootprotBytes(w0) / 1024} KB protected)`,
                `BOD33 ${w0 & 1 ? 'disabled' : 'enabled'}, level ${lvl} (${(1.5 + lvl * 0.006).toFixed(2)} V), action ${BOD_ACTIONS[(w0 >>> 9) & 3]}, hysteresis ${(w0 >>> 11) & 0xF}`,
                probeWdtText((w1 >>> 16) & 1, (w1 >>> 17) & 1, (w1 >>> 18) & 0xF, (w1 >>> 22) & 0xF, (w1 >>> 26) & 0xF, (w1 >>> 30) & 1)];
        }
    },
    {
        name: 'SAMD21', cpu: 1, userSize: 256, blockPages: 4, userUnit: 64,
        serialAddrs: [0x0080A00C, 0x0080A040, 0x0080A044, 0x0080A048],
        regs: { cmd: 0x00, addr: 0x1C, addrShift: 1, clear: [0x18, 0x1C], ready: [0x14, 1], error: [0x18, 0x1C] },
        CMD: { ERASE: 0x02, WP: 0x04, ERASE_USER: 0x05, WRITE_USER: 0x06, PBC: 0x44 },
        keep: [0x01FE0088, 0x0000FE00],   // reserved and factory bits
        async prepare(p) { const b = await p.read32(NVMCTRL + 4); await p.write32(NVMCTRL + 4, b | 0x80); return () => p.write32(NVMCTRL + 4, b); },
        bootprotBytes: (w0) => ((w0 & 7) === 7 ? 0 : 512 << (6 - (w0 & 7))),
        decode(w0, w1) {
            return [`BOOTPROT ${w0 & 7} (${this.bootprotBytes(w0) / 1024} KB protected)`,
                `BOD33 ${(w0 >>> 14) & 1 ? 'enabled' : 'disabled'}, level ${(w0 >>> 8) & 0x3F}, action ${BOD_ACTIONS[(w0 >>> 15) & 3]}`,
                probeWdtText((w0 >>> 25) & 1, (w0 >>> 26) & 1, (w0 >>> 27) & 0xF, (w0 >>> 31) | ((w1 & 7) << 1), (w1 >>> 3) & 0xF, (w1 >>> 7) & 1)];
        }
    }
];

// One-click update targets, keyed by the Firmware tab's "<board> <variant>". fuses = [bits set here, their values] in user word 0.
const SG_BOOTLOADER = {
    chip: 'SAMD51', did: 0x60060505, name: 'bootloader-seriousgoose_v3-1af9b4c.bin',
    image: '{{BASE64:bootloaders/bootloader-seriousgoose_v3-1af9b4c.bin}}',
    fuses: [0x3C0007FF, 0x340003F4]   // BOOTPROT 13 (16 KB), BOD33 enabled at level 250 (3.0 V), action reset
};
// V1 shares the V3 pins the bootloader uses: LED PA16, boot switch PA15 to GND.
const PROBE_UPDATES = { 'SeriousGoose V1': SG_BOOTLOADER, 'SeriousGoose V3': SG_BOOTLOADER };

function probeWdtText(en, always, per, win, ew, wen) {
    return `WDT ${en ? 'enabled' : 'disabled'}${always ? ' (always on)' : ''}, period ${per} (${((8 << per) / 1024).toFixed(2)} s), window ${win}, early warning ${ew}, window mode ${wen ? 'on' : 'off'}`;
}

async function probeIdentify(p) {
    const did = await p.read32(DSU_DID);
    const chip = PROBE_CHIPS.find(c => (did >>> 28) === c.cpu && ((did >>> 23) & 0x1F) === 0);
    if (!chip) throw new Error(`unsupported chip (DSU DID ${hex8(did)})`);
    const param = await p.read32(NVMCTRL + 8);
    const page = 8 << ((param >>> 16) & 7);
    const serial = [];
    for (const a of chip.serialAddrs) serial.push((await p.read32(a)).toString(16).toUpperCase().padStart(8, '0'));
    return { chip, did, page, block: page * chip.blockPages, flashSize: (param & 0xFFFF) * page, serial: serial.join(' ') };
}

async function probeHalt(p) {
    await p.write32(DHCSR, 0xA05F0003);
    for (let i = 0; !(await p.read32(DHCSR) & 0x20000); i++) if (i > 50) throw new Error('target did not halt');
}
async function probeResume(p) { await p.write32(DHCSR, 0xA05F0000); }
async function probeReset(p) {
    await p.write32(DEMCR, 0);
    await probeResume(p);
    await p.write32(AIRCR, 0x05FA0004).catch(() => {});      // SYSRESETREQ; the ack can be lost in the reset
}

// Loads and commits `data` at `addr` one write unit at a time, skipping units that stay erased.
async function probeProgram(p, t, addr, data, unit, cmd) {
    await probeNvmCmd(p, t.chip, t.chip.CMD.PBC, addr);
    for (let o = 0; o < data.length; o += unit) {
        const chunk = data.subarray(o, o + unit);
        if (chunk.every(b => b === 0xFF)) continue;
        await p.writeMem(addr + o, chunk);
        await probeNvmCmd(p, t.chip, cmd, addr + o);
        probeProgress(o / data.length);
    }
}

async function probeVerify(p, addr, data) {
    const back = await p.readMem(addr, data.length);
    const bad = back.findIndex((b, i) => b !== data[i]);
    if (bad >= 0) throw new Error(`verify failed at ${hex8(addr + bad)}: wrote 0x${data[bad].toString(16)}, read 0x${back[bad].toString(16)}`);
}

// Both expect the core halted (probeWithHalt). The image must be a whole number of erase blocks.
async function probeWriteBootloader(p, t, image) {
    const lift = !!t.chip.CMD.SBPDIS;
    if (lift) {
        await probeNvmCmd(p, t.chip, t.chip.CMD.SBPDIS, 0);  // lifts BOOTPROT until CBPDIS or reset; the fuses stay as they are
        if (!(await p.read32(NVMCTRL + 0x10) & (1 << 21))) throw new Error('could not lift boot protection (STATUS.BPDIS still clear)');
    }
    try {
        for (let a = 0; a < image.length; a += t.block) await probeNvmCmd(p, t.chip, t.chip.CMD.ERASE, a);
        await probeProgram(p, t, 0, image, t.page, t.chip.CMD.WP);
        await probeVerify(p, 0, image);
    } finally {
        if (lift) await probeNvmCmd(p, t.chip, t.chip.CMD.CBPDIS, 0);
    }
}
async function probeWriteUserRow(p, t, row, w0, w1) {
    const next = row.slice();
    const dv = new DataView(next.buffer);
    dv.setUint32(0, w0, true);
    dv.setUint32(4, w1, true);
    await probeNvmCmd(p, t.chip, t.chip.CMD.ERASE_USER, USER_ROW);
    await probeProgram(p, t, USER_ROW, next, t.chip.userUnit, t.chip.CMD.WRITE_USER);
    await probeVerify(p, USER_ROW, next);
}

// Halts the core around a write, then resets it on success or lets it run again on failure.
async function probeWithHalt(p, t, fn) {
    await probeHalt(p);
    const restore = await t.chip.prepare(p);
    let ok = false;
    try { await fn(); ok = true; } finally {
        await restore();
        if (ok) await probeReset(p); else await probeResume(p);
    }
}

let probeHid = null;
let probeBusy = false;
let probeTarget = null;      // last identified { chip, did, serial, ... }
let probeBootloader = null;  // { name, data }

async function probeOpen() {
    if (!navigator.hid) throw new Error('WebHID is not available here: use Chrome/Edge or the desktop app.');
    const known = (d) => PROBE_HID_FILTERS.some(f => f.vendorId === d.vendorId && f.productId === d.productId);
    let dev = (await navigator.hid.getDevices()).find(known);
    if (!dev) [dev] = await navigator.hid.requestDevice({ filters: PROBE_HID_FILTERS });
    if (!dev) throw new Error('no debug probe selected');
    if (!dev.opened) await dev.open();
    const size = dev.collections[0].outputReports[0].items[0].reportCount;
    let pending = null;
    dev.oninputreport = (e) => { if (pending) pending(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)); };
    const xfer = (bytes) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending = null; reject(new Error('debug probe did not answer')); }, 3000);
        pending = (r) => { clearTimeout(timer); pending = null; resolve(r); };
        const buf = new Uint8Array(size);
        buf.set(bytes);
        dev.sendReport(0, buf).catch(reject);
    });
    return { dev, probe: new SwdProbe(xfer, size) };
}

function probeStatus(msg, color = '#cbd5e1') {
    const el = document.getElementById('probe-status');
    if (el) { el.textContent = msg; el.style.color = color; }
}
function probeProgress(frac) {
    const wrap = document.getElementById('probe-progress-wrap');
    if (wrap) wrap.style.display = frac == null ? 'none' : 'block';
    if (frac != null) document.getElementById('probe-progress-bar').style.width = Math.round(frac * 100) + '%';
}
function probeSave(name, data) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function probeParseHex(id) {
    const s = document.getElementById(id).value.trim();
    if (!/^(0x)?[0-9a-f]{1,8}$/i.test(s)) throw new Error(`"${s}" is not a 32-bit hex value`);
    return parseInt(s.replace(/^0x/i, ''), 16) >>> 0;
}

// Opens the probe, connects and identifies the chip, runs fn(probe, target), then lets go of the probe.
async function probeRun(label, fn) {
    if (probeBusy) return;
    probeBusy = true;
    document.querySelectorAll('.probe-btn').forEach(b => b.disabled = true);
    let hid = null;
    try {
        probeStatus(`${label}…`);
        hid = await probeOpen();
        await hid.probe.connect();
        probeTarget = await probeIdentify(hid.probe);
        document.getElementById('probe-chip').textContent = `${probeTarget.chip.name}, DID ${hex8(probeTarget.did)}, ${probeTarget.flashSize / 1024} KB flash, serial ${probeTarget.serial}`;
        const msg = await fn(hid.probe, probeTarget);
        probeStatus(msg || `${label}: done.`, '#22c55e');
        DebugLog.info('probe', `${label}: ${msg || 'done'}`);
    } catch (e) {
        probeStatus(`${label} failed: ${e.message}`, '#ef4444');
        DebugLog.error('probe', `${label}: ${e.message}`);
    } finally {
        if (hid) { await hid.probe.disconnect(); await hid.dev.close().catch(() => {}); }
        probeProgress(null);
        probeBusy = false;
        document.querySelectorAll('.probe-btn').forEach(b => b.disabled = false);
        document.getElementById('probe-flash-btn').disabled = !probeBootloader;
        probeShowUpdate();
    }
}

function probeShowFuses() {
    const el = document.getElementById('probe-fuse-decoded');
    try { el.textContent = probeTarget ? probeTarget.chip.decode(probeParseHex('probe-w0'), probeParseHex('probe-w1')).join('\n') : ''; }
    catch (e) { el.textContent = e.message; }
}

async function probeReadFuses(p, t) {
    const row = await p.readMem(USER_ROW, t.chip.userSize);
    const dv = new DataView(row.buffer);
    return { row, w0: dv.getUint32(0, true), w1: dv.getUint32(4, true) };
}

function probeFlashBootloader() {
    const { name, data } = probeBootloader;
    return probeRun('Flash bootloader', async (p, t) => {
        const padded = new Uint8Array(Math.ceil(data.length / t.block) * t.block).fill(0xFF);
        padded.set(data);
        if (!t.chip.CMD.SBPDIS && t.chip.bootprotBytes((await probeReadFuses(p, t)).w0)) throw new Error('BOOTPROT protects the bootloader: set BOOTPROT to 7 in the fuses, power-cycle the board, then flash again.');
        if (!confirm(`Erase ${hex8(0)}-${hex8(padded.length - 1)} on ${t.chip.name} ${t.serial} and write ${name} (${data.length} bytes)?\n\nThe board is halted while writing and reset afterwards.`)) return 'Cancelled.';
        await probeWithHalt(p, t, () => probeWriteBootloader(p, t, padded));
        return `Bootloader ${name} written and verified (${data.length} bytes); board reset.`;
    });
}

function probeWriteFuses() {
    return probeRun('Write fuses', async (p, t) => {
        const { row, w0, w1 } = await probeReadFuses(p, t);
        const n0 = ((w0 & t.chip.keep[0]) | (probeParseHex('probe-w0') & ~t.chip.keep[0])) >>> 0;
        const n1 = ((w1 & t.chip.keep[1]) | (probeParseHex('probe-w1') & ~t.chip.keep[1])) >>> 0;
        if (n0 === w0 && n1 === w1) return 'Fuses already match; nothing written.';
        if (!confirm(`Write fuses on ${t.chip.name} ${t.serial}?\n\nword 0: ${hex8(w0)} -> ${hex8(n0)}\nword 1: ${hex8(w1)} -> ${hex8(n1)}\n\n${t.chip.decode(n0, n1).join('\n')}\n\n` +
            'Reserved and calibration bits are kept. The current user row is saved to a file first. The board is halted, the user row erased and rewritten, then the board is reset.')) return 'Cancelled.';
        probeSave(`userrow-${t.chip.name}-${t.serial.split(' ')[0]}-${Date.now()}.bin`, row);
        await probeWithHalt(p, t, () => probeWriteUserRow(p, t, row, n0, n1));
        document.getElementById('probe-w0').value = hex8(n0);
        document.getElementById('probe-w1').value = hex8(n1);
        probeShowFuses();
        return `Fuses written and verified (word 0 ${hex8(n0)}, word 1 ${hex8(n1)}); board reset.`;
    });
}

function probeBoardName() {
    return `${document.getElementById('fw-family').value} ${document.getElementById('fw-variant').value}`;
}
function probeShowUpdate() {
    const name = probeBoardName(), u = PROBE_UPDATES[name];
    document.getElementById('probe-update-btn').disabled = probeBusy || !navigator.hid || !u;
    document.getElementById('probe-update-note').textContent = u ? `${name}: ${u.name}` : `no bundled bootloader for ${name}`;
}

// Brings the selected board to its bundled bootloader and fuses, writing only what differs.
function probeUpdate() {
    const name = probeBoardName(), u = PROBE_UPDATES[name];
    const image = Uint8Array.from(atob(u.image), c => c.charCodeAt(0));
    const step = async (what, fn) => { try { return await fn(); } catch (e) { throw new Error(`${what}: ${e.message}`); } };
    return probeRun(`Update ${name}`, async (p, t) => {
        if (t.chip.name !== u.chip || (t.did & 0xFFFFF0FF) !== (u.did & 0xFFFFF0FF)) throw new Error(`${name} needs a ${u.chip} with DSU DID ${hex8(u.did)}; this chip is ${t.chip.name} ${hex8(t.did)}. Nothing written.`);
        const sn = t.serial.split(' ')[0];
        const { row, w0, w1 } = await step('reading fuses', () => probeReadFuses(p, t));
        for (let o = 0; o < row.length; o += 64) logTerm(`user row backup ${sn} +${o}: ${[...row.subarray(o, o + 64)].map(b => b.toString(16).padStart(2, '0')).join('')}`);
        const n0 = ((w0 & ~u.fuses[0]) | u.fuses[1]) >>> 0;
        const back = await step('reading bootloader', () => p.readMem(0, image.length));
        const flash = back.some((b, i) => b !== image[i]), fuses = n0 !== w0;
        if (!flash && !fuses) return `${name} ${sn}: bootloader and fuses already up to date; nothing written.`;
        const was = t.chip.decode(w0, w1), now = t.chip.decode(n0, w1);
        if (!confirm(`Update ${name} (${t.chip.name} ${t.serial})?\n\nBootloader: ${flash ? `will be flashed (${u.name})` : 'already up to date'}\n` +
            `Fuses: ${fuses ? `word 0 ${hex8(w0)} -> ${hex8(n0)}\n` + was.map((l, i) => l === now[i] ? '' : `  ${l}\n  -> ${now[i]}\n`).join('') : 'already correct\n'}` +
            '\nThe board is halted while writing and reset afterwards.')) return 'Cancelled.';
        await probeWithHalt(p, t, async () => {
            if (flash) await step('flashing bootloader', () => probeWriteBootloader(p, t, image));
            if (fuses) await step('writing fuses', () => probeWriteUserRow(p, t, row, n0, w1));
        });
        const msg = `${name} ${sn}: bootloader ${flash ? 'flashed' : 'already up to date'}, fuses ${fuses ? `${hex8(w0)} -> ${hex8(n0)}` : 'already correct'}; verified, board reset.`;
        logTerm(msg);
        return msg;
    });
}

function probeDump() {
    return probeRun('Read memory', async (p, t) => {
        const addr = probeParseHex('probe-addr') & ~3;
        const lenText = document.getElementById('probe-len').value.trim();
        const len = lenText ? (parseInt(lenText, /^0x/i.test(lenText) ? 16 : 10) + 3) & ~3 : t.flashSize - addr;
        if (!(len > 0)) throw new Error('nothing to read');
        const data = await p.readMem(addr, len, probeProgress);
        probeSave(`${t.chip.name}-${t.serial.split(' ')[0]}-${hex8(addr)}-${len}.bin`, data);
        return `Read ${len} bytes from ${hex8(addr)}.`;
    });
}

function probeInit() {
    document.getElementById('probe-connect-btn').onclick = () => probeRun('Identify', async (p, t) => {
        const { w0, w1 } = await probeReadFuses(p, t);
        document.getElementById('probe-w0').value = hex8(w0);
        document.getElementById('probe-w1').value = hex8(w1);
        probeShowFuses();
        return `Connected to ${t.chip.name}; fuses read.`;
    });
    document.getElementById('probe-update-btn').onclick = probeUpdate;
    document.getElementById('fw-variant').addEventListener('change', probeShowUpdate);
    document.getElementById('probe-fuse-write-btn').onclick = probeWriteFuses;
    document.getElementById('probe-dump-btn').onclick = probeDump;
    document.getElementById('probe-flash-btn').onclick = probeFlashBootloader;
    document.getElementById('probe-w0').oninput = probeShowFuses;
    document.getElementById('probe-w1').oninput = probeShowFuses;
    document.getElementById('probe-bl-btn').onclick = () => document.getElementById('probe-bl-input').click();
    document.getElementById('probe-bl-input').onchange = async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        const data = new Uint8Array(await file.arrayBuffer());
        if (data.length < 8 || data[3] !== 0x20) { probeStatus(`${file.name} is not a raw .bin image (its first word should be a RAM stack pointer).`, '#ef4444'); return; }
        probeBootloader = { name: file.name, data };
        document.getElementById('probe-bl-name').textContent = `${file.name} (${data.length} bytes)`;
        document.getElementById('probe-flash-btn').disabled = probeBusy;
    };
    if (!navigator.hid) {
        document.querySelectorAll('.probe-btn').forEach(b => b.disabled = true);
        probeStatus('WebHID is not available here: use Chrome/Edge or the desktop app.', '#f59e0b');
    }
    probeShowUpdate();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', probeInit);
else probeInit();
