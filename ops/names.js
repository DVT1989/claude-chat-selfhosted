'use strict';
// Vriendelijke namen voor de diagnose-onderdelen (herstelpagina en mail).
const NAMES = { container: 'Containers', keten: 'Keten nginx, backend, database', claude: 'Claude CLI', oauth: 'Inloggen bij Claude', schijf: 'Schijfruimte', backup: 'Back-up', 'last-good': 'Laatst goede versie', schema: 'Databaseschema', selfupdate: 'Updates', meldingen: 'Meldingen', compose: 'Configuratie' };
const friendly = (a) => NAMES[a] || a;
module.exports = { NAMES, friendly };
