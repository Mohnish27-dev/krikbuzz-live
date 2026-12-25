// Prints a new VAPID key pair for .env. Changing the pair ends every existing
// subscription, so make it once for each site.
import { generateVapidKeys } from './webpush.js';

const { publicKey, privateKey } = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log(
  '# Also set VAPID_SUBJECT: mailto: and your email address, or the https:// URL of the site.',
);
