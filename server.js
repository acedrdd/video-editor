'use strict';
/*
 * Cutlark server - Stage 1
 * Zero npm dependencies. Needs Node 14+ and ffmpeg/ffprobe on the PATH.
 *
 * Env settings (all optional):
 *   PORT=3000  MAX_UPLOAD_MB=250  MAX_VIDEO_SEC=600  TTL_MIN=60
 *   UPLOADS_PER_IP_PER_HOUR=20  FF_CONCURRENCY=1  TRUST_PROXY=1 (when behind Render/nginx)
 *   DATA_DIR=/path  FFMPEG=ffmpeg  FFPROBE=ffprobe
 */
var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var urlmod = require('url');
var cp = require('child_process');

var PORT = parseInt(process.env.PORT || '3000', 10);
var MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '250', 10);
var MAX_VIDEO_SEC = parseInt(process.env.MAX_VIDEO_SEC || '600', 10);
var TTL_MIN = parseInt(process.env.TTL_MIN || '60', 10);
var UPLOADS_PER_IP = parseInt(process.env.UPLOADS_PER_IP_PER_HOUR || '20', 10);
var CONCURRENCY = parseInt(process.env.FF_CONCURRENCY || '1', 10);
var TRUST_PROXY = !!process.env.TRUST_PROXY;
var FFMPEG = process.env.FFMPEG || 'ffmpeg';
var FFPROBE = process.env.FFPROBE || 'ffprobe';
var DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
var PUBLIC_DIR = __dirname;
var PUBLIC_FILES = { 'index.html': 1, 'style.css': 1, 'app.js': 1 };  /* only these are served */

var VIDEO_EXT = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi'];
var MIME_EXT = {
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v',
  'video/3gpp': '3gp', 'video/webm': 'webm', 'video/x-matroska': 'mkv'
};
var MIME = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon',
  mp4: 'video/mp4', txt: 'text/plain; charset=utf-8'
};
var ID_RE = /^[a-f0-9]{32}$/;

var files = {};   // id -> info
var jobs = {};    // id -> export job
var ipHits = {};  // ip -> [timestamps]

/* ---------- helpers ---------- */
function newId() { return crypto.randomBytes(16).toString('hex'); }

function rmrf(p) {
  try {
    if (fs.rmSync) { fs.rmSync(p, { recursive: true, force: true }); }
    else { fs.rmdirSync(p, { recursive: true }); }
  } catch (e) { /* ignore */ }
}

function sendJson(res, code, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': MIME.json,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateOk(ip) {
  var now = Date.now();
  var arr = (ipHits[ip] || []).filter(function (t) { return now - t < 3600000; });
  if (arr.length >= UPLOADS_PER_IP) { ipHits[ip] = arr; return false; }
  arr.push(now);
  ipHits[ip] = arr;
  return true;
}

