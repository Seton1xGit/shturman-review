import {build} from 'esbuild';
await build({entryPoints:['tests/desktop-ui/entry.tsx'],bundle:true,outdir:'.next/desktop-ui-bundle',platform:'browser',format:'esm',jsx:'automatic',minify:true,banner:{js:'globalThis.process={env:{NODE_ENV:"production"},browser:true};'},define:{'process.env.NODE_ENV':'"production"'},loader:{'.css':'local-css'}});
console.log('Bundled actual product React connection and noVNC components');
