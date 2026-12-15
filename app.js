/* Cutlark - Stage 1 editor. ES5 only: no let/const, arrows, fetch, Promises, template strings. */
(function () {
  'use strict';

  var MIN_LEN = 0.2;
  var SAVE_KEY = 'cutlark.project.v1';

  function $(id) { return document.getElementById(id); }
  var vid = $('vid'), track = $('track'), rangeEl = $('range'), hs = $('hs'), he = $('he'), ph = $('ph');

  var S = { id: null, dur: 0, start: 0, end: 0, res: 720, job: null, pollTimer: null, tick: null };
  var limits = { maxUploadMB: 250, maxMinutes: 10, ttlMin: 60 };

  /* ---------- small utilities ---------- */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function fmt(t) {
    if (!(t > 0)) { t = 0; }
    var m = Math.floor(t / 60);
    var s = t - m * 60;
    var whole = Math.floor(s);
    var tenth = Math.floor((s - whole) * 10);
    return m + ':' + (whole < 10 ? '0' : '') + whole + '.' + tenth;
  }
  function show(id) { $(id).className = $(id).className.replace(/\bhide\b/g, '').replace(/\s+$/, ''); }
  function hide(id) { var el = $(id); if (!/\bhide\b/.test(el.className)) { el.className = (el.className + ' hide').replace(/^\s+/, ''); } }

  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    show('toast');
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { hide('toast'); }, 5000);
  }

  function screen(name) {
    hide('welcome'); hide('busy'); hide('editor');
    show(name);
    if (name === 'editor') { show('newBtn'); } else { hide('newBtn'); }
  }

  function xhr(method, url, body, headers, cb, onUpProgress) {
    var x = new XMLHttpRequest();
    x.open(method, url, true);
    var k;
    if (headers) { for (k in headers) { if (headers.hasOwnProperty(k)) { x.setRequestHeader(k, headers[k]); } } }
    if (onUpProgress && x.upload) { x.upload.onprogress = onUpProgress; }
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      var data = null;
      try { data = JSON.parse(x.responseText); } catch (e) { data = null; }
      cb(x.status, data);
    };
    x.send(body || null);
    return x;
  }

  /* ---------- autosave ---------- */
  function save() {
    if (!S.id) { return; }
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify({ id: S.id, start: S.start, end: S.end, res: S.res }));
    } catch (e) { /* private mode or storage full: ignore */ }
  }
  function loadSaved() {
    try { return JSON.parse(localStorage.getItem(SAVE_KEY) || 'null'); } catch (e) { return null; }
  }
  function clearSaved() { try { localStorage.removeItem(SAVE_KEY); } catch (e) { } }

  /* ---------- trim bar ---------- */
  function pct(t) { return S.dur ? (t / S.dur) * 100 : 0; }

  function renderTrim() {
    var a = pct(S.start), b = pct(S.end);
    rangeEl.style.left = a + '%';
    rangeEl.style.width = (b - a) + '%';
    hs.style.left = a + '%';
    he.style.left = b + '%';
    $('tS').textContent = fmt(S.start);
    $('tE').textContent = fmt(S.end);
    $('tLen').textContent = 'Length ' + fmt(S.end - S.start);
  }
  function renderPlayhead(t) {
    ph.style.left = pct(clamp(t, 0, S.dur)) + '%';
    $('tNow').textContent = fmt(t);
  }

  var seekTimer = null, seekTarget = 0;
  function seek(t) {
    seekTarget = clamp(t, 0, S.dur);
    renderPlayhead(seekTarget);
    if (seekTimer) { return; }
    seekTimer = setTimeout(function () {   /* limit seeks so slow phones do not choke */
      seekTimer = null;
      try { vid.currentTime = seekTarget; } catch (e) { }
    }, 90);
  }

  function pointX(e) {
    var t = e;
    if (e.touches && e.touches.length) { t = e.touches[0]; }
    else if (e.changedTouches && e.changedTouches.length) { t = e.changedTouches[0]; }
    return t.clientX;
  }
  function fracAt(e) {
    var r = track.getBoundingClientRect();
    return clamp((pointX(e) - r.left) / r.width, 0, 1);
  }

  var drag = null;
  function onDown(which) {
    return function (e) {
      e.preventDefault();
      if (e.stopPropagation) { e.stopPropagation(); }
      drag = which;
      pause();
      onMove(e);
    };
  }
  function onMove(e) {
    if (!drag) { return; }
    e.preventDefault();
    var t = fracAt(e) * S.dur;
    if (drag === 's') {
      S.start = clamp(t, 0, S.end - MIN_LEN);
      renderTrim();
      seek(S.start);
    } else if (drag === 'e') {
      S.end = clamp(t, S.start + MIN_LEN, S.dur);
      renderTrim();
      seek(S.end);
    } else {
      seek(t);
    }
  }
  function onUp(e) {
    if (!drag) { return; }
    if (e && e.preventDefault) { e.preventDefault(); }
    drag = null;
    save();
  }
  function bindDrag(el, which) {
    el.addEventListener('touchstart', onDown(which), false);
    el.addEventListener('touchmove', onMove, false);   /* on the element itself so preventDefault works */
    el.addEventListener('touchend', onUp, false);
    el.addEventListener('touchcancel', onUp, false);
    el.addEventListener('mousedown', onDown(which), false);
  }
  document.addEventListener('mousemove', onMove, false);
  document.addEventListener('mouseup', onUp, false);
  bindDrag(hs, 's');
  bindDrag(he, 'e');
  bindDrag(track, 'p');

  /* ---------- playback ---------- */
  function setPlayLabel() { $('btnPlay').textContent = vid.paused ? 'Play' : 'Pause'; }
  function pause() { try { vid.pause(); } catch (e) { } setPlayLabel(); }
  function play() {
    var t = vid.currentTime;
    if (t < S.start - 0.05 || t >= S.end - 0.08) {
      try { vid.currentTime = S.start; } catch (e) { }
    }
    try { vid.play(); } catch (e2) { }
    setPlayLabel();
  }
  $('btnPlay').addEventListener('click', function () { if (vid.paused) { play(); } else { pause(); } }, false);
  $('btnStart').addEventListener('click', function () { pause(); seek(S.start); }, false);
  vid.addEventListener('play', setPlayLabel, false);
  vid.addEventListener('pause', setPlayLabel, false);
  vid.addEventListener('ended', function () { pause(); seek(S.start); }, false);

  function startTicker() {
    if (S.tick) { clearInterval(S.tick); }
    S.tick = setInterval(function () {
      if (drag || !S.id) { return; }
      var t = vid.currentTime || 0;
      if (!vid.paused) {
        if (t >= S.end) { pause(); try { vid.currentTime = S.end; } catch (e) { } t = S.end; }
      }
      if (!seekTimer) { renderPlayhead(t); }
    }, 100);
  }

  $('btnSetS').addEventListener('click', function () {
    S.start = clamp(vid.currentTime, 0, S.end - MIN_LEN);
    renderTrim(); save();
  }, false);
  $('btnSetE').addEventListener('click', function () {
    S.end = clamp(vid.currentTime, S.start + MIN_LEN, S.dur);
    renderTrim(); save();
  }, false);

  /* ---------- opening a video ---------- */
  function openEditor(info, saved) {
    S.id = info.id;
    S.dur = info.duration;
    S.start = 0;
    S.end = info.duration;
    if (saved && saved.id === info.id) {
      if (typeof saved.start === 'number' && typeof saved.end === 'number' &&
          saved.start >= 0 && saved.end <= S.dur + 0.05 && saved.end - saved.start >= MIN_LEN) {
        S.start = saved.start; S.end = Math.min(saved.end, S.dur);
      }
      if (saved.res === 480 || saved.res === 720 || saved.res === 1080) { S.res = saved.res; }
    }
    $('ttl').textContent = String(limits.ttlMin);
    setChip(S.res);
    resetExportUI();
    vid.setAttribute('poster', info.posterUrl);
    vid.src = info.previewUrl;
    try { vid.load(); } catch (e) { }
    screen('editor');
    renderTrim();
    renderPlayhead(S.start);
    setPlayLabel();
    startTicker();
    save();
    var once = function () {
      vid.removeEventListener('loadedmetadata', once, false);
      if (isFinite(vid.duration) && vid.duration > 0 && Math.abs(vid.duration - S.dur) > 0.5) {
        S.dur = vid.duration; S.end = Math.min(S.end, S.dur); renderTrim();
      }
      try { vid.currentTime = S.start; } catch (e) { }
    };
    vid.addEventListener('loadedmetadata', once, false);
  }

  function pollFile(id, saved) {
    clearTimeout(S.pollTimer);
    var misses = 0;
    function step() {
      xhr('GET', '/api/file?id=' + id + '&_=' + new Date().getTime(), null, null, function (status, data) {
        if (status === 404) { fail('That video is no longer on the server. Please add it again.'); return; }
        if (status !== 200 || !data) {
          misses++;
          if (misses > 8) { fail('Lost connection to the server.'); return; }
          S.pollTimer = setTimeout(step, 1500); return;
        }
        misses = 0;
        if (data.status === 'ready') { openEditor(data, saved); return; }
        if (data.status === 'error') { fail(data.error || 'Could not read this video.'); return; }
        $('busyTitle').textContent = 'Making a light preview';
        $('busyNote').textContent = (data.ahead > 0)
          ? ('Waiting in line: ' + data.ahead + ' ahead of you')
          : 'This keeps editing smooth on your phone. It takes a moment.';
        S.pollTimer = setTimeout(step, 1000);
      });
    }
    $('busyFill').className = 'fill wait';
    $('busyFill').style.width = '';
    step();
  }

  function fail(msg) {
    clearTimeout(S.pollTimer);
    S.id = null;
    clearSaved();
    screen('welcome');
    toast(msg);
  }

  function upload(file) {
    if (!file) { return; }
    if (file.size > limits.maxUploadMB * 1048576) {
      toast('That file is ' + Math.round(file.size / 1048576) + ' MB. The limit is ' + limits.maxUploadMB + ' MB.');
      return;
    }
    screen('busy');
    $('busyTitle').textContent = 'Uploading';
    $('busyNote').textContent = '0%';
    $('busyFill').className = 'fill';
    $('busyFill').style.width = '0%';

    var url = '/api/upload?name=' + encodeURIComponent(file.name || 'video.mp4') +
      '&type=' + encodeURIComponent(file.type || '');
    xhr('POST', url, file, { 'Content-Type': 'application/octet-stream' }, function (status, data) {
      if (status === 200 && data && data.id) {
        S.id = data.id;
        pollFile(data.id, null);
      } else {
        fail((data && data.error) || 'Upload failed. Check your connection and try again.');
      }
    }, function (ev) {
      if (ev && ev.lengthComputable) {
        var p = Math.round((ev.loaded / ev.total) * 100);
        $('busyFill').style.width = p + '%';
        $('busyNote').textContent = p + '%';
      }
    });
  }

  $('file').addEventListener('change', function () {
    var f = this.files && this.files[0];
    upload(f);
    try { this.value = ''; } catch (e) { }
  }, false);

  $('newBtn').addEventListener('click', function () {
    if (!window.confirm('Start over? This removes the video from the server.')) { return; }
    pause();
    var id = S.id;
    if (id) { xhr('POST', '/api/delete?id=' + id, null, null, function () { }); }
    S.id = null;
    clearSaved();
    vid.removeAttribute('src');
    try { vid.load(); } catch (e) { }
    screen('welcome');
  }, false);

  /* ---------- export ---------- */
  function setChip(res) {
    var chips = $('chips').getElementsByTagName('button');
    var i;
    for (i = 0; i < chips.length; i++) {
      var on = parseInt(chips[i].getAttribute('data-res'), 10) === res;
      chips[i].className = 'chip grow' + (on ? ' on' : '');
    }
  }
  $('chips').addEventListener('click', function (e) {
    var t = e.target || e.srcElement;
    var r = t && t.getAttribute ? parseInt(t.getAttribute('data-res'), 10) : NaN;
    if (r === 480 || r === 720 || r === 1080) { S.res = r; setChip(r); save(); }
  }, false);

  function resetExportUI() {
    clearTimeout(S.pollTimer);
    S.job = null;
    hide('expBox'); hide('result');
    $('btnExport').disabled = false;
    $('btnExport').textContent = 'Export video';
  }

  function platformHelp() {
    var ua = navigator.userAgent || '';
    var m = /OS (\d+)_/.exec(ua);
    var isIOS = /iPhone|iPad|iPod/.test(ua);
    if (isIOS) {
      var v = m ? parseInt(m[1], 10) : 0;
      if (v >= 13) {
        return 'Tap Download MP4, then Download in the pop-up. Open the Downloads button in Safari, tap the file, then tap the Share icon and choose Save Video.';
      }
      return 'Your iOS version cannot download files in Safari. Tap Watch it to play the video. To keep it, copy the link below and open it on a phone or computer with a newer system, or send the link to yourself. It stays online for ' + limits.ttlMin + ' minutes.';
    }
    return 'Tap Download MP4. The file goes to your Downloads folder. If nothing happens, press and hold the button and choose Download link.';
  }

  function origin() { return location.protocol + '//' + location.host; }

  function showResult(jobId) {
    hide('expBox');
    show('result');
    $('dlLink').setAttribute('href', '/api/download?job=' + jobId);
    $('watchLink').setAttribute('href', '/api/watch?job=' + jobId);
    $('dlHelp').textContent = platformHelp();
    $('linkBox').value = origin() + '/api/watch?job=' + jobId;
    $('btnExport').disabled = false;
    $('btnExport').textContent = 'Export again';
  }

  function pollJob(jobId) {
    var misses = 0;
    function step() {
      xhr('GET', '/api/job?id=' + jobId + '&_=' + new Date().getTime(), null, null, function (status, data) {
        if (status !== 200 || !data) {
          misses++;
          if (status === 404 || misses > 8) { exportFailed(status === 404 ? 'The export expired. Please try again.' : 'Lost connection to the server.'); return; }
          S.pollTimer = setTimeout(step, 1500); return;
        }
        misses = 0;
        if (data.status === 'done') { showResult(jobId); return; }
        if (data.status === 'error') { exportFailed(data.error || 'Export failed.'); return; }
        var p = Math.round((data.progress || 0) * 100);
        if (data.status === 'queued') {
          $('expText').textContent = data.ahead > 0 ? ('Waiting in line: ' + data.ahead + ' ahead of you') : 'Starting...';
          $('expFill').className = 'fill wait';
        } else {
          $('expText').textContent = 'Rendering ' + p + '%';
          $('expFill').className = 'fill';
          $('expFill').style.width = p + '%';
        }
        S.pollTimer = setTimeout(step, 1000);
      });
    }
    step();
  }

  function exportFailed(msg) {
    clearTimeout(S.pollTimer);
    hide('expBox');
    $('btnExport').disabled = false;
    $('btnExport').textContent = 'Export video';
    toast(msg);
  }

  $('btnExport').addEventListener('click', function () {
    if (!S.id) { return; }
    pause();
    resetExportUI();
    $('btnExport').disabled = true;
    $('btnExport').textContent = 'Exporting...';
    show('expBox');
    $('expText').textContent = 'Sending your edit to the server...';
    $('expFill').className = 'fill wait';

    /* The phone only sends this small edit list. The server renders the video. */
    var project = {
      version: 1,
      resolution: S.res,
      clips: [{ file: S.id, start: Math.round(S.start * 1000) / 1000, end: Math.round(S.end * 1000) / 1000 }]
    };
    xhr('POST', '/api/export', JSON.stringify({ project: project }), { 'Content-Type': 'application/json' }, function (status, data) {
      if (status === 200 && data && data.job) {
        S.job = data.job;
        pollJob(data.job);
      } else {
        exportFailed((data && data.error) || 'Could not start the export.');
      }
    });
  }, false);

  $('linkBox').addEventListener('focus', function () {
    var el = this;
    setTimeout(function () { try { el.select(); el.setSelectionRange(0, 9999); } catch (e) { } }, 30);
  }, false);

  /* ---------- start-up ---------- */
  function boot() {
    var ok = !!(window.XMLHttpRequest && document.createElement('video').canPlayType &&
      document.createElement('video').canPlayType('video/mp4'));
    if (!ok) {
      $('oldBrowser').textContent = 'This browser cannot play MP4 video, so the editor cannot run here.';
      show('oldBrowser');
    }
    xhr('GET', '/api/limits', null, null, function (status, data) {
      if (status === 200 && data) { limits = data; }
      $('limits').textContent = 'Up to ' + limits.maxUploadMB + ' MB and ' + limits.maxMinutes +
        ' minutes. Files are deleted after ' + limits.ttlMin + ' minutes.';
      $('ttl').textContent = String(limits.ttlMin);
    });

    var saved = loadSaved();
    if (saved && saved.id) {
      screen('busy');
      $('busyTitle').textContent = 'Reopening your project';
      $('busyNote').textContent = '';
      $('busyFill').className = 'fill wait';
      xhr('GET', '/api/file?id=' + saved.id, null, null, function (status, data) {
        if (status === 200 && data && data.status === 'ready') { S.id = data.id; openEditor(data, saved); }
        else if (status === 200 && data && data.status === 'processing') { S.id = data.id; pollFile(data.id, saved); }
        else { clearSaved(); screen('welcome'); }
      });
    } else {
      screen('welcome');
    }
  }
  boot();
})();
