FROM node:22-bookworm-slim

# 用只认文字的模型（AI_IMAGES=ocr）时，图片先用 tesseract 转文字
RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 700 -o node -g node /data

WORKDIR /app
COPY package.json server.mjs store.mjs tax.mjs ai.mjs actions.mjs auth.mjs backup.mjs restore.mjs import-seed.mjs ./
COPY public/ ./public/

USER node
CMD ["node", "--no-warnings=ExperimentalWarning", "server.mjs"]