function readBody(req, limit, cb) {
  var size = 0, chunks = [], done = false;
  req.on('data', function (c) {
    size += c.length;
    if (size > limit) {
      if (!done) { done = true; cb(new Error('too big')); }
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', function () { if (!done) { done = true; cb(null, Buffer.concat(chunks).toString('utf8')); } });
  req.on('error', function (e) { if (!done) { done = true; cb(e); } });
}

/* ---------- ffmpeg plumbing ---------- */
var queue = [];
var running = 0;

function enqueue(task) {
  if (task.priority) {
    var i = 0;
    while (i < queue.length && queue[i].priority) { i++; }
    queue.splice(i, 0, task);
  } else {
    queue.push(task);
  }
  pump();
}
function pump() {
  while (running < CONCURRENCY && queue.length) {
    var t = queue.shift();
    running++;
    runTask(t);
  }
}
function runTask(t) {
  var finished = false;
  t.run(function () {
    if (finished) { return; }
    finished = true;
    running--;
    pump();
  });
}
function queuePosition(task) {
  var i = queue.indexOf(task);
  return i < 0 ? 0 : i + running;
}

function runFfmpeg(args, onLine, timeoutMs, cb) {
  var child, err = '', buf = '', finished = false, killed = false;
  try {
    child = cp.spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { return cb(e); }
  var timer = setTimeout(function () { killed = true; child.kill('SIGKILL'); }, timeoutMs);
  function finish(e) {
    if (finished) { return; }
    finished = true;
    clearTimeout(timer);
    cb(e);
  }
  child.stdout.on('data', function (d) {
    if (!onLine) { return; }
    buf += d.toString();
    var lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(onLine);
  });
  child.stderr.on('data', function (d) { err = (err + d.toString()).slice(-2000); });
  child.on('error', function (e) { finish(e); });
  child.on('close', function (code) {
    if (code === 0 && !killed) { finish(null); }
    else { finish(new Error(killed ? 'timeout' : ('ffmpeg exit ' + code + ': ' + err))); }
  });
}

function probe(file, cb) {
  cp.execFile(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
    function (err, stdout) {
      if (err) { return cb(err); }
      var j;
      try { j = JSON.parse(stdout); } catch (e) { return cb(e); }
      var streams = j.streams || [];
      var v = null, hasAudio = false, i;
      for (i = 0; i < streams.length; i++) {
        if (streams[i].codec_type === 'video' && !v &&
            !(streams[i].disposition && streams[i].disposition.attached_pic)) { v = streams[i]; }
        if (streams[i].codec_type === 'audio') { hasAudio = true; }
      }
      var dur = parseFloat((j.format && j.format.duration) || (v && v.duration) || '0');
      cb(null, {
        video: !!v, hasAudio: hasAudio, duration: isFinite(dur) ? dur : 0,
        width: v ? v.width : 0, height: v ? v.height : 0
      });
    });
}

/* ---------- file lifecycle ---------- */
function failFile(f, msg) {
  f.status = 'error';
  f.error = msg;
}

function makePreview(f, done) {
  var orig = path.join(f.dir, f.origName);
  var prev = path.join(f.dir, 'preview.mp4');
  var poster = path.join(f.dir, 'poster.jpg');
  f.busy++;
  function end() { f.busy--; done(); }

  probe(orig, function (err, info) {
    if (err || !info.video) {
      failFile(f, 'This file is not a video we can read. Try an MP4 or MOV.');
      rmrf(orig);
      return end();
    }
    if (!(info.duration > 0.3)) {
      failFile(f, 'This video is too short or has no length information.');
      return end();
    }
    if (info.duration > MAX_VIDEO_SEC) {
      failFile(f, 'Video is too long. The limit is ' + Math.round(MAX_VIDEO_SEC / 60) + ' minutes.');
      rmrf(orig);
      return end();
    }
    f.duration = info.duration;
    f.hasAudio = info.hasAudio;

    /* small preview: longest side 480px, 24 fps, keyframe every 0.5 s so seeking is quick */
    var vf = "fps=24,scale='if(gt(iw,ih),min(480,iw),-2)':'if(gt(iw,ih),-2,min(480,ih))',format=yuv420p";
    var args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', orig,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
      '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0', '-preset', 'veryfast',
      '-crf', '30', '-g', '12', '-keyint_min', '12', '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '44100',
      '-movflags', '+faststart', '-max_muxing_queue_size', '1024', prev];

    runFfmpeg(args, null, 15 * 60000, function (e2) {
      if (e2) {
        console.error('preview failed', f.id, String(e2.message).slice(0, 300));
        failFile(f, 'Could not make a preview of this video.');
        return end();
      }
      probe(prev, function (e3, pinfo) {
        if (!e3 && pinfo) { f.width = pinfo.width; f.height = pinfo.height; }
        runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', prev,
          '-frames:v', '1', '-q:v', '5', poster], null, 30000, function () {
          f.status = 'ready';
          end();
        });
      });
    });
  });
}

function publicFile(f) {
  var out = { id: f.id, status: f.status };
  if (f.status === 'ready') {
    out.duration = f.duration; out.width = f.width; out.height = f.height;
    out.hasAudio = f.hasAudio;
    out.previewUrl = '/media/' + f.id + '/preview.mp4';
    out.posterUrl = '/media/' + f.id + '/poster.jpg';
    out.expiresInSec = Math.max(0, Math.round((f.created + TTL_MIN * 60000 - Date.now()) / 1000));
  }
  if (f.status === 'error') { out.error = f.error; }
  if (f.status === 'processing' && f.task) { out.ahead = queuePosition(f.task); }
  return out;
}

function deleteFile(id) {
  var f = files[id];
  if (!f) { return; }
  Object.keys(jobs).forEach(function (jid) { if (jobs[jid].fileId === id) { delete jobs[jid]; } });
  delete files[id];
  rmrf(f.dir);
}

/* ---------- routes ---------- */
function handleUpload(req, res, q) {
  var ip = clientIp(req);
  if (!rateOk(ip)) { return sendJson(res, 429, { error: 'Too many uploads. Please wait a while and try again.' }); }

  var name = String(q.name || '');
  var ext = path.extname(name).toLowerCase().replace('.', '');
  if (VIDEO_EXT.indexOf(ext) < 0) { ext = MIME_EXT[String(q.type || '').toLowerCase()] || ''; }
  if (VIDEO_EXT.indexOf(ext) < 0) { return sendJson(res, 400, { error: 'Unsupported file type. Use MP4, MOV, M4V, 3GP or WEBM.' }); }

  var max = MAX_UPLOAD_MB * 1048576;
  var len = parseInt(req.headers['content-length'] || '0', 10);
  if (len > max) { res.shouldKeepAlive = false; return sendJson(res, 413, { error: 'File is too big. The limit is ' + MAX_UPLOAD_MB + ' MB.' }); }

  var id = newId();
  var dir = path.join(DATA_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  var origName = 'original.' + ext;
  var ws = fs.createWriteStream(path.join(dir, origName));
  var bytes = 0, aborted = false;

  function abort(code, msg) {
    if (aborted) { return; }
    aborted = true;
    ws.destroy();
    rmrf(dir);
    if (!res.headersSent) { res.shouldKeepAlive = false; sendJson(res, code, { error: msg }); }
  }

  req.on('data', function (c) {
    bytes += c.length;
    if (bytes > max) { abort(413, 'File is too big. The limit is ' + MAX_UPLOAD_MB + ' MB.'); req.destroy(); }
  });
  req.on('aborted', function () { aborted = true; ws.destroy(); rmrf(dir); });
  req.on('error', function () { aborted = true; ws.destroy(); rmrf(dir); });
  req.pipe(ws);
  ws.on('error', function () { abort(500, 'Could not save the upload.'); });
  ws.on('finish', function () {
    if (aborted) { return; }
    if (bytes < 1024) { rmrf(dir); return sendJson(res, 400, { error: 'The file is empty.' }); }
    var f = { id: id, dir: dir, origName: origName, created: Date.now(), status: 'processing', busy: 0 };
    files[id] = f;
    f.task = { priority: true, run: function (done) { makePreview(f, done); } };
    enqueue(f.task);
    sendJson(res, 200, { id: id });
  });
}

function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : NaN; }

function handleExport(req, res) {
  readBody(req, 65536, function (err, text) {
    if (err) { return sendJson(res, 400, { error: 'Bad request.' }); }
    var body;
    try { body = JSON.parse(text); } catch (e) { return sendJson(res, 400, { error: 'Bad JSON.' }); }
    var p = body && body.project;
    if (!p || p.version !== 1 || !p.clips || !p.clips.length) { return sendJson(res, 400, { error: 'Nothing to export.' }); }
    var R = p.resolution;
    if (R !== 480 && R !== 720 && R !== 1080) { return sendJson(res, 400, { error: 'Pick 480, 720 or 1080.' }); }
    if (p.clips.length > 1) { return sendJson(res, 400, { error: 'Stage 1 exports one clip.' }); }

    var c = p.clips[0];
    if (!c || !ID_RE.test(String(c.file))) { return sendJson(res, 400, { error: 'Unknown video.' }); }
    var f = files[c.file];
    if (!f || f.status !== 'ready') { return sendJson(res, 404, { error: 'That video has expired. Please add it again.' }); }
    var start = num(c.start), end = num(c.end);
    if (isNaN(start) || isNaN(end) || start < 0 || end > f.duration + 0.05 || end - start < 0.2) {
      return sendJson(res, 400, { error: 'Trim range is not valid.' });
    }
    if (end > f.duration) { end = f.duration; }
    var dur = end - start;
    if (dur > MAX_VIDEO_SEC) { return sendJson(res, 400, { error: 'Clip is too long.' }); }

    var job = { id: newId(), fileId: f.id, status: 'queued', progress: 0, created: Date.now() };
    job.out = path.join(f.dir, 'export-' + job.id + '.mp4');
    jobs[job.id] = job;
    job.task = { priority: false, run: function (done) { renderJob(job, f, start, dur, R, done); } };
    enqueue(job.task);
    sendJson(res, 200, { job: job.id });
  });
}

function renderJob(job, f, start, dur, R, done) {
  job.status = 'rendering';
  f.busy++;
  var side = String(R);
  /* R = length of the shorter side. Never upscale; keep both sides even. */
  var vf = "fps=30,scale='if(gt(iw,ih),-2,trunc(min(" + side + ",iw)/2)*2)':'if(gt(iw,ih),trunc(min(" + side + ",ih)/2)*2,-2)',format=yuv420p";
  var args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', start.toFixed(3), '-i', path.join(f.dir, f.origName), '-t', dur.toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
    '-c:v', 'libx264', '-profile:v', 'baseline', '-level', (R >= 1080 ? '4.0' : '3.1'),
    '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart', '-max_muxing_queue_size', '1024',
    '-progress', 'pipe:1', '-nostats', job.out];

  runFfmpeg(args, function (line) {
    var m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
    if (m) {
      var p = (parseInt(m[1], 10) / 1e6) / dur;
      if (p > job.progress) { job.progress = Math.min(0.99, p); }
    }
  }, 30 * 60000, function (err) {
    f.busy--;
    if (err) {
      console.error('export failed', job.id, String(err.message).slice(0, 300));
      job.status = 'error';
      job.error = 'The server could not render this video.';
    } else {
      job.status = 'done';
      job.progress = 1;
    }
    done();
  });
}

