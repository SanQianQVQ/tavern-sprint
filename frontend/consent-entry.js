import { bootConsent } from './consent-bootstrap.js';

// Never await a user decision inside SillyTavern's extension module loader.
void bootConsent().catch(error => console.warn('[TavernSprint]', error));
