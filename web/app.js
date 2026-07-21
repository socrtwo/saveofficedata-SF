/*
 * Save Office Data — UI wiring. All work happens locally in the browser:
 * files are read with FileReader/arrayBuffer and never uploaded anywhere.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  function makeLog() {
    var el = $('log');
    var wrap = $('log-wrap');
    var push = function (cls, msg) {
      wrap.classList.remove('hidden');
      var line = document.createElement('div');
      line.className = cls;
      line.textContent = msg;
      el.appendChild(line);
      el.scrollTop = el.scrollHeight;
    };
    return {
      ok: function (m) { push('ok', '✓ ' + m); },
      warn: function (m) { push('warn', '! ' + m); },
      err: function (m) { push('err', '✗ ' + m); },
      info: function (m) { push('info', '· ' + m); },
      clear: function () { el.innerHTML = ''; wrap.classList.add('hidden'); wrap.open = false; }
    };
  }

  function setStatus(msg, kind) {
    var s = $('status');
    s.classList.remove('hidden', 'error', 'success');
    if (kind) s.classList.add(kind);
    s.textContent = msg;
  }

  function downloadBytes(data, name, mime) {
    var blob = data instanceof Blob ? data : new Blob([data], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  var FORMAT_LABELS = {
    docx: 'Word document (OOXML)',
    xlsx: 'Excel workbook (OOXML)',
    pptx: 'PowerPoint presentation (OOXML)',
    odt: 'OpenDocument text',
    ods: 'OpenDocument spreadsheet',
    odp: 'OpenDocument presentation',
    doc: 'Word 97-2003 document',
    xls: 'Excel 97-2003 workbook',
    ppt: 'PowerPoint 97-2003 presentation',
    rtf: 'Rich Text Format',
    text: 'Plain text / CSV',
    unknown: 'Unknown format'
  };

  function ready() {
    if (typeof SaveOfficeData === 'undefined' || typeof ImmortalInflate === 'undefined') {
      setStatus('Could not load the extraction engine (extract.js / immortal-inflate.js). Please reload the page.', 'error');
      return;
    }

    var drop = $('drop');
    var fileInput = $('file');
    var log = makeLog();
    var lastItems = [];
    var lastBase = 'document';

    drop.addEventListener('dragover', function (e) { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('over'); });
    drop.addEventListener('drop', function (e) {
      e.preventDefault();
      drop.classList.remove('over');
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handle(f);
    });
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      if (f) handle(f);
    });

    $('reset').addEventListener('click', function () {
      fileInput.value = '';
      lastItems = [];
      $('meta').classList.add('hidden');
      $('results').innerHTML = '';
      $('actions').classList.add('hidden');
      $('status').classList.add('hidden');
      $('fileid').innerHTML = '';
      log.clear();
    });

    $('dl-zip').addEventListener('click', function () {
      if (!lastItems.length) return;
      var files = {};
      for (var i = 0; i < lastItems.length; i++) files[lastItems[i].name] = lastItems[i].text;
      var zip = SaveOfficeData.buildZipStored(files);
      downloadBytes(zip, lastBase + '.extracted.zip', 'application/zip');
    });

    function renderItems(items) {
      var box = $('results');
      box.innerHTML = '';
      items.forEach(function (item) {
        var card = document.createElement('section');
        card.className = 'result';

        var head = document.createElement('div');
        head.className = 'result-head';
        var title = document.createElement('h3');
        title.textContent = item.label + ' — ' + item.name;
        head.appendChild(title);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Download .' + item.kind;
        btn.addEventListener('click', function () {
          downloadBytes(item.text, item.name, item.kind === 'csv' ? 'text/csv' : 'text/plain');
        });
        head.appendChild(btn);
        card.appendChild(head);

        var pre = document.createElement('pre');
        pre.className = 'preview';
        var text = item.text || '';
        pre.textContent = text.length > 20000 ? text.slice(0, 20000) + '\n… (' + text.length.toLocaleString() + ' characters total — download for the full text)' : text;
        card.appendChild(pre);
        box.appendChild(card);
      });
    }

    async function handle(file) {
      log.clear();
      $('meta').classList.add('hidden');
      $('actions').classList.add('hidden');
      $('results').innerHTML = '';
      $('fileid').innerHTML = '';
      setStatus('Extracting from "' + file.name + '"…');
      try {
        var buf = await file.arrayBuffer();
        var bytes = new Uint8Array(buf);
        log.info('Loaded "' + file.name + '" (' + bytes.length.toLocaleString() + ' bytes)');

        // Step 1: S2 File Identifier — magic-number analysis. If foreign
        // concatenated segments are present, they are separated and offered
        // for download in the panel; extraction proceeds on the remainder.
        if (typeof S2FileID !== 'undefined') {
          try {
            var idReport = S2FileID.analyze(bytes, { programKey: 'saveofficedata', fileName: file.name });
            S2FileID.renderPanel($('fileid'), idReport);
            log.info('Identified: ' + idReport.primary.description);
            if (idReport.foreign.length) log.warn(idReport.foreign.length + ' embedded/concatenated file(s) of a different type separated — download them above before relying on the extraction below.');
            if (idReport.multiple) log.info('Split into ' + idReport.segments.length + ' segments; extracting from segment ' + (idReport.proceedSegment.index + 1) + ' (' + idReport.proceedSegment.ext + ', ' + idReport.proceedSegment.length.toLocaleString() + ' bytes).');
            bytes = idReport.proceedBytes;
          } catch (e) {
            log.warn('File identification failed (' + (e.message || e) + ') — continuing with raw bytes.');
          }
        }

        // Step 2: extraction.
        var result = SaveOfficeData.extractAuto(bytes, { fileName: file.name, log: log });
        result.notes.forEach(function (n) { log.warn(n); });
        lastItems = result.items.filter(function (it) { return it.text && it.text.trim(); });
        lastBase = file.name.replace(/\.[^.]+$/, '') || 'document';

        $('m-input').textContent = file.name + ' (' + (file.size / 1024).toFixed(1) + ' KB)';
        $('m-format').textContent = FORMAT_LABELS[result.format] || result.format;
        $('m-strategy').textContent = result.strategy;
        $('m-items').textContent = String(lastItems.length);
        $('meta').classList.remove('hidden');

        renderItems(lastItems);
        if (lastItems.length) {
          $('actions').classList.remove('hidden');
          $('dl-zip').disabled = false;
          var chars = lastItems.reduce(function (s, it) { return s + it.text.length; }, 0);
          setStatus('Recovered ' + lastItems.length + ' file(s), ' + chars.toLocaleString() + ' characters of text/data.', 'success');
        } else {
          setStatus('No text or data could be recovered from this file.', 'error');
        }
      } catch (err) {
        console.error(err);
        log.err(err.stack || err.message);
        setStatus('Extraction failed: ' + err.message, 'error');
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready);
  } else {
    ready();
  }
})();
