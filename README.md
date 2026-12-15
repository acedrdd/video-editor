# Cutlark - Stage 1 (flat files)

Files: server.js, index.html, style.css, app.js, package.json, Dockerfile

Run in Termux:  pkg install nodejs ffmpeg  then  node server.js
Open http://YOUR-WIFI-IP:3000 on the other phone.

Host on Render: New > Web Service > this repo > Runtime Docker > Free plan.
Env settings: MAX_UPLOAD_MB, MAX_VIDEO_SEC, TTL_MIN, FF_CONCURRENCY
