FROM node:22-bookworm-slim

# Python нужен для предпросмотра Excel. LibreOffice можно добавить отдельно.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-openpyxl python3-xlrd ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY index.html icons.js server.mjs sheets.py google.mjs google-auth.mjs README.md LICENSE-lucide ./

RUN mkdir -p /app/data /app/secrets \
  && chown -R node:node /app

USER node
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    COOKIE_SECURE=true

EXPOSE 3000
VOLUME ["/app/data", "/app/secrets"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
