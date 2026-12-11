FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 700 -o node -g node /data

WORKDIR /app
COPY package.json server.mjs auth.mjs drafts.mjs backup.mjs restore.mjs ./
COPY public/ ./public/

USER node
CMD ["node", "server.mjs"]
