# YouTube TV leanback proxy — no dependencies, Node built-ins only.
# Built locally on the Pi (aarch64) and the Mac (arm64); multi-arch safe.
FROM node:22-bookworm-slim

WORKDIR /app

# The server has no npm dependencies, so there is no install step.
COPY package.json ./
COPY server.js ./
COPY auth.js ./
COPY watch-sync.js ./
COPY public ./public

ENV NODE_ENV=production \
    PORT=8500 \
    BIND=0.0.0.0

# Informational only: compose publishes LEANBACK_PORT -> 8500.
EXPOSE 8500

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "if(process.env.TLS_KEY)process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';const s=process.env.TLS_KEY?'https':'http';fetch(s+'://127.0.0.1:'+(process.env.PORT||8500)+'/__tt/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