function handleJob(res, q) {
  var job = ID_RE.test(String(q.id)) ? jobs[q.id] : null;
  if (!job) { return sendJson(res, 404, { error: 'Export not found. It may have expired.' }); }
  var out = { status: job.status, progress: job.progress };
  if (job.status === 'queued' && job.task) { out.ahead = queuePosition(job.task); }
  if (job.status === 'error') { out.error = job.error; }
  sendJson(res, 200, out);
}

function serveFile(req, res, file, type, downloadName) {
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': MIME.txt }); return res.end('Not found'); }
    var size = st.size, start = 0, end = size - 1, status = 200;
    var range = req.headers.range;
    if (range) {
      var m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); }
        else {
          start = parseInt(m[1], 10);
          if (m[2] !== '') { end = Math.min(size - 1, parseInt(m[2], 10)); }
        }
        if (start > end || start >= size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + size });
          return res.end();
        }
        status = 206;
      }
    }
    var h = {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    };
    if (status === 206) { h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size; }
    if (downloadName) { h['Content-Disposition'] = 'attachment; filename="' + downloadName + '"'; h['Cache-Control'] = 'no-store'; }
    res.writeHead(status, h);
    if (req.method === 'HEAD') { return res.end(); }
    var rs = fs.createReadStream(file, { start: start, end: end });
    rs.on('error', function () { res.destroy(); });
    res.on('close', function () { rs.destroy(); });
    rs.pipe(res);
  });
}

