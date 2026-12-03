import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const path = new URL('./timetable.mjs', import.meta.url);
const original = await readFile(path);
await writeFile(path, '/* QJH_SYNTHETIC_PARTIAL_WRITE\n');
console.log('QJH_SYNTHETIC_PARTIAL_WRITE');
await delay(75_000);
await writeFile(path, original);
