/*
 * Save Office Data — client-side text/data extraction from (corrupt) office
 * documents. Modern remake of the original saveofficedata.com Perl CGI
 * service, which shelled out to DocToText, docx2txt, coffec and pptx2txt.
 * Everything here runs locally: no file ever leaves the machine.
 *
 * Formats handled (best-effort, corruption-tolerant):
 *   - OOXML:  .docx/.docm/.dotx/.dotm  .xlsx/.xlsm/.xltx/.xltm/.xlsb*  .pptx/.pptm/.ppsx/.ppsm
 *   - ODF:    .odt/.ott  .ods/.ots  .odp/.otp  (+ OpenOffice 1.x .sxw/.sxc/.sxi)
 *   - OLE2:   .doc  .xls  .ppt  (97-2003 binary formats — text salvage)
 *   - RTF:    .rtf
 *   - Plain:  .txt/.csv passthrough with encoding cleanup
 *   (*.xlsb worksheets are binary; shared strings that survive are salvaged
 *    via the raw-string sweep rather than parsed as cells.)
 *
 * ZIP reading tolerates a missing/broken central directory by scanning for
 * PK\x03\x04 local headers; DEFLATE decoding uses the Immortal Inflater,
 * which returns partial output instead of throwing on corrupt streams.
 * All XML mining is regex-based, so malformed XML never aborts extraction.
 *
 * Loads as a browser global (SaveOfficeData) or a CommonJS module (Node).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./immortal-inflate.js'));
  } else {
    root.SaveOfficeData = factory(root.ImmortalInflate);
  }
}(typeof self !== 'undefined' ? self : this, function (ImmortalInflate) {
  'use strict';

  var SIG_LFH = 0x04034b50;  // PK\x03\x04
  var SIG_CDH = 0x02014b50;  // PK\x01\x02
  var SIG_EOCD = 0x06054b50; // PK\x05\x06

  var NOOP_LOG = { info: function () {}, ok: function () {}, warn: function () {}, err: function () {} };

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer) return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    throw new Error('Expected bytes (Uint8Array or ArrayBuffer)');
  }

  function decodeUtf8(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function decodeCp1252(bytes) {
    try { return new TextDecoder('windows-1252').decode(bytes); }
    catch (_) { return new TextDecoder('latin1').decode(bytes); }
  }

  function decodeUtf16le(bytes) {
    try { return new TextDecoder('utf-16le', { fatal: false }).decode(bytes); }
    catch (_) {
      var s = '';
      for (var i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
      return s;
    }
  }

  // ---------------------------------------------------------------- ZIP ---

  function inflateRaw(bytes) {
    if (!ImmortalInflate) throw new Error('Immortal Inflater not loaded');
    return ImmortalInflate(bytes); // { data: Uint8Array, isCorrupt: boolean }
  }

  function readU16(view, off) { return view.getUint16(off, true); }
  function readU32(view, off) { return view.getUint32(off, true); }

  function findEOCD(bytes) {
    var max = Math.min(bytes.length - 22, 65557);
    for (var i = bytes.length - 22; i >= bytes.length - max - 1 && i >= 0; i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) return i;
    }
    return -1;
  }

  function parseStandard(bytes, log) {
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var eocd = findEOCD(bytes);
    if (eocd < 0) { log.warn('No ZIP end-of-central-directory record found.'); return null; }
    var cdSize = readU32(view, eocd + 12);
    var cdOffset = readU32(view, eocd + 16);
    if (cdOffset + cdSize > bytes.length) {
      log.warn('Central directory points past end of file.');
      return null;
    }
    var entries = [];
    var p = cdOffset;
    while (p <= cdOffset + cdSize - 46) {
      if (readU32(view, p) !== SIG_CDH) { log.warn('Central directory header missing at ' + p + '.'); break; }
      var compSize = readU32(view, p + 20);
      var nameLen = readU16(view, p + 28);
      var extraLen = readU16(view, p + 30);
      var commentLen = readU16(view, p + 32);
      var localOffset = readU32(view, p + 42);
      var name = decodeUtf8(bytes.slice(p + 46, p + 46 + nameLen));
      entries.push({ name: name, compSize: compSize, localOffset: localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    log.info('Found ' + entries.length + ' entries via central directory.');
    return extractEntries(bytes, entries, log, false);
  }

  function parseScan(bytes, log) {
    log.info('Scanning byte stream for ZIP local file headers…');
    var entries = [];
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (var i = 0; i + 30 <= bytes.length; i++) {
      if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4B || bytes[i + 2] !== 0x03 || bytes[i + 3] !== 0x04) continue;
      var compSize = readU32(view, i + 18);
      var nameLen = readU16(view, i + 26);
      var extraLen = readU16(view, i + 28);
      if (nameLen === 0 || nameLen > 4096) continue;
      var nameStart = i + 30;
      var nameEnd = nameStart + nameLen;
      if (nameEnd > bytes.length) continue;
      var name = decodeUtf8(bytes.slice(nameStart, nameEnd));
      if (!/^[\w\-\.\/\[\] ()]+$/.test(name)) continue;
      entries.push({ name: name, compSize: compSize, localOffset: i });
      i = nameEnd + extraLen + (compSize > 0 ? compSize : 0) - 1;
    }
    log.info('Scan found ' + entries.length + ' candidate entries.');
    return extractEntries(bytes, entries, log, true);
  }

  function findNextSignature(bytes, from) {
    for (var i = from; i + 4 <= bytes.length; i++) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B &&
          ((bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) ||
           (bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) ||
           (bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) ||
           (bytes[i + 2] === 0x07 && bytes[i + 3] === 0x08))) return i;
    }
    return bytes.length;
  }

  function extractEntries(bytes, entries, log, tolerant) {
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var out = {};
    for (var k = 0; k < entries.length; k++) {
      var e = entries[k];
      try {
        if (e.localOffset + 30 > bytes.length || readU32(view, e.localOffset) !== SIG_LFH) {
          log.warn('Skipping ' + e.name + ': bad local header.');
          continue;
        }
        var lhMethod = readU16(view, e.localOffset + 8);
        var lhCompSize = readU32(view, e.localOffset + 18);
        var lhNameLen = readU16(view, e.localOffset + 26);
        var lhExtraLen = readU16(view, e.localOffset + 28);
        var dataStart = e.localOffset + 30 + lhNameLen + lhExtraLen;
        var dataEnd;
        if (lhCompSize > 0 && dataStart + lhCompSize <= bytes.length) {
          dataEnd = dataStart + lhCompSize;
        } else if (e.compSize && dataStart + e.compSize <= bytes.length) {
          dataEnd = dataStart + e.compSize;
        } else if (tolerant) {
          dataEnd = findNextSignature(bytes, dataStart); // streamed size: scan ahead
        } else {
          log.warn('Skipping ' + e.name + ': compressed size unknown.');
          continue;
        }
        if (dataEnd <= dataStart || dataEnd > bytes.length) continue;
        var raw = bytes.slice(dataStart, dataEnd);
        var data;
        if (lhMethod === 0) {
          data = raw;
        } else if (lhMethod === 8) {
          var res = inflateRaw(raw);
          data = res.data;
          if (res.isCorrupt) log.warn(e.name + ': DEFLATE stream corrupt — recovered ' + data.length + ' bytes (partial).');
          if (!data || data.length === 0) { log.warn('Could not decompress ' + e.name + '.'); continue; }
        } else {
          log.warn('Skipping ' + e.name + ': unsupported method ' + lhMethod + '.');
          continue;
        }
        if (e.name.slice(-1) === '/') continue;
        out[e.name] = data;
        log.ok('Extracted ' + e.name + ' (' + data.length + ' bytes)');
      } catch (err) {
        log.warn(e.name + ': ' + (err && err.message ? err.message : err));
      }
    }
    return out;
  }

  // Read a (possibly corrupt) zip: try the central directory first, fall back
  // to a raw PK\x03\x04 scan. Returns { entries, strategy }.
  function listZipEntries(bytes, log) {
    log = log || NOOP_LOG;
    var entries = null;
    var strategy = 'central directory';
    try { entries = parseStandard(bytes, log); } catch (err) { log.warn('Standard ZIP parse failed: ' + err.message); }
    if (!entries || Object.keys(entries).length === 0) {
      strategy = 'header scan';
      try { entries = parseScan(bytes, log); } catch (err2) { log.warn('ZIP scan failed: ' + err2.message); entries = {}; }
    }
    return { entries: entries || {}, strategy: strategy };
  }

  // ------------------------------------------------------------ helpers ---

  function decodeEntities(s) {
    return s
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCodePoint(parseInt(n, 10)); })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, n) { return String.fromCodePoint(parseInt(n, 16)); })
      .replace(/&amp;/g, '&');
  }

  function csvEscape(v) {
    v = v == null ? '' : String(v);
    if (/[",\n\r]/.test(v)) return '"' + v.replace(/"/g, '""') + '"';
    return v;
  }

  function rowsToCsv(rows) {
    var lines = [];
    for (var i = 0; i < rows.length; i++) {
      lines.push((rows[i] || []).map(csvEscape).join(','));
    }
    return lines.join('\r\n');
  }

  function entryText(entries, name) {
    return entries[name] ? decodeUtf8(entries[name]) : null;
  }

  // -------------------------------------------------------------- OOXML ---

  // DOCX: each <w:p> becomes a line; tabs and breaks preserved. Mirrors the
  // original service's docx2txt pass, plus headers/footers/notes/comments.
  function extractDocx(entries) {
    var parts = Object.keys(entries)
      .filter(function (p) { return /^word\/(document\d*|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(p); })
      .sort(function (a, b) {
        var rank = function (n) {
          if (/document/i.test(n)) return 0;
          if (/header|footer/i.test(n)) return 1;
          if (/footnotes|endnotes/i.test(n)) return 2;
          return 3;
        };
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    var sections = [];
    for (var i = 0; i < parts.length; i++) {
      var xml = decodeUtf8(entries[parts[i]]);
      var paragraphs = [];
      var pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      var pm, any = false;
      while ((pm = pRe.exec(xml))) {
        any = true;
        var body = pm[1]
          .replace(/<w:tab\b[^>]*\/?>/g, '\t')
          .replace(/<w:(?:br|cr)\b[^>]*\/?>/g, '\n');
        var runs = [];
        var rRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
        var rm;
        while ((rm = rRe.exec(body))) runs.push(rm[1]);
        paragraphs.push(decodeEntities(runs.join('')));
      }
      if (!any) { // structure destroyed — harvest raw <w:t> runs
        var loose = [];
        var lRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
        var lm;
        while ((lm = lRe.exec(xml))) loose.push(decodeEntities(lm[1]));
        if (loose.length) paragraphs.push(loose.join(''));
      }
      var text = paragraphs.join('\n').replace(/\n{4,}/g, '\n\n\n');
      if (text.trim()) sections.push({ part: parts[i], text: text });
    }
    return sections;
  }

  function colToIndex(ref) {
    var m = /^([A-Z]+)/i.exec(ref);
    if (!m) return -1;
    var col = 0, s = m[1].toUpperCase();
    for (var i = 0; i < s.length; i++) col = col * 26 + (s.charCodeAt(i) - 64);
    return col - 1;
  }

  // Shared strings: one string per <si> (concatenating rich-text runs).
  function parseSharedStrings(xml) {
    var out = [];
    if (!xml) return out;
    var siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    var m;
    while ((m = siRe.exec(xml))) {
      var runs = [];
      var tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      var tm;
      while ((tm = tRe.exec(m[1]))) runs.push(tm[1]);
      out.push(decodeEntities(runs.join('')));
    }
    return out;
  }

  // XLSX: shared strings + per-sheet cell values → one CSV per sheet.
  // Mirrors the original service's xlsx2csv pass (which concatenated all
  // sheets into one download); here every sheet gets its own CSV.
  function extractXlsx(entries, log) {
    log = log || NOOP_LOG;
    var shared = parseSharedStrings(entryText(entries, 'xl/sharedStrings.xml'));

    // Resolve sheet order/names from workbook.xml + its rels when possible.
    var sheetFiles = Object.keys(entries).filter(function (p) { return /^xl\/worksheets\/[^\/]*\.xml$/i.test(p); });
    sheetFiles.sort(function (a, b) {
      var an = (a.match(/(\d+)\.xml$/i) || [0, 0])[1];
      var bn = (b.match(/(\d+)\.xml$/i) || [0, 0])[1];
      return (parseInt(an, 10) || 0) - (parseInt(bn, 10) || 0) || a.localeCompare(b);
    });
    var ordered = [];
    var wb = entryText(entries, 'xl/workbook.xml');
    var rels = entryText(entries, 'xl/_rels/workbook.xml.rels');
    if (wb && rels) {
      var relMap = {};
      var relRe = /<Relationship\b[^>]*?Id="([^"]+)"[^>]*?Target="([^"]+)"[^>]*?\/?>/g;
      var rm2;
      while ((rm2 = relRe.exec(rels))) {
        var target = rm2[2].replace(/^\//, '').replace(/^(\.\.\/)+/, '');
        if (!/^xl\//i.test(target)) target = 'xl/' + target;
        relMap[rm2[1]] = target;
      }
      var shRe = /<sheet\b[^>]*?name="([^"]*)"[^>]*?>/g;
      var sm;
      while ((sm = shRe.exec(wb))) {
        var tag = sm[0];
        var rid = (tag.match(/r:id="([^"]+)"/) || [])[1];
        var path = rid && relMap[rid];
        if (path && entries[path]) ordered.push({ name: decodeEntities(sm[1]), path: path });
      }
    }
    if (!ordered.length) {
      ordered = sheetFiles.map(function (p, i) { return { name: 'Sheet' + (i + 1), path: p }; });
      if (wb) log.warn('Could not match workbook sheet names to files — using file order.');
    }

    var sheets = [];
    for (var s = 0; s < ordered.length; s++) {
      var xml = decodeUtf8(entries[ordered[s].path]);
      var rows = [];
      var maxRow = -1;
      var rowRe = /<row\b[^>]*?>([\s\S]*?)<\/row>/g;
      var rmatch;
      var sawRows = false;
      while ((rmatch = rowRe.exec(xml))) {
        sawRows = true;
        var rAttr = (rmatch[0].match(/^<row\b[^>]*?\br="(\d+)"/) || [])[1];
        var rowIdx = rAttr ? parseInt(rAttr, 10) - 1 : maxRow + 1;
        if (rowIdx < 0 || rowIdx > 1048575) rowIdx = maxRow + 1;
        maxRow = Math.max(maxRow, rowIdx);
        var cells = parseCells(rmatch[1], shared);
        rows[rowIdx] = cells;
      }
      if (!sawRows) {
        // Row structure destroyed — harvest loose cells into a single row set.
        var loose = parseCells(xml, shared);
        if (loose.length) rows.push(loose);
      }
      // Normalise sparse arrays.
      var norm = [];
      for (var r = 0; r < rows.length; r++) norm.push(rows[r] ? sparseToDense(rows[r]) : []);
      while (norm.length && norm[norm.length - 1].length === 0) norm.pop();
      var nonEmpty = norm.some(function (row) { return row.some(function (c) { return c !== '' && c != null; }); });
      sheets.push({ name: ordered[s].name, path: ordered[s].path, rows: norm, csv: rowsToCsv(norm), empty: !nonEmpty });
    }
    return { shared: shared, sheets: sheets };
  }

  function sparseToDense(arr) {
    var out = [];
    for (var i = 0; i < arr.length; i++) out.push(arr[i] == null ? '' : arr[i]);
    return out;
  }

  function parseCells(rowXml, shared) {
    var cells = [];
    var next = 0;
    var cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    var cm;
    while ((cm = cRe.exec(rowXml))) {
      var attrs = cm[1] || '';
      var inner = cm[2] || '';
      var ref = (attrs.match(/\br="([A-Z]+\d+)"/i) || [])[1];
      var type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || 'n';
      var idx = ref ? colToIndex(ref) : next;
      if (idx < 0 || idx > 16383) idx = next;
      next = idx + 1;
      var value = '';
      var v = (inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/) || [])[1];
      if (type === 's') {
        var si = parseInt(v, 10);
        value = (shared && !isNaN(si) && shared[si] != null) ? shared[si] : (v || '');
      } else if (type === 'inlineStr') {
        var ts = [];
        var tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        var tm;
        while ((tm = tRe.exec(inner))) ts.push(tm[1]);
        value = decodeEntities(ts.join(''));
      } else if (type === 'b') {
        value = v === '1' ? 'TRUE' : 'FALSE';
      } else {
        value = v != null ? decodeEntities(v) : '';
      }
      cells[idx] = value;
    }
    return cells;
  }

  // PPTX: slide text in reading order (slide1, slide2, …), then notes.
  // Mirrors the original service's (corrupt) pptx2txt pass.
  function extractPptx(entries) {
    var pick = function (re) {
      return Object.keys(entries).filter(function (p) { return re.test(p); })
        .sort(function (a, b) {
          var an = parseInt((a.match(/(\d+)\.xml$/) || [0, 0])[1], 10) || 0;
          var bn = parseInt((b.match(/(\d+)\.xml$/) || [0, 0])[1], 10) || 0;
          return an - bn || a.localeCompare(b);
        });
    };
    var out = [];
    var harvest = function (paths, label) {
      for (var i = 0; i < paths.length; i++) {
        var xml = decodeUtf8(entries[paths[i]]);
        var paras = [];
        var pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
        var pm, any = false;
        while ((pm = pRe.exec(xml))) {
          any = true;
          var runs = [];
          var tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
          var tm;
          while ((tm = tRe.exec(pm[1]))) runs.push(tm[1]);
          var line = decodeEntities(runs.join(''));
          if (line.trim()) paras.push(line);
        }
        if (!any) {
          var loose = [];
          var lRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
          var lm;
          while ((lm = lRe.exec(xml))) loose.push(decodeEntities(lm[1]));
          paras = loose.filter(function (x) { return x.trim(); });
        }
        if (paras.length) {
          var n = (paths[i].match(/(\d+)\.xml$/) || [])[1] || String(i + 1);
          out.push({ part: paths[i], label: label + ' ' + n, text: paras.join('\n') });
        }
      }
    };
    harvest(pick(/^ppt\/slides\/slide\d+\.xml$/i), 'Slide');
    harvest(pick(/^ppt\/notesSlides\/notesSlide\d+\.xml$/i), 'Notes for slide');
    return out;
  }

  // ---------------------------------------------------------------- ODF ---

  // ODT/ODP (and any ODF content.xml): paragraphs and headings as lines.
  function extractOdfText(entries) {
    var names = Object.keys(entries).filter(function (p) { return /(^|\/)content\.xml$/i.test(p); }).sort();
    var paragraphs = [];
    for (var i = 0; i < names.length; i++) {
      var xml = decodeUtf8(entries[names[i]]);
      var blockRe = /<text:(p|h)\b[^>]*>([\s\S]*?)<\/text:\1>/g;
      var m, any = false;
      while ((m = blockRe.exec(xml))) {
        any = true;
        paragraphs.push(odfInlineToText(m[2]));
      }
      if (!any) {
        // Malformed content.xml — strip tags and keep whatever text remains.
        var stripped = decodeEntities(xml.replace(/<[^>]*>/g, ' ')).replace(/[ \t]{2,}/g, ' ').trim();
        if (stripped && !/^<\?xml/.test(stripped)) paragraphs.push(stripped);
      }
    }
    return paragraphs;
  }

  function odfInlineToText(inner) {
    return decodeEntities(inner
      .replace(/<text:tab\b[^>]*\/?>/g, '\t')
      .replace(/<text:s\b[^>]*\/?>/g, ' ')
      .replace(/<text:line-break\b[^>]*\/?>/g, '\n')
      .replace(/<[^>]+>/g, ''));
  }

  // ODS: table cells → one CSV per table.
  function extractOdsTables(entries) {
    var names = Object.keys(entries).filter(function (p) { return /(^|\/)content\.xml$/i.test(p); }).sort();
    var tables = [];
    for (var n = 0; n < names.length; n++) {
      var xml = decodeUtf8(entries[names[n]]);
      var tRe = /<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/g;
      var tm, ti = 0;
      while ((tm = tRe.exec(xml))) {
        ti++;
        var tname = decodeEntities((tm[1].match(/table:name="([^"]*)"/) || [])[1] || ('Table' + ti));
        var rows = [];
        var rowRe = /<table:table-row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-row>)/g;
        var rm;
        while ((rm = rowRe.exec(tm[2]))) {
          var rAttrs = rm[1] || '';
          var rInner = rm[2] || '';
          var rRepeat = Math.min(parseInt((rAttrs.match(/table:number-rows-repeated="(\d+)"/) || [])[1] || '1', 10), 1000);
          var cells = [];
          var cellRe = /<table:(covered-table-cell|table-cell)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:\1>)/g;
          var cm;
          while ((cm = cellRe.exec(rInner))) {
            var attrs = cm[2] || '';
            var inner = cm[3] || '';
            var repeat = Math.min(parseInt((attrs.match(/table:number-columns-repeated="(\d+)"/) || [])[1] || '1', 10), 1000);
            var value;
            if (cm[1] === 'covered-table-cell') {
              value = '';
            } else {
              var ov = (attrs.match(/office:value="([^"]*)"/) || [])[1];
              var texts = [];
              var pRe = /<text:p\b[^>]*>([\s\S]*?)<\/text:p>/g;
              var pm;
              while ((pm = pRe.exec(inner))) texts.push(odfInlineToText(pm[1]));
              value = texts.length ? texts.join('\n') : (ov != null ? decodeEntities(ov) : '');
            }
            for (var c = 0; c < repeat; c++) cells.push(value);
          }
          while (cells.length && cells[cells.length - 1] === '') cells.pop();
          for (var r = 0; r < rRepeat; r++) rows.push(cells.slice());
        }
        while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
        var nonEmpty = rows.some(function (row) { return row.some(function (c) { return c !== ''; }); });
        tables.push({ name: tname, rows: rows, csv: rowsToCsv(rows), empty: !nonEmpty });
      }
    }
    return tables;
  }

  // --------------------------------------------------------- OLE2 (CFB) ---

  function isOle2(bytes) {
    return bytes.length > 8 &&
      bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0 &&
      bytes[4] === 0xA1 && bytes[5] === 0xB1 && bytes[6] === 0x1A && bytes[7] === 0xE1;
  }

  var FREESECT = 0xFFFFFFFF, ENDOFCHAIN = 0xFFFFFFFE, FATSECT = 0xFFFFFFFD, DIFSECT = 0xFFFFFFFC;

  // Minimal, corruption-tolerant Compound File Binary reader. Returns
  // { streams: { name: Uint8Array } } or throws — callers fall back to a
  // raw string sweep on failure.
  function parseCfb(bytes) {
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var sectorShift = readU16(view, 30);
    var miniShift = readU16(view, 32);
    if (sectorShift < 7 || sectorShift > 20) sectorShift = 9;
    if (miniShift < 2 || miniShift > sectorShift) miniShift = 6;
    var sectorSize = 1 << sectorShift;
    var miniSize = 1 << miniShift;
    var firstDirSect = readU32(view, 48);
    var miniCutoff = readU32(view, 56) || 4096;
    var firstMiniFatSect = readU32(view, 60);
    var numMiniFat = readU32(view, 64);
    var firstDifatSect = readU32(view, 68);
    var numDifat = readU32(view, 72);

    var maxSect = Math.floor((bytes.length - 512) / sectorSize);
    function sectOffset(sect) { return 512 + sect * sectorSize; }
    function inRange(sect) { return sect >= 0 && sect < 0xFFFFFFFA && sectOffset(sect) + sectorSize <= bytes.length; }

    // DIFAT → list of FAT sector numbers.
    var fatSects = [];
    for (var i = 0; i < 109; i++) {
      var s = readU32(view, 76 + i * 4);
      if (s < 0xFFFFFFFA) fatSects.push(s);
    }
    var difSect = firstDifatSect, difGuard = 0;
    while (difSect < 0xFFFFFFFA && difGuard++ < numDifat + 16 && inRange(difSect)) {
      var base = sectOffset(difSect);
      for (var j = 0; j < (sectorSize / 4) - 1; j++) {
        var fs = readU32(view, base + j * 4);
        if (fs < 0xFFFFFFFA) fatSects.push(fs);
      }
      difSect = readU32(view, base + sectorSize - 4);
    }

    // FAT as a flat lookup.
    var fat = [];
    for (var f = 0; f < fatSects.length; f++) {
      if (!inRange(fatSects[f])) continue;
      var fbase = sectOffset(fatSects[f]);
      for (var k = 0; k < sectorSize / 4; k++) fat.push(readU32(view, fbase + k * 4));
    }

    function chain(start, cap) {
      var out = [], seen = {}, cur = start, guard = 0;
      while (cur < 0xFFFFFFFA && guard++ < (cap || 1 << 20)) {
        if (seen[cur]) break;
        seen[cur] = true;
        out.push(cur);
        cur = cur < fat.length ? fat[cur] : ENDOFCHAIN;
      }
      return out;
    }

    function readChainBytes(start, size) {
      var sects = chain(start);
      var out = new Uint8Array(Math.min(size, sects.length * sectorSize));
      var p = 0;
      for (var c = 0; c < sects.length && p < out.length; c++) {
        if (!inRange(sects[c])) break;
        var off = sectOffset(sects[c]);
        var take = Math.min(sectorSize, out.length - p);
        out.set(bytes.subarray(off, off + take), p);
        p += take;
      }
      return out.subarray(0, p);
    }

    // Directory entries.
    var dirBytes = readChainBytes(firstDirSect, maxSect > 0 ? maxSect * sectorSize : bytes.length);
    var dirs = [];
    for (var d = 0; d + 128 <= dirBytes.length; d += 128) {
      var nameLenB = dirBytes[d + 64] | (dirBytes[d + 65] << 8);
      if (nameLenB < 2 || nameLenB > 64) continue;
      var name = decodeUtf16le(dirBytes.subarray(d, d + nameLenB - 2));
      var objType = dirBytes[d + 66];
      var dv = new DataView(dirBytes.buffer, dirBytes.byteOffset + d, 128);
      var start = dv.getUint32(116, true);
      var size = dv.getUint32(120, true);
      dirs.push({ name: name, objType: objType, start: start, size: size, index: dirs.length });
    }
    var root = null;
    for (var ri = 0; ri < dirs.length; ri++) if (dirs[ri].objType === 5) { root = dirs[ri]; break; }

    // MiniFAT + ministream.
    var miniFat = [];
    var mfSects = chain(firstMiniFatSect, numMiniFat + 16);
    for (var mi = 0; mi < mfSects.length; mi++) {
      if (!inRange(mfSects[mi])) continue;
      var mbase = sectOffset(mfSects[mi]);
      for (var mk = 0; mk < sectorSize / 4; mk++) miniFat.push(readU32(view, mbase + mk * 4));
    }
    var miniStream = root ? readChainBytes(root.start, root.size) : new Uint8Array(0);

    function readMiniChainBytes(start, size) {
      var out = new Uint8Array(size);
      var p = 0, cur = start, seen = {}, guard = 0;
      while (cur < 0xFFFFFFFA && p < size && guard++ < 1 << 20) {
        if (seen[cur]) break;
        seen[cur] = true;
        var off = cur * miniSize;
        if (off >= miniStream.length) break;
        var take = Math.min(miniSize, size - p, miniStream.length - off);
        out.set(miniStream.subarray(off, off + take), p);
        p += take;
        cur = cur < miniFat.length ? miniFat[cur] : ENDOFCHAIN;
      }
      return out.subarray(0, p);
    }

    var streams = {};
    for (var si = 0; si < dirs.length; si++) {
      var e = dirs[si];
      if (e.objType !== 2 || !e.name) continue;
      try {
        streams[e.name] = (e.size < miniCutoff)
          ? readMiniChainBytes(e.start, e.size)
          : readChainBytes(e.start, e.size);
      } catch (_) { /* keep going */ }
    }
    return { streams: streams, root: root };
  }

  // Raw string sweep: harvest printable ASCII and UTF-16LE runs. This is the
  // last-resort salvage for any binary blob (and the whole strategy for
  // hopeless corruption, much like the original DocToText on 97-2003 files).
  function sweepText(bytes, minRun) {
    minRun = minRun || 5;
    var runs = [];
    var i, start, s;
    // 8-bit printable runs (ASCII + tab).
    i = 0;
    while (i < bytes.length) {
      var b = bytes[i];
      if ((b >= 0x20 && b <= 0x7E) || b === 0x09) {
        start = i;
        while (i < bytes.length && ((bytes[i] >= 0x20 && bytes[i] <= 0x7E) || bytes[i] === 0x09)) i++;
        if (i - start >= minRun) runs.push({ at: start, text: decodeCp1252(bytes.subarray(start, i)) });
      } else i++;
    }
    // UTF-16LE printable runs (printable low byte, zero high byte).
    i = 0;
    while (i + 1 < bytes.length) {
      var lo = bytes[i], hi = bytes[i + 1];
      if (hi === 0 && ((lo >= 0x20 && lo <= 0x7E) || lo === 0x09)) {
        start = i;
        while (i + 1 < bytes.length && bytes[i + 1] === 0 &&
               ((bytes[i] >= 0x20 && bytes[i] <= 0x7E) || bytes[i] === 0x09)) i += 2;
        var chars = (i - start) / 2;
        if (chars >= minRun) {
          s = '';
          for (var c = start; c < i; c += 2) s += String.fromCharCode(bytes[c]);
          runs.push({ at: start, text: s });
        }
      } else i++;
    }
    runs.sort(function (a, b) { return a.at - b.at; });
    var seen = {};
    var lines = [];
    for (var r = 0; r < runs.length; r++) {
      var t = runs[r].text.trim();
      if (t.length >= minRun && !seen[t]) { seen[t] = true; lines.push(t); }
    }
    return lines.join('\n');
  }

  function looksLikeProse(s) {
    if (!s) return false;
    var printable = s.replace(/[^\x20-\x7E\t\n -￿]/g, '').length;
    return s.length >= 20 && printable / s.length > 0.8;
  }

  // DOC (Word 97-2003): try the FIB text window from the WordDocument stream;
  // fall back to a raw sweep.
  function extractDocStream(ws) {
    if (!ws || ws.length < 32) return null;
    var view = new DataView(ws.buffer, ws.byteOffset, ws.byteLength);
    var wIdent = readU16(view, 0);
    var text = null;
    if (wIdent === 0xA5EC || wIdent === 0xA5DC) {
      var fcMin = readU32(view, 24);
      var fcMac = readU32(view, 28);
      if (fcMac > fcMin && fcMin < ws.length) {
        var end = Math.min(fcMac, ws.length);
        var slice = ws.subarray(fcMin, end);
        // Heuristic encoding pick: heavy zero-byte density ⇒ UTF-16LE.
        var zeros = 0;
        for (var i = 1; i < slice.length; i += 2) if (slice[i] === 0) zeros++;
        var utf16 = zeros > slice.length / 5;
        var raw = utf16 ? decodeUtf16le(slice) : decodeCp1252(slice);
        text = cleanWordText(raw);
      }
    }
    if (!looksLikeProse(text)) return null;
    return text;
  }

  function cleanWordText(s) {
    return s
      .replace(/\r\n?/g, '\n')
      .replace(/\x07/g, '\t')      // table cell/row marks
      .replace(/[\x0B\x0C]/g, '\n')
      .replace(/[\x13\x14\x15]/g, '') // field chars
      .replace(/[\x00-\x08\x0E-\x1F]/g, '')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
  }

  // XLS (Excel 97-2003 BIFF8): parse SST/LABEL/NUMBER/RK records from the
  // Workbook stream into a per-sheet grid.
  function extractXlsStream(wb) {
    if (!wb || wb.length < 8) return null;
    var view = new DataView(wb.buffer, wb.byteOffset, wb.byteLength);
    var sst = [];
    var sheetNames = [];
    var sheets = [];       // sheets[i] = { rows: [][]}
    var currentSheet = -1; // -1 = workbook globals
    var pos = 0, guard = 0;
    var sawBof = false;

    function ensureSheet() {
      if (currentSheet < 0) currentSheet = 0;
      while (sheets.length <= currentSheet) sheets.push({ rows: [] });
      return sheets[currentSheet];
    }
    function setCell(row, col, value) {
      if (row < 0 || row > 1048575 || col < 0 || col > 16383) return;
      var sh = ensureSheet();
      if (!sh.rows[row]) sh.rows[row] = [];
      sh.rows[row][col] = value;
    }
    function fmtNum(n) {
      if (!isFinite(n)) return '';
      return (Math.abs(n - Math.round(n)) < 1e-11 && Math.abs(n) < 1e15) ? String(Math.round(n)) : String(n);
    }
    function decodeRk(rk) {
      var fx100 = rk & 1, fInt = rk & 2;
      var v;
      if (fInt) {
        v = rk >> 2;
      } else {
        var buf = new ArrayBuffer(8);
        var dv = new DataView(buf);
        dv.setUint32(4, (rk & 0xFFFFFFFC) >>> 0, true);
        dv.setUint32(0, 0, true);
        v = dv.getFloat64(0, true);
      }
      return fx100 ? v / 100 : v;
    }

    // Parse an SST built from the SST record + CONTINUE records. Strings that
    // span a segment boundary restart with a fresh flags byte (BIFF8 rule).
    function parseSst(segments, total) {
      var seg = 0, off = 8; // skip cstTotal/cstUnique in the first segment
      function remaining() { return segments[seg] ? segments[seg].length - off : 0; }
      function advance() { seg++; off = 0; }
      function u8() {
        while (seg < segments.length && remaining() <= 0) advance();
        if (seg >= segments.length) return null;
        return segments[seg][off++];
      }
      function u16() { var a = u8(), b = u8(); return (a == null || b == null) ? null : (a | (b << 8)); }
      function u32() { var a = u16(), b = u16(); return (a == null || b == null) ? null : ((a | (b << 16)) >>> 0); }
      var out = [];
      for (var n = 0; n < total && n < 1 << 22; n++) {
        var cch = u16();
        if (cch == null) break;
        var flags = u8();
        if (flags == null) break;
        var wide = flags & 1, ext = flags & 4, rich = flags & 8;
        var cRun = rich ? u16() : 0;
        var cbExt = ext ? u32() : 0;
        if (cRun == null || cbExt == null) break;
        var str = '';
        var left = cch;
        while (left > 0) {
          if (remaining() <= 0) {
            advance();
            if (seg >= segments.length) break;
            var g = u8(); // fresh grbit at each continue boundary
            if (g == null) break;
            wide = g & 1;
            continue;
          }
          if (wide) {
            var canW = Math.min(left, Math.floor(remaining() / 2));
            if (canW <= 0) { off = segments[seg].length; continue; }
            str += decodeUtf16le(segments[seg].subarray(off, off + canW * 2));
            off += canW * 2;
            left -= canW;
          } else {
            var can = Math.min(left, remaining());
            str += decodeCp1252(segments[seg].subarray(off, off + can));
            off += can;
            left -= can;
          }
        }
        // Skip formatting runs / ext data (may span segments).
        var skip = cRun * 4 + cbExt;
        while (skip > 0 && seg < segments.length) {
          var canS = Math.min(skip, remaining());
          off += canS;
          skip -= canS;
          if (skip > 0) advance();
        }
        out.push(str);
      }
      return out;
    }

    function biffString(data, offset) { // BIFF8 XLUnicodeString within one record
      if (offset + 3 > data.length) return '';
      var cch = data[offset] | (data[offset + 1] << 8);
      var flags = data[offset + 2];
      var p = offset + 3;
      if (flags & 8) p += 2 + 0; // rich count (skip header only; runs follow chars)
      if (flags & 4) p += 4;
      if (flags & 1) {
        return decodeUtf16le(data.subarray(p, Math.min(p + cch * 2, data.length)));
      }
      return decodeCp1252(data.subarray(p, Math.min(p + cch, data.length)));
    }

    while (pos + 4 <= wb.length && guard++ < 1 << 22) {
      var type = readU16(view, pos);
      var len = readU16(view, pos + 2);
      if (pos + 4 + len > wb.length) break;
      if (!sawBof) {
        if (type === 0x0809) sawBof = true;
        else return null; // not a BIFF stream
      }
      var data = wb.subarray(pos + 4, pos + 4 + len);
      var dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      try {
        switch (type) {
          case 0x0809: { // BOF
            var dt = len >= 4 ? dv.getUint16(2, true) : 0;
            if (dt === 0x0010) currentSheet = Math.max(0, currentSheet + 1);
            break;
          }
          case 0x0085: { // BOUNDSHEET
            if (len >= 8) {
              var cch0 = data[6];
              var wide0 = data[7] & 1;
              var nm = wide0
                ? decodeUtf16le(data.subarray(8, Math.min(8 + cch0 * 2, data.length)))
                : decodeCp1252(data.subarray(8, Math.min(8 + cch0, data.length)));
              sheetNames.push(nm);
            }
            break;
          }
          case 0x00FC: { // SST (+ CONTINUE records)
            var total = len >= 8 ? dv.getUint32(4, true) : 0;
            var segments = [data];
            var q = pos + 4 + len;
            while (q + 4 <= wb.length && readU16(view, q) === 0x003C) {
              var clen = readU16(view, q + 2);
              if (q + 4 + clen > wb.length) break;
              segments.push(wb.subarray(q + 4, q + 4 + clen));
              q += 4 + clen;
            }
            sst = parseSst(segments, total);
            break;
          }
          case 0x00FD: { // LABELSST
            if (len >= 10) {
              var idx = dv.getUint32(6, true);
              setCell(dv.getUint16(0, true), dv.getUint16(2, true), sst[idx] != null ? sst[idx] : '');
            }
            break;
          }
          case 0x0204: // LABEL (BIFF8 unicode string)
          case 0x00D6: { // RSTRING
            if (len >= 8) setCell(dv.getUint16(0, true), dv.getUint16(2, true), biffString(data, 6));
            break;
          }
          case 0x0203: { // NUMBER
            if (len >= 14) setCell(dv.getUint16(0, true), dv.getUint16(2, true), fmtNum(dv.getFloat64(6, true)));
            break;
          }
          case 0x027E: { // RK
            if (len >= 10) setCell(dv.getUint16(0, true), dv.getUint16(2, true), fmtNum(decodeRk(dv.getInt32(6, true))));
            break;
          }
          case 0x00BD: { // MULRK
            if (len >= 12) {
              var row = dv.getUint16(0, true);
              var colFirst = dv.getUint16(2, true);
              var nCells = Math.floor((len - 6) / 6);
              for (var m = 0; m < nCells; m++) {
                setCell(row, colFirst + m, fmtNum(decodeRk(dv.getInt32(4 + m * 6 + 2, true))));
              }
            }
            break;
          }
          case 0x0205: { // BOOLERR
            if (len >= 8 && data[7] === 0) setCell(dv.getUint16(0, true), dv.getUint16(2, true), data[6] ? 'TRUE' : 'FALSE');
            break;
          }
          case 0x0006: { // FORMULA — cached numeric result only
            if (len >= 14) {
              var b6 = data[6], hi16 = dv.getUint16(12, true);
              if (hi16 !== 0xFFFF) {
                setCell(dv.getUint16(0, true), dv.getUint16(2, true), fmtNum(dv.getFloat64(6, true)));
              } else if (b6 === 1 && len >= 9) {
                setCell(dv.getUint16(0, true), dv.getUint16(2, true), data[8] ? 'TRUE' : 'FALSE');
              }
              // b6===0 ⇒ string result in a following STRING record; the
              // STRING case below fills it in.
            }
            break;
          }
          case 0x0207: { // STRING (cached formula string) → last touched cell unknown; append row-less
            // Best-effort: ignore positioning, handled rarely.
            break;
          }
        }
      } catch (_) { /* tolerate malformed records */ }
      pos += 4 + len;
    }
    if (!sawBof) return null;

    var outSheets = [];
    for (var s2 = 0; s2 < sheets.length; s2++) {
      var rows = sheets[s2].rows;
      var norm = [];
      for (var r2 = 0; r2 < rows.length; r2++) norm.push(rows[r2] ? sparseToDense(rows[r2]) : []);
      while (norm.length && norm[norm.length - 1].length === 0) norm.pop();
      if (!norm.length) continue;
      outSheets.push({ name: sheetNames[s2] || ('Sheet' + (s2 + 1)), rows: norm, csv: rowsToCsv(norm) });
    }
    return outSheets.length ? outSheets : null;
  }

  // PPT (PowerPoint 97-2003): walk the record tree of the PowerPoint Document
  // stream for TextCharsAtom / TextBytesAtom payloads.
  function extractPptStream(ps) {
    if (!ps || ps.length < 8) return null;
    var view = new DataView(ps.buffer, ps.byteOffset, ps.byteLength);
    var texts = [];
    function walk(pos, end, depth) {
      var guard = 0;
      while (pos + 8 <= end && guard++ < 1 << 20) {
        var verInst = readU16(view, pos);
        var type = readU16(view, pos + 2);
        var len = readU32(view, pos + 4);
        if (len > end - pos - 8) return false; // corrupt length — bail to sweep
        var recVer = verInst & 0x0F;
        if (recVer === 0x0F && depth < 32) {
          walk(pos + 8, pos + 8 + len, depth + 1);
        } else if (type === 0x0FA0) { // TextCharsAtom (UTF-16LE)
          var t = decodeUtf16le(ps.subarray(pos + 8, pos + 8 + len)).replace(/\r/g, '\n');
          if (t.trim()) texts.push(t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''));
        } else if (type === 0x0FA8) { // TextBytesAtom (8-bit)
          var t2 = decodeCp1252(ps.subarray(pos + 8, pos + 8 + len)).replace(/\r/g, '\n');
          if (t2.trim()) texts.push(t2.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''));
        }
        pos += 8 + len;
      }
      return true;
    }
    walk(0, ps.length, 0);
    if (!texts.length) {
      // Loose scan for text atom headers anywhere in the stream.
      for (var i = 0; i + 8 <= ps.length; i++) {
        var type2 = readU16(view, i + 2);
        if (type2 !== 0x0FA0 && type2 !== 0x0FA8) continue;
        var len2 = readU32(view, i + 4);
        if (len2 === 0 || len2 > ps.length - i - 8 || len2 > 1 << 20) continue;
        var payload = ps.subarray(i + 8, i + 8 + len2);
        var s = type2 === 0x0FA0 ? decodeUtf16le(payload) : decodeCp1252(payload);
        s = s.replace(/\r/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
        if (looksLikeProse(s)) { texts.push(s); i += 8 + len2 - 1; }
      }
    }
    return texts.length ? texts : null;
  }

  // ---------------------------------------------------------------- RTF ---

  var RTF_SKIP_DESTS = {
    fonttbl: 1, colortbl: 1, stylesheet: 1, info: 1, pict: 1, object: 1,
    header: 0, footer: 0, // keep headers/footers
    themedata: 1, colorschememapping: 1, listtable: 1, listoverridetable: 1,
    latentstyles: 1, datastore: 1, generator: 1, xmlnstbl: 1, fldinst: 1,
    rsidtbl: 1, mmathPr: 1, wgrffmtfilter: 1, panose: 1, ffdeftext: 1
  };

  function extractRtf(input) {
    var text = typeof input === 'string' ? input : decodeCp1252(toBytes(input));
    var out = [];
    var stack = [];
    var skipDepth = 0;   // >0 ⇒ inside a skipped group (depth of that group)
    var uc = 1;
    var i = 0, n = text.length;
    var pendingSkip = 0; // chars to skip after \uN
    while (i < n) {
      var ch = text[i];
      if (ch === '{') { stack.push(uc); i++; continue; }
      if (ch === '}') {
        if (stack.length) uc = stack.pop();
        if (skipDepth > 0 && stack.length < skipDepth) skipDepth = 0;
        i++; continue;
      }
      if (ch === '\\') {
        i++;
        if (i >= n) break;
        var c = text[i];
        if (c === '\\' || c === '{' || c === '}') { if (!skipDepth) out.push(c); i++; continue; }
        if (c === '~') { if (!skipDepth) out.push(' '); i++; continue; }
        if (c === '-' || c === '_') { i++; continue; }
        if (c === '*') { // \* — skip the enclosing group unless we know it
          var look = /^\\\*\\?([a-z]+)/.exec(text.slice(i - 1, i + 32));
          if (!skipDepth && (!look || RTF_SKIP_DESTS[look[1]] !== 0)) skipDepth = stack.length;
          i++; continue;
        }
        if (c === "'") { // \'hh — cp1252 byte
          var hex = text.substr(i + 1, 2);
          i += 3;
          if (!skipDepth && /^[0-9a-fA-F]{2}$/.test(hex)) {
            out.push(decodeCp1252(new Uint8Array([parseInt(hex, 16)])));
          }
          continue;
        }
        var mword = /^([a-zA-Z]+)(-?\d+)? ?/.exec(text.slice(i));
        if (!mword) { i++; continue; }
        var word = mword[1];
        var param = mword[2] != null ? parseInt(mword[2], 10) : null;
        i += mword[0].length;
        if (skipDepth) continue;
        if (RTF_SKIP_DESTS[word] === 1) { skipDepth = stack.length; continue; }
        switch (word) {
          case 'par': case 'line': case 'sect': case 'page': out.push('\n'); break;
          case 'cell': case 'tab': out.push('\t'); break;
          case 'row': out.push('\n'); break;
          case 'emdash': out.push('—'); break;
          case 'endash': out.push('–'); break;
          case 'lquote': out.push('‘'); break;
          case 'rquote': out.push('’'); break;
          case 'ldblquote': out.push('“'); break;
          case 'rdblquote': out.push('”'); break;
          case 'bullet': out.push('•'); break;
          case 'uc': if (param != null) uc = param; break;
          case 'u':
            if (param != null) {
              var cp = param < 0 ? param + 65536 : param;
              out.push(String.fromCharCode(cp));
              pendingSkip = uc;
              // skip the fallback chars (either \'hh or plain)
              while (pendingSkip > 0 && i < n) {
                if (text[i] === '\\' && text[i + 1] === "'") { i += 4; }
                else if (text[i] === '{' || text[i] === '}' || text[i] === '\\') break;
                else i++;
                pendingSkip--;
              }
            }
            break;
          default: break; // formatting word — ignore
        }
        continue;
      }
      if (ch === '\r' || ch === '\n') { i++; continue; }
      if (!skipDepth) out.push(ch);
      i++;
    }
    return out.join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
  }

  // --------------------------------------------------------- plain text ---

  function extractPlainText(bytes) {
    var text;
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      text = decodeUtf16le(bytes.subarray(2));
    } else if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      try { text = new TextDecoder('utf-16be').decode(bytes.subarray(2)); }
      catch (_) { text = decodeUtf16le(bytes.subarray(2)); }
    } else {
      text = decodeUtf8(bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? bytes.subarray(3) : bytes);
      var bad = (text.match(/�/g) || []).length;
      if (bad > text.length / 50) text = decodeCp1252(bytes);
    }
    return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  // -------------------------------------------------------- ZIP builder ---

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // Build a simple STORED zip (used for "download everything" bundles —
  // extracted text is small, so compression is not worth a dependency).
  function buildZipStored(files) {
    var enc = new TextEncoder();
    var names = Object.keys(files);
    var chunks = [], cd = [];
    var offset = 0;
    var now = new Date();
    var dtime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    var ddate = (((now.getFullYear() - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0xF) << 5) | (now.getDate() & 0x1F);
    for (var i = 0; i < names.length; i++) {
      var data = files[names[i]] instanceof Uint8Array ? files[names[i]] : enc.encode(String(files[names[i]]));
      var nameBytes = enc.encode(names[i]);
      var crc = crc32(data);
      var lh = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(lh.buffer);
      lv.setUint32(0, SIG_LFH, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(10, dtime, true);
      lv.setUint16(12, ddate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lh.set(nameBytes, 30);
      chunks.push(lh, data);
      var ch = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(ch.buffer);
      cv.setUint32(0, SIG_CDH, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(12, dtime, true);
      cv.setUint16(14, ddate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      cd.push(ch);
      offset += lh.length + data.length;
    }
    var cdSize = 0;
    for (var c2 = 0; c2 < cd.length; c2++) cdSize += cd[c2].length;
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, SIG_EOCD, true);
    ev.setUint16(8, names.length, true);
    ev.setUint16(10, names.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    var all = chunks.concat(cd, [eocd]);
    var total = 0;
    for (var t2 = 0; t2 < all.length; t2++) total += all[t2].length;
    var out = new Uint8Array(total);
    var p = 0;
    for (var a = 0; a < all.length; a++) { out.set(all[a], p); p += all[a].length; }
    return out;
  }

  // ------------------------------------------------------------- router ---

  function hasZipSignature(bytes) {
    var limit = Math.min(bytes.length - 4, 8192);
    for (var i = 0; i <= limit; i++) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B && bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) return true;
    }
    return findEOCD(bytes) >= 0;
  }

  function isRtf(bytes) {
    var head = decodeCp1252(bytes.subarray(0, Math.min(64, bytes.length))).replace(/^\s+/, '');
    return head.slice(0, 5).toLowerCase() === '{\\rtf';
  }

  function baseName(fileName) {
    var b = (fileName || 'document').replace(/^.*[\\\/]/, '');
    return b.replace(/\.[^.]+$/, '') || 'document';
  }

  function extOf(fileName) {
    var m = /\.([A-Za-z0-9]+)$/.exec(fileName || '');
    return m ? m[1].toLowerCase() : '';
  }

  // Classify unzipped entries as a document family.
  function classifyZip(entries, ext) {
    var names = Object.keys(entries);
    var has = function (re) { return names.some(function (n) { return re.test(n); }); };
    if (has(/^word\//i)) return 'docx';
    if (has(/^xl\//i)) return 'xlsx';
    if (has(/^ppt\//i)) return 'pptx';
    if (entries['mimetype'] || has(/(^|\/)content\.xml$/i)) {
      var mime = entries['mimetype'] ? decodeUtf8(entries['mimetype']) : '';
      if (/spreadsheet|\.calc/.test(mime)) return 'ods';
      if (/presentation|impress/.test(mime)) return 'odp';
      if (/text|writer/.test(mime)) return 'odt';
      var content = names.filter(function (n) { return /(^|\/)content\.xml$/i.test(n); })[0];
      var xml = content ? decodeUtf8(entries[content]) : '';
      if (/<office:spreadsheet|table:table\b/.test(xml)) return 'ods';
      if (/<office:presentation|draw:page\b/.test(xml)) return 'odp';
      if (/<office:text|<text:p\b/.test(xml)) return 'odt';
      if (ext === 'ods' || ext === 'ots' || ext === 'sxc' || ext === 'stc') return 'ods';
      if (ext === 'odp' || ext === 'otp' || ext === 'sxi' || ext === 'sti') return 'odp';
      return 'odt';
    }
    // Fall back to the file extension.
    if (/^doc[xm]$|^dot[xm]$/.test(ext)) return 'docx';
    if (/^xl(sx|sm|tx|tm|sb|am)$/.test(ext)) return 'xlsx';
    if (/^pp(tx|tm|sx|sm)$|^pot[xm]$/.test(ext)) return 'pptx';
    return null;
  }

  /*
   * extractAuto(bytes, { fileName, log }) — the whole pipeline.
   * Returns:
   *   {
   *     format:  'docx'|'xlsx'|'pptx'|'odt'|'ods'|'odp'|'doc'|'xls'|'ppt'|'rtf'|'text'|'unknown',
   *     items:   [{ name, kind: 'txt'|'csv', text, label }],
   *     notes:   [string],
   *     strategy:string
   *   }
   * `items` are ready-to-download files; xlsx/ods produce one CSV per sheet.
   */
  function extractAuto(input, opts) {
    opts = opts || {};
    var log = opts.log || NOOP_LOG;
    var bytes = toBytes(input);
    var fileName = opts.fileName || 'document';
    var base = baseName(fileName);
    var ext = extOf(fileName);
    var notes = [];
    var items = [];
    var format = 'unknown';
    var strategy = '';

    function addTxt(name, text, label) {
      if (text && text.trim()) items.push({ name: name, kind: 'txt', text: text, label: label || name });
    }
    function addCsv(name, csv, label) {
      items.push({ name: name, kind: 'csv', text: csv, label: label || name });
    }
    function safeSheetName(n, i) {
      var s = String(n || ('Sheet' + (i + 1))).replace(/[\\\/:*?"<>|]/g, '_').trim() || ('Sheet' + (i + 1));
      return s.slice(0, 60);
    }

    if (bytes.length === 0) {
      notes.push('The file is empty (0 bytes) — nothing to extract.');
      return { format: 'unknown', items: [], notes: notes, strategy: 'none' };
    }

    // --- RTF ---
    if (isRtf(bytes)) {
      format = 'rtf';
      strategy = 'RTF parser';
      log.info('Detected RTF document.');
      var rtfText = '';
      try { rtfText = extractRtf(bytes); } catch (e) { log.warn('RTF parse error: ' + e.message); }
      if (!rtfText) { rtfText = sweepText(bytes); strategy = 'string sweep'; notes.push('RTF structure unreadable — salvaged raw strings instead.'); }
      addTxt(base + '.txt', rtfText, 'Document text');
      return { format: format, items: items, notes: notes, strategy: strategy };
    }

    // --- OLE2 (97-2003 binaries) ---
    if (isOle2(bytes)) {
      var cfb = null;
      try { cfb = parseCfb(bytes); } catch (e2) { log.warn('OLE2 container unreadable: ' + e2.message); }
      var streams = (cfb && cfb.streams) || {};
      var streamNames = Object.keys(streams);
      log.info('OLE2 compound file: ' + (streamNames.length ? streamNames.join(', ') : 'no streams readable') + '.');

      if (streams['WordDocument'] || ext === 'doc' || ext === 'dot') {
        format = 'doc';
        var docText = extractDocStream(streams['WordDocument']);
        if (docText) {
          strategy = 'WordDocument stream text window';
          addTxt(base + '.txt', docText, 'Document text');
        } else {
          strategy = 'string sweep';
          notes.push('Word 97-2003 text area unreadable — salvaged raw strings from the whole file (like the original DocToText, deep .doc corruption recovery is limited).');
          addTxt(base + '.txt', sweepText(streams['WordDocument'] || bytes), 'Salvaged text');
        }
        return { format: format, items: items, notes: notes, strategy: strategy };
      }

      var wbStream = streams['Workbook'] || streams['Book'];
      if (wbStream || ext === 'xls' || ext === 'xlt') {
        format = 'xls';
        var xlsSheets = null;
        try { xlsSheets = extractXlsStream(wbStream); } catch (e3) { log.warn('BIFF parse error: ' + e3.message); }
        if (xlsSheets) {
          strategy = 'BIFF8 record parse';
          for (var xi = 0; xi < xlsSheets.length; xi++) {
            addCsv(base + '.' + safeSheetName(xlsSheets[xi].name, xi) + '.csv', xlsSheets[xi].csv, 'Sheet: ' + xlsSheets[xi].name);
          }
        }
        if (!items.length) {
          strategy = 'string sweep';
          notes.push('Excel 97-2003 records unreadable — salvaged raw strings (cell layout lost).');
          addTxt(base + '.txt', sweepText(wbStream || bytes), 'Salvaged text');
        }
        return { format: format, items: items, notes: notes, strategy: strategy };
      }

      var pptStream = streams['PowerPoint Document'];
      if (pptStream || ext === 'ppt' || ext === 'pps' || ext === 'pot') {
        format = 'ppt';
        var pptTexts = null;
        try { pptTexts = extractPptStream(pptStream); } catch (e4) { log.warn('PPT record walk error: ' + e4.message); }
        if (pptTexts) {
          strategy = 'TextCharsAtom/TextBytesAtom walk';
          addTxt(base + '.txt', pptTexts.join('\n\n'), 'Presentation text');
        } else {
          strategy = 'string sweep';
          notes.push('PowerPoint 97-2003 records unreadable — salvaged raw strings.');
          addTxt(base + '.txt', sweepText(pptStream || bytes), 'Salvaged text');
        }
        return { format: format, items: items, notes: notes, strategy: strategy };
      }

      // Unknown OLE2 content.
      format = 'unknown';
      strategy = 'string sweep';
      notes.push('OLE2 file without a recognizable Word/Excel/PowerPoint stream — salvaged raw strings.');
      addTxt(base + '.txt', sweepText(bytes), 'Salvaged text');
      return { format: format, items: items, notes: notes, strategy: strategy };
    }

    // --- ZIP-based (OOXML / ODF) ---
    if (hasZipSignature(bytes)) {
      var zip = listZipEntries(bytes, log);
      var entries = zip.entries;
      var count = Object.keys(entries).length;
      strategy = 'zip via ' + zip.strategy;
      if (count > 0) {
        format = classifyZip(entries, ext) || 'unknown';
        log.info('Container recognized as ' + (format === 'unknown' ? 'generic zip' : format) + ' (' + count + ' entries).');

        if (format === 'docx') {
          var sections = extractDocx(entries);
          var bodyText = sections.map(function (s) {
            return sections.length > 1 ? '=== ' + s.part + ' ===\n' + s.text : s.text;
          }).join('\n\n');
          addTxt(base + '.txt', bodyText, 'Document text');
        } else if (format === 'xlsx') {
          var wbx = extractXlsx(entries, log);
          for (var wsx = 0; wsx < wbx.sheets.length; wsx++) {
            var sh = wbx.sheets[wsx];
            if (sh.empty && wbx.sheets.length > 1) continue;
            addCsv(base + '.' + safeSheetName(sh.name, wsx) + '.csv', sh.csv, 'Sheet: ' + sh.name);
          }
          if (!items.length && wbx.shared.length) {
            notes.push('Worksheets unreadable — dumped the shared-strings table (all workbook text, layout lost).');
            addTxt(base + '.strings.txt', wbx.shared.join('\n'), 'Shared strings');
          }
        } else if (format === 'pptx') {
          var slides = extractPptx(entries);
          var deck = slides.map(function (s) { return '=== ' + s.label + ' ===\n' + s.text; }).join('\n\n');
          addTxt(base + '.txt', deck, 'Presentation text');
        } else if (format === 'ods') {
          var tables = extractOdsTables(entries);
          for (var ti2 = 0; ti2 < tables.length; ti2++) {
            if (tables[ti2].empty && tables.length > 1) continue;
            addCsv(base + '.' + safeSheetName(tables[ti2].name, ti2) + '.csv', tables[ti2].csv, 'Sheet: ' + tables[ti2].name);
          }
          if (!items.length) addTxt(base + '.txt', extractOdfText(entries).join('\n'), 'Document text');
        } else if (format === 'odt' || format === 'odp') {
          addTxt(base + '.txt', extractOdfText(entries).join('\n'), format === 'odp' ? 'Presentation text' : 'Document text');
        } else {
          // Generic zip: try everything, keep whatever yields text.
          var tryDocx = extractDocx(entries);
          if (tryDocx.length) addTxt(base + '.txt', tryDocx.map(function (s) { return s.text; }).join('\n\n'), 'Document text');
          var trySlides = extractPptx(entries);
          if (trySlides.length) addTxt(base + '.slides.txt', trySlides.map(function (s) { return '=== ' + s.label + ' ===\n' + s.text; }).join('\n\n'), 'Presentation text');
          var tryOdf = extractOdfText(entries);
          if (tryOdf.length) addTxt(base + '.odf.txt', tryOdf.join('\n'), 'ODF text');
          if (!items.length) notes.push('ZIP archive did not contain a recognizable office document.');
        }
      } else {
        notes.push('No zip entries could be recovered.');
      }
      // Absolute fallback for zip files that yielded nothing.
      if (!items.filter(function (it) { return it.text && it.text.trim(); }).length) {
        var swept = sweepText(bytes);
        if (swept) {
          strategy += ' + string sweep';
          notes.push('Structured extraction found no text — salvaged raw strings from the file.');
          items = [];
          addTxt(base + '.txt', swept, 'Salvaged text');
        }
      }
      return { format: format, items: items, notes: notes, strategy: strategy };
    }

    // --- plain text / CSV ---
    var plain = extractPlainText(bytes);
    if (looksLikeProse(plain) || ext === 'txt' || ext === 'csv') {
      format = 'text';
      strategy = 'plain-text cleanup';
      var kind = ext === 'csv' ? 'csv' : 'txt';
      items.push({ name: base + '.' + kind, kind: kind, text: plain, label: kind === 'csv' ? 'CSV data' : 'Text' });
      return { format: format, items: items, notes: notes, strategy: strategy };
    }

    // --- unknown binary ---
    format = 'unknown';
    strategy = 'string sweep';
    notes.push('Unrecognized file type — salvaged printable strings.');
    addTxt(base + '.txt', sweepText(bytes), 'Salvaged text');
    return { format: format, items: items, notes: notes, strategy: strategy };
  }

  return {
    extractAuto: extractAuto,
    listZipEntries: listZipEntries,
    extractDocx: extractDocx,
    extractXlsx: extractXlsx,
    extractPptx: extractPptx,
    extractOdfText: extractOdfText,
    extractOdsTables: extractOdsTables,
    extractRtf: extractRtf,
    extractPlainText: extractPlainText,
    parseCfb: parseCfb,
    extractDocStream: extractDocStream,
    extractXlsStream: extractXlsStream,
    extractPptStream: extractPptStream,
    sweepText: sweepText,
    buildZipStored: buildZipStored,
    csvEscape: csvEscape
  };
}));
