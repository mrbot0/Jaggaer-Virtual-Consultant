// Scrittore minimo di un Compound File (OLE2/CFB, versione 3, settori da 512 byte) per i fixture sintetici: storage
// annidati e stream, tutti nei settori normali (soglia del mini stream a 0), un solo settore di FAT (≤ 128 settori),
// figli di uno storage collegati per fratello destro. Basta per gli .msg di Outlook dei test (parse-msg).
//   makeCfb({ "<stream>": Buffer | string, "<storage>": { … } }) → Buffer
const SS = 512, END = 0xfffffffe, FREE = 0xffffffff, FATSECT = 0xfffffffd, NONE = 0xffffffff;

export function makeCfb(tree) {
  const entries = [{ name: "Root Entry", type: 5, kids: [] }];
  const add = (obj, parent) => {
    for (const [name, v] of Object.entries(obj)) {
      const e = Buffer.isBuffer(v) || typeof v === "string" ? { name, type: 2, data: Buffer.isBuffer(v) ? v : Buffer.from(v, "utf16le") } : { name, type: 1, kids: [] };
      const id = entries.push(e) - 1;
      entries[parent].kids.push(id);
      if (e.type === 1) add(v, id);
    }
  };
  add(tree, 0);
  const dirSectors = Math.ceil((entries.length * 128) / SS);
  const fat = [FATSECT];
  const chainOf = (n) => { const start = fat.length; for (let i = 0; i < n; i++) fat.push(i === n - 1 ? END : fat.length + 1); return start; };
  const dirStart = chainOf(dirSectors);
  const data = [];
  for (const e of entries) {
    if (e.type !== 2 || !e.data.length) { e.start = END; continue; }
    const n = Math.ceil(e.data.length / SS);
    e.start = chainOf(n);
    const padded = Buffer.alloc(n * SS);
    e.data.copy(padded);
    data.push(padded);
  }
  if (fat.length > SS / 4) throw new Error("makeCfb: oltre 128 settori (un solo settore di FAT)");
  const header = Buffer.alloc(SS);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(header, 0);
  header.writeUInt16LE(0x3e, 0x18); header.writeUInt16LE(3, 0x1a); header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e); header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c); header.writeUInt32LE(dirStart, 0x30); header.writeUInt32LE(0, 0x38);
  header.writeUInt32LE(END, 0x3c); header.writeUInt32LE(0, 0x40); header.writeUInt32LE(END, 0x44); header.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i === 0 ? 0 : FREE, 0x4c + i * 4);
  const fatSec = Buffer.alloc(SS, 0xff);
  fat.forEach((v, i) => fatSec.writeUInt32LE(v >>> 0, i * 4));
  const dir = Buffer.alloc(dirSectors * SS);
  entries.forEach((e, i) => {
    const off = i * 128;
    const name = Buffer.from(`${e.name}\0`, "utf16le");
    name.copy(dir, off, 0, Math.min(64, name.length));
    dir.writeUInt16LE(Math.min(64, name.length), off + 64);
    dir[off + 66] = e.type; dir[off + 67] = 1;
    dir.writeUInt32LE(NONE, off + 68);
    dir.writeUInt32LE(NONE, off + 72);
    dir.writeUInt32LE(NONE, off + 76);
    dir.writeUInt32LE(e.type === 2 ? e.start : END, off + 116);
    dir.writeUInt32LE(e.type === 2 ? e.data.length : 0, off + 120);
  });
  // figli: il primo è il figlio dello storage, gli altri in catena di fratelli destri
  entries.forEach((e, i) => {
    if (!e.kids?.length) return;
    dir.writeUInt32LE(e.kids[0], i * 128 + 76);
    e.kids.forEach((k, j) => { if (j + 1 < e.kids.length) dir.writeUInt32LE(e.kids[j + 1], k * 128 + 72); });
  });
  return Buffer.concat([header, fatSec, dir, ...data]);
}

// Stringa Unicode di una proprietà MAPI (PT_UNICODE, suffisso 001F)
export const u16 = (s) => Buffer.from(s, "utf16le");
