import { randomBytes } from 'node:crypto';
import { passwordHash } from './auth.mjs';

const password = randomBytes(18).toString('base64url');
console.log('登录密码（请保存到密码管理器）');
console.log(password);
console.log();
console.log('复制下行到服务器的 .env 文件');
console.log('LEDGER_PASSWORD_HASH=' + await passwordHash(password));
