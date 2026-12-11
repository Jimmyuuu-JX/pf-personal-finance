import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createAi } from '../ai.mjs';

function whitePng(width, height) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const rows = Buffer.alloc((width + 1) * height, 255);
  for (let row = 0; row < height; row += 1) rows[row * (width + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function capture(mode) {
  const received = [];
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const part of incoming) chunks.push(part);
    received.push(JSON.parse(Buffer.concat(chunks)));
    outgoing.writeHead(200, { 'Content-Type': 'application/json' });
    outgoing.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"summary":"好","actions":[]}\n```' } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ai = createAi({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: 'k', model: 'm', images: mode });
  const result = await ai.extract({ text: '截图', images: [{ mime: 'image/png', data: whitePng(120, 60) }], context: { today: '2026-12-12', accounts: [] } });
  server.close();
  return { result, body: received[0] };
}

test('能看图的模型直接收图片', async () => {
  const { result, body } = await capture('vision');
  assert.equal(result.summary, '好');
  assert.equal(body.messages[1].content[1].type, 'image_url');
});

const hasTesseract = spawnSync('tesseract', ['--version']).status === 0;
test('只认文字的模型先 OCR，只发文字', { skip: !hasTesseract && '没装 tesseract' }, async () => {
  const { body } = await capture('ocr');
  assert.equal(typeof body.messages[1].content, 'string');
  const payload = JSON.parse(body.messages[1].content);
  assert.equal(payload.images_ocr.length, 1);
  assert.match(payload.ocr_note, /OCR/);
});
