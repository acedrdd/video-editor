FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js index.html style.css app.js ./
ENV NODE_ENV=production TRUST_PROXY=1 DATA_DIR=/tmp/cutlark-data
EXPOSE 3000
CMD ["node", "server.js"]
