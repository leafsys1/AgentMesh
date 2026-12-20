FROM node:24.20.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY apps ./apps
COPY packages ./packages
COPY dist ./dist
COPY integrations ./integrations
COPY docs ./docs
COPY deploy/docker-entrypoint.sh /usr/local/bin/agentmesh-entrypoint.sh
RUN chmod +x /usr/local/bin/agentmesh-entrypoint.sh
EXPOSE 18888
HEALTHCHECK --interval=10s --timeout=5s --retries=12 \
  CMD node -e 'fetch("http://127.0.0.1:"+(process.env.HUB_PORT||18888)+"/healthz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'
ENTRYPOINT ["/usr/local/bin/agentmesh-entrypoint.sh"]
