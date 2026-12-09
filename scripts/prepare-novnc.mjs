import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile,writeFile } from 'node:fs/promises';
import { dirname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const officialHash='c46dfefbf869eda0c6d06c5dd86c42e96fc8a77c125e91599a2cdf3841261564';
const original='        encs.push(encodings.pseudoEncodingExtendedClipboard);';
const replacement='        // Shturman: x11vnc 0.9.16/libvncserver 0.9.14 lacks the UTF-8 callback.\n        // Do not negotiate ExtendedClipboard; retain the standard Latin-1 fallback.\n        // Upstream diagnosis: https://github.com/LibVNC/libvncserver/pull/639';
const hash=text=>createHash('sha256').update(text).digest('hex');
export function compatibleNoVncSource(source) {
  if(source.includes(replacement)) {
    if(hash(source.replace(replacement,original))!==officialHash)throw Error('Prepared noVNC source differs from the verified release');
    return source;
  }
  if(hash(source)!==officialHash || source.split(original).length!==2)throw Error('noVNC source differs from the verified 1.7.0 release');
  return source.replace(original,replacement);
}
export async function prepareNoVnc(entry=createRequire(import.meta.url).resolve('@novnc/novnc')) {
  const packageJson=JSON.parse(await readFile(resolve(dirname(entry),'../package.json'),'utf8'));
  if(packageJson.name!=='@novnc/novnc' || packageJson.version!=='1.7.0')throw Error('Unapproved noVNC version');
  const source=await readFile(entry,'utf8'),prepared=compatibleNoVncSource(source);
  if(prepared!==source)await writeFile(entry,prepared,'utf8');
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await prepareNoVnc();console.log('noVNC 1.7.0: verified x11vnc clipboard compatibility');
}
