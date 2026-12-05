#!/usr/bin/env node
import { prepareStartup } from '../server/prepare-startup.js';

const root = process.argv[2];
if (!root || process.argv.length !== 3) {
    console.error('Usage: node tools/prepare-startup.js /absolute/path/to/SillyTavern\nConfirm deployment terms in the TavernSprint web page using a SillyTavern administrator account.');
    process.exitCode = 1;
} else {
    const outcomes = await prepareStartup(root);
    if (outcomes.consentRequired) console.error('Deployment confirmation is required. Start SillyTavern and open TavernSprint as an administrator to review and confirm in the web page. No optimization adapters were installed.');
    console.log(JSON.stringify(outcomes, null, 2));
    if (!outcomes.consentRequired && !outcomes.prepared) process.exitCode = 1;
}
