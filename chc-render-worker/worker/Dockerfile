# The screening render worker.
#
# Built from the repository root, so the encoding presets are the same file the
# interface reads:
#   docker build -f worker/Dockerfile -t chc-render .
#
# ffmpeg comes from Debian, which includes libzimg for the HDR tone map path.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY worker/package.json ./
RUN npm install --omit=dev

COPY worker/server.js worker/render.js worker/storage.js ./
COPY src/shared/renderPresets.js ./renderPresets.js

RUN mkdir -p /data/segments

ENV DATA_DIR=/data
ENV PORT=8080
ENV NODE_ENV=production

EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=10s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]