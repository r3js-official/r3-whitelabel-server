import {readFileSync} from 'node:fs';

import {plugins} from './plugins/index.js';

/** The receiver's version (package.json), sent to R3 when pairing and shown by /_r3/health. */
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** What this receiver can do beyond serving files, sent at pairing: the plugins' capabilities (v1: none). */
export const CAPABILITIES = Object.freeze(plugins.map((p) => p.capability).filter(Boolean));

/** The pairing protocol this receiver speaks. */
export const PROTOCOL = 'r3-receiver/1';
