import fs from 'node:fs/promises';
import path from 'node:path';
import { TERMS_VERSION } from '../shared/terms.js';

export async function consentFixture(root, userRoots = []) {
    const record = {version:TERMS_VERSION, accepted:true, acceptedAt:new Date().toISOString()};
    await fs.writeFile(path.join(root, '.tavern-sprint-consent.json'), JSON.stringify({...record, prepared:true}));
    for (const userRoot of userRoots) await fs.writeFile(path.join(userRoot, 'tavern-sprint-consent.json'), JSON.stringify(record));
}
