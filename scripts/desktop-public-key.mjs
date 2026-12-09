import { desktopPublicKey,desktopSigningKey } from '../browser-worker/desktop-capability.mjs';
// Only the public verification key is printed. The RPC key stays in the process.
console.log(desktopPublicKey(desktopSigningKey(process.env.BROWSER_RPC_KEY)));
