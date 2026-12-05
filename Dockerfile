FROM node:22-alpine

LABEL io.modelcontextprotocol.server.name="io.github.genworks/lisply-mcp" \
      org.opencontainers.image.title="Genworks Lisply MCP" \
      org.opencontainers.image.description="Model Context Protocol bridge connecting AI agents to Lisply-compliant Lisp environments (Genworks Gendl and Readymacs)." \
      org.opencontainers.image.source="https://github.com/genworks/lisply-mcp" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY scripts/ ./scripts/
COPY README.md COPYING.txt CORPUS.md BACKEND-REQS.md server.json ./

RUN chmod +x /app/scripts/mcp-wrapper.js

ENV NODE_ENV=production

ENTRYPOINT ["node", "/app/scripts/mcp-wrapper.js"]
