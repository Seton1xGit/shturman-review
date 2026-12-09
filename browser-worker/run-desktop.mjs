import { createDesktopServer } from './desktop-server.mjs';
const desktop=createDesktopServer({publicKey:process.env.BROWSER_DESKTOP_PUBLIC_KEY});
desktop.server.listen(3112,'0.0.0.0');
let stopping=false;
async function stop() {if(stopping)return;stopping=true;await desktop.close();}
process.on('SIGTERM',()=>void stop().then(()=>process.exit(0),()=>process.exit(1)));
process.on('SIGINT',()=>void stop().then(()=>process.exit(0),()=>process.exit(1)));
