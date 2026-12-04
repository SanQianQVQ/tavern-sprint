#!/usr/bin/env node
import path from 'node:path';
import { removePatch } from '../server/patch.js';

const root = process.argv[2];
if (!root) {
    console.error('Usage: node tools/uninstall.js /absolute/path/to/SillyTavern\nStop SillyTavern, run this command, then remove its TavernSprint server plugin before restarting.');
    process.exitCode = 1;
} else {
    await removePatch(path.resolve(root), {preserveUpdater:process.env.TAVERN_SPRINT_UPDATE_APPLY === '1'});
    console.log('TavernSprint source adapters removed. Remove the server plugin before restarting to prevent reinstalling it.');
}
