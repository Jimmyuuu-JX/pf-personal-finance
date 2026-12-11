FROM node:22-bookworm-slim

RUN install -d -m 700 -o node -g node /data

WORKDIR /app
COPY package.json server.mjs store.mjs tax.mjs ai.mjs actions.mjs auth.mjs backup.mjs restore.mjs import-seed.mjs ./
COPY public/ ./public/

USER node
CMD ["node", "--no-warnings=ExperimentalWarning", "server.mjs"]