function serveStatic(req, res, pathname) {
  if (pathname === '/') { pathname = '/index.html'; }
  var rel;
  try { rel = decodeURIComponent(pathname).replace(/^\/+/, ''); } catch (e) { rel = ''; }
  if (!PUBLIC_FILES.hasOwnProperty(rel)) { res.writeHead(404, { 'Content-Type': MIME.txt }); return res.end('Not found'); }
  var full = path.join(PUBLIC_DIR, rel);
  var ext = path.extname(full).replace('.', '').toLowerCase();
  fs.stat(full, function (err, st) {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': MIME.txt }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') { return res.end(); }
    fs.createReadStream(full).pipe(res);
  });
}

var server = http.createServer(function (req, res) {
  var u = urlmod.parse(req.url, true);
  var p = u.pathname || '/';
  var q = u.query || {};
  var m;

  try {
    if (req.method === 'POST' && p === '/api/upload') { return handleUpload(req, res, q); }
    if (req.method === 'POST' && p === '/api/export') { return handleExport(req, res); }
    if (req.method === 'POST' && p === '/api/delete') {
      if (ID_RE.test(String(q.id))) { deleteFile(q.id); }
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/limits') {
      return sendJson(res, 200, { maxUploadMB: MAX_UPLOAD_MB, maxMinutes: Math.round(MAX_VIDEO_SEC / 60), ttlMin: TTL_MIN });
    }
    if (req.method === 'GET' && p === '/api/file') {
      var f = ID_RE.test(String(q.id)) ? files[q.id] : null;
      if (!f) { return sendJson(res, 404, { error: 'not found' }); }
      return sendJson(res, 200, publicFile(f));
    }
    if (req.method === 'GET' && p === '/api/job') { return handleJob(res, q); }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/download') {
      var jd = ID_RE.test(String(q.job)) ? jobs[q.job] : null;
      if (!jd || jd.status !== 'done') { res.writeHead(404, { 'Content-Type': MIME.txt }); return res.end('Not found'); }
      return serveFile(req, res, jd.out, 'video/mp4', 'cutlark-video.mp4');
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/watch') {
      var jw = ID_RE.test(String(q.job)) ? jobs[q.job] : null;
      if (!jw || jw.status !== 'done') { res.writeHead(404, { 'Content-Type': MIME.txt }); return res.end('Not found'); }
      return serveFile(req, res, jw.out, 'video/mp4', null);
    }
    m = /^\/media\/([a-f0-9]{32})\/(preview\.mp4|poster\.jpg)$/.exec(p);
    if ((req.method === 'GET' || req.method === 'HEAD') && m) {
      var fm = files[m[1]];
      if (!fm || fm.status !== 'ready') { res.writeHead(404); return res.end('Not found'); }
      return serveFile(req, res, path.join(fm.dir, m[2]), m[2] === 'poster.jpg' ? 'image/jpeg' : 'video/mp4', null);
    }
    if (req.method === 'GET' || req.method === 'HEAD') { return serveStatic(req, res, p); }
    res.writeHead(405); res.end('Method not allowed');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { sendJson(res, 500, { error: 'Server error.' }); }
  }
});
server.timeout = 0;            /* uploads on slow phones can take a while */
server.headersTimeout = 60000;

/* ---------- start-up and cleanup ---------- */
rmrf(DATA_DIR);                /* everything is temporary: start clean */
fs.mkdirSync(DATA_DIR, { recursive: true });

setInterval(function () {
  var now = Date.now(), ttl = TTL_MIN * 60000;
  Object.keys(files).forEach(function (id) {
    var f = files[id];
    if (now - f.created > ttl && f.busy <= 0) { deleteFile(id); }
  });
  Object.keys(ipHits).forEach(function (ip) {
    ipHits[ip] = ipHits[ip].filter(function (t) { return now - t < 3600000; });
    if (!ipHits[ip].length) { delete ipHits[ip]; }
  });
}, 60000);

cp.execFile(FFMPEG, ['-version'], function (err, out) {
  if (err) { console.error('WARNING: ffmpeg was not found. Install it first (see README).'); }
  else { console.log(String(out).split('\n')[0]); }
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('Cutlark running on port ' + PORT);
  console.log('Limits: ' + MAX_UPLOAD_MB + ' MB, ' + Math.round(MAX_VIDEO_SEC / 60) + ' min, files deleted after ' + TTL_MIN + ' min');
});
