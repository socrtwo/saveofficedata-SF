// Smoke-test the Save Office Data extraction engine (web/extract.js) in Node.
// Builds tiny synthetic office files in-test — including deliberately corrupt
// ones — and asserts the core extraction paths recover the expected content.
//
//   node scripts/test-extract.mjs

import path from 'node:path';
import url from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const SOD = require(path.join(__dirname, '..', 'web', 'extract.js'));

const enc = new TextEncoder();
let failures = 0;
let passes = 0;

function check(name, cond, detail) {
  if (cond) { passes++; console.log('  ok  ' + name); }
  else { failures++; console.error('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---------------------------------------------------------- zip builder ---

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c >>> 0;
}
const crc32 = (b) => {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
};
async function deflate(b) {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  w.write(b); w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function makeZip(files) {
  const localChunks = [], cdChunks = [];
  let offset = 0;
  for (const name of Object.keys(files)) {
    const raw = enc.encode(files[name]);
    const data = await deflate(raw);
    const nameBytes = enc.encode(name);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); lv.setUint16(8, 8, true);
    lv.setUint32(14, crc32(raw), true);
    lv.setUint32(18, data.length, true); lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localChunks.push(lh, data);
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, crc32(raw), true); cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    cdChunks.push(ch);
    offset += lh.length + data.length;
  }
  const cdSize = cdChunks.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, Object.keys(files).length, true);
  ev.setUint16(10, Object.keys(files).length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const all = [...localChunks, ...cdChunks, eocd];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

// -------------------------------------------------------------- fixtures ---

const DOCX_FILES = {
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  'word/document.xml':
    '<?xml version="1.0"?><w:document xmlns:w="x"><w:body>' +
    '<w:p><w:r><w:t>Hello docx world</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Second paragraph</w:t></w:r><w:r><w:t xml:space="preserve"> with two runs &amp; an entity</w:t></w:r></w:p>' +
    '</w:body></w:document>',
  'word/header1.xml': '<?xml version="1.0"?><w:hdr xmlns:w="x"><w:p><w:r><w:t>The header text</w:t></w:r></w:p></w:hdr>'
};

const XLSX_FILES = {
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="x"/>',
  'xl/workbook.xml':
    '<?xml version="1.0"?><workbook xmlns="x" xmlns:r="y"><sheets>' +
    '<sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<?xml version="1.0"?><Relationships xmlns="z">' +
    '<Relationship Id="rId1" Type="w" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml':
    '<?xml version="1.0"?><sst xmlns="x" count="2" uniqueCount="2">' +
    '<si><t>Item</t></si><si><t>Amount, "quoted"</t></si></sst>',
  'xl/worksheets/sheet1.xml':
    '<?xml version="1.0"?><worksheet xmlns="x"><sheetData>' +
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>Widgets</t></is></c><c r="B2"><v>42.5</v></c></row>' +
    '</sheetData></worksheet>'
};

const PPTX_FILES = {
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="x"/>',
  'ppt/slides/slide1.xml':
    '<?xml version="1.0"?><p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree><p:sp><p:txBody>' +
    '<a:p><a:r><a:t>Slide one title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  'ppt/slides/slide2.xml':
    '<?xml version="1.0"?><p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree><p:sp><p:txBody>' +
    '<a:p><a:r><a:t>Slide two bullet</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
};

const ODT_FILES = {
  mimetype: 'application/vnd.oasis.opendocument.text',
  'content.xml':
    '<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text>' +
    '<text:h>ODT Heading</text:h><text:p>An ODT paragraph with a<text:tab/>tab.</text:p>' +
    '</office:text></office:body></office:document-content>'
};

const ODS_FILES = {
  mimetype: 'application/vnd.oasis.opendocument.spreadsheet',
  'content.xml':
    '<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:table="tb" xmlns:text="t"><office:body><office:spreadsheet>' +
    '<table:table table:name="Data">' +
    '<table:table-row><table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Qty</text:p></table:table-cell></table:table-row>' +
    '<table:table-row><table:table-cell><text:p>Bolts</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="7"/></table:table-row>' +
    '</table:table></office:spreadsheet></office:body></office:document-content>'
};

// Excel 97-2003 Workbook stream: globals BOF + BOUNDSHEET + SST,
// then worksheet BOF + LABELSST + NUMBER + EOF.
function makeBiffStream() {
  const parts = [];
  const rec = (type, data) => {
    const h = new Uint8Array(4 + data.length);
    const v = new DataView(h.buffer);
    v.setUint16(0, type, true);
    v.setUint16(2, data.length, true);
    h.set(data, 4);
    parts.push(h);
  };
  const bofBody = (dt) => {
    const b = new Uint8Array(16);
    const v = new DataView(b.buffer);
    v.setUint16(0, 0x0600, true); // BIFF8
    v.setUint16(2, dt, true);
    return b;
  };
  rec(0x0809, bofBody(0x0005)); // workbook globals BOF
  // BOUNDSHEET: lbPlyPos(4) grbit(2) cch(1) flags(1) name
  const nm = 'Legacy';
  const bs = new Uint8Array(8 + nm.length);
  new DataView(bs.buffer).setUint32(0, 0, true);
  bs[6] = nm.length; bs[7] = 0;
  for (let i = 0; i < nm.length; i++) bs[8 + i] = nm.charCodeAt(i);
  rec(0x0085, bs);
  // SST: cstTotal(4) cstUnique(4) + 2 compressed strings
  const s1 = 'Alpha', s2 = 'Beta cell';
  const sst = new Uint8Array(8 + 3 + s1.length + 3 + s2.length);
  const sv = new DataView(sst.buffer);
  sv.setUint32(0, 2, true); sv.setUint32(4, 2, true);
  let o = 8;
  for (const s of [s1, s2]) {
    sv.setUint16(o, s.length, true); sst[o + 2] = 0; o += 3;
    for (let i = 0; i < s.length; i++) sst[o++] = s.charCodeAt(i);
  }
  rec(0x00FC, sst);
  rec(0x000A, new Uint8Array(0)); // EOF (globals)
  rec(0x0809, bofBody(0x0010)); // worksheet BOF
  // LABELSST: rw(2) col(2) ixfe(2) isst(4)
  const l1 = new Uint8Array(10);
  const lv1 = new DataView(l1.buffer);
  lv1.setUint16(0, 0, true); lv1.setUint16(2, 0, true); lv1.setUint32(6, 0, true);
  rec(0x00FD, l1);
  const l2 = new Uint8Array(10);
  const lv2 = new DataView(l2.buffer);
  lv2.setUint16(0, 0, true); lv2.setUint16(2, 1, true); lv2.setUint32(6, 1, true);
  rec(0x00FD, l2);
  // NUMBER: rw col ixfe double
  const num = new Uint8Array(14);
  const nv = new DataView(num.buffer);
  nv.setUint16(0, 1, true); nv.setUint16(2, 0, true); nv.setFloat64(6, 123.25, true);
  rec(0x0203, num);
  rec(0x000A, new Uint8Array(0)); // EOF
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const c of parts) { out.set(c, p); p += c.length; }
  return out;
}

// PowerPoint 97-2003 record stream with one TextBytesAtom and one TextCharsAtom.
function makePptStream() {
  const t1 = 'Legacy slide text';
  const a1 = new Uint8Array(8 + t1.length);
  const v1 = new DataView(a1.buffer);
  v1.setUint16(0, 0x0000, true);
  v1.setUint16(2, 0x0FA8, true);
  v1.setUint32(4, t1.length, true);
  for (let i = 0; i < t1.length; i++) a1[8 + i] = t1.charCodeAt(i);
  const t2 = 'Unicode note';
  const a2 = new Uint8Array(8 + t2.length * 2);
  const v2 = new DataView(a2.buffer);
  v2.setUint16(0, 0x0000, true);
  v2.setUint16(2, 0x0FA0, true);
  v2.setUint32(4, t2.length * 2, true);
  for (let i = 0; i < t2.length; i++) v2.setUint16(8 + i * 2, t2.charCodeAt(i), true);
  const out = new Uint8Array(a1.length + a2.length);
  out.set(a1, 0); out.set(a2, a1.length);
  return out;
}

// Word 97-2003 WordDocument stream with a FIB pointing at a cp1252 text window.
function makeDocStream() {
  const text = 'This is rescued Word ninety-seven text.\rSecond paragraph of the legacy document.';
  const fcMin = 512;
  const ws = new Uint8Array(fcMin + text.length + 64);
  const v = new DataView(ws.buffer);
  v.setUint16(0, 0xA5EC, true);
  v.setUint32(24, fcMin, true);
  v.setUint32(28, fcMin + text.length, true);
  for (let i = 0; i < text.length; i++) ws[fcMin + i] = text.charCodeAt(i);
  return ws;
}

const RTF = '{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Hello \\b bold\\b0  rtf world.\\par Second rtf line with caf\\\'e9.\\par}';

// ------------------------------------------------------------------ tests ---

const silent = { info() {}, ok() {}, warn() {}, err() {} };

function auto(bytes, fileName) {
  return SOD.extractAuto(bytes, { fileName, log: silent });
}
const textOf = (r) => r.items.map((i) => i.text).join('\n');

console.log('== DOCX ==');
{
  const buf = await makeZip(DOCX_FILES);
  const r = auto(buf, 'sample.docx');
  check('format detected', r.format === 'docx', r.format);
  check('paragraph text extracted', textOf(r).includes('Hello docx world'));
  check('multi-run paragraph joined', textOf(r).includes('Second paragraph with two runs & an entity'));
  check('header text included', textOf(r).includes('The header text'));

  // Corrupt: chop off the central directory + EOCD entirely.
  const cut = buf.slice(0, buf.length - 200);
  const rc = auto(cut, 'sample.docx');
  check('corrupt (no central dir) still detected', rc.format === 'docx', rc.format);
  check('corrupt still yields text', textOf(rc).includes('Hello docx world'));
  check('corrupt used header scan', /header scan/.test(rc.strategy), rc.strategy);
}

console.log('== XLSX ==');
{
  const buf = await makeZip(XLSX_FILES);
  const r = auto(buf, 'книга.xlsx');
  check('format detected', r.format === 'xlsx', r.format);
  check('one CSV per sheet', r.items.length === 1 && r.items[0].kind === 'csv', JSON.stringify(r.items.map(i => i.name)));
  check('sheet named from workbook.xml', r.items[0].name.includes('Budget'), r.items[0].name);
  const csv = r.items[0].text;
  check('shared strings resolved', csv.includes('Item'));
  check('csv quoting applied', csv.includes('"Amount, ""quoted"""'), csv);
  check('inline string cell', csv.includes('Widgets'));
  check('numeric cell kept', csv.includes('42.5'));

  const cut = buf.slice(0, buf.length - 150);
  const rc = auto(cut, 'book.xlsx');
  check('corrupt xlsx still yields sheet CSV', rc.items.some(i => i.text.includes('Widgets')), rc.strategy);
}

console.log('== PPTX ==');
{
  const buf = await makeZip(PPTX_FILES);
  const r = auto(buf, 'deck.pptx');
  check('format detected', r.format === 'pptx', r.format);
  const t = textOf(r);
  check('slide 1 text', t.includes('Slide one title'));
  check('slide 2 text', t.includes('Slide two bullet'));
  check('slides in order', t.indexOf('Slide one title') < t.indexOf('Slide two bullet'));
}

console.log('== ODT / ODS ==');
{
  const odt = auto(await makeZip(ODT_FILES), 'letter.odt');
  check('odt detected', odt.format === 'odt', odt.format);
  check('odt heading + paragraph', textOf(odt).includes('ODT Heading') && textOf(odt).includes('An ODT paragraph'));
  check('odt tab preserved', textOf(odt).includes('a\ttab'));

  const ods = auto(await makeZip(ODS_FILES), 'sheet.ods');
  check('ods detected', ods.format === 'ods', ods.format);
  check('ods csv produced', ods.items.length === 1 && ods.items[0].kind === 'csv');
  check('ods cells', ods.items[0].text.includes('Bolts') && ods.items[0].text.includes('7'), ods.items[0].text);
}

console.log('== Legacy binary streams ==');
{
  const sheets = SOD.extractXlsStream(makeBiffStream());
  check('BIFF sheets parsed', Array.isArray(sheets) && sheets.length === 1, JSON.stringify(sheets && sheets.length));
  check('BIFF sheet name', sheets[0].name === 'Legacy', sheets[0].name);
  check('BIFF SST strings placed', sheets[0].csv.includes('Alpha') && sheets[0].csv.includes('Beta cell'), sheets[0].csv);
  check('BIFF number decoded', sheets[0].csv.includes('123.25'), sheets[0].csv);

  const ppt = SOD.extractPptStream(makePptStream());
  check('PPT text atoms found', Array.isArray(ppt) && ppt.length === 2, JSON.stringify(ppt));
  check('PPT bytes atom', ppt[0] === 'Legacy slide text', ppt[0]);
  check('PPT chars atom', ppt[1] === 'Unicode note', ppt[1]);

  const doc = SOD.extractDocStream(makeDocStream());
  check('DOC text window recovered', !!doc && doc.includes('rescued Word ninety-seven text'), doc && doc.slice(0, 60));
  check('DOC \\r becomes newline', !!doc && doc.includes('text.\nSecond paragraph'));
}

console.log('== RTF ==');
{
  const r = auto(enc.encode(RTF), 'note.rtf');
  check('rtf detected', r.format === 'rtf', r.format);
  const t = textOf(r);
  check('rtf text', t.includes('Hello bold rtf world.'), JSON.stringify(t));
  check('rtf par break', t.includes('Second rtf line'));
  check("rtf \\'hh escape", t.includes('café'), JSON.stringify(t));
  check('rtf font table stripped', !t.includes('Arial'));
}

console.log('== Plain text / CSV / sweep ==');
{
  const r = auto(enc.encode('a,b,c\n1,2,3\n'), 'data.csv');
  check('csv passthrough', r.format === 'text' && r.items[0].kind === 'csv');
  check('csv content kept', r.items[0].text.includes('1,2,3'));

  // Unknown binary with embedded strings → sweep.
  const blob = new Uint8Array(600);
  const msg = 'buried readable sentence';
  for (let i = 0; i < msg.length; i++) blob[300 + i] = msg.charCodeAt(i);
  const rs = auto(blob, 'mystery.bin');
  check('sweep salvages strings', textOf(rs).includes(msg), textOf(rs));
}

console.log('== Zip-of-everything builder ==');
{
  const zip = SOD.buildZipStored({ 'a.txt': 'hello', 'b.csv': 'x,y' });
  const back = SOD.listZipEntries(zip, silent);
  const names = Object.keys(back.entries).sort();
  check('round-trips through own reader', names.join(',') === 'a.txt,b.csv', names.join(','));
  check('entry bytes intact', new TextDecoder().decode(back.entries['a.txt']) === 'hello');
}

console.log('');
console.log(passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
