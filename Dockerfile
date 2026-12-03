# Folio web app. Build:  docker build -t folio .
# Run:   docker run -d -p 4300:4300 -v folio-data:/data -e FOLIO_PASSWORD='change me' folio
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    FOLIO_HOST=0.0.0.0 \
    FOLIO_PORT=4300 \
    FOLIO_DATA_DIR=/data \
    FOLIO_IN_DOCKER=1

WORKDIR /app

# Calibre's ebook-convert enables extra export formats (MOBI, AZW3, PDF, DOCX...). Optional:
# build with --build-arg WITH_CALIBRE=1 (adds ~400 MB).
ARG WITH_CALIBRE=0
RUN if [ "$WITH_CALIBRE" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends calibre && rm -rf /var/lib/apt/lists/*; fi

# Chromium lets sources load pages through a real browser (background mode; a container has no
# screen for the sign-in window). Optional: build with --build-arg WITH_BROWSER=1 (~300 MB).
ARG WITH_BROWSER=0
RUN if [ "$WITH_BROWSER" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-cjk && rm -rf /var/lib/apt/lists/*; fi
ENV FOLIO_BROWSER=/usr/bin/chromium

COPY package.json package-lock.json ./
COPY packages/engine/package.json packages/engine/
COPY packages/plugins/package.json packages/plugins/
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/testsite/package.json packages/testsite/
COPY packages/web/package.json packages/web/
RUN npm ci --include=dev --no-audit --no-fund

COPY . .
RUN npm run build:web

VOLUME ["/data"]
EXPOSE 4300
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4300/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "packages/server/src/main.ts"]
