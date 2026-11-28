import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'hololive-dist');
const shell = path.join(root, '.desktop-shell');
const outfits = path.join(dist, 'assets', 'outfits');
const chartArtwork = path.join(dist, 'assets', 'chart-artwork');
const soundtracks = path.join(dist, 'assets', 'team-optimizer', 'soundtracks');
const externalMedia=new Set([outfits,chartArtwork,soundtracks]);

// Web workers are loaded by URL. All other application modules are reached
// through the bundler's static or dynamic imports.
const {outputs}=JSON.parse(await fs.readFile(path.join(root,'evidence/hololive-build.json'),'utf8'));
const reachable=new Set();
function visit(name){
  if(reachable.has(name))return;
  if(!outputs[name])throw Error('Missing application build output: '+name);
  reachable.add(name);
  for(const entry of outputs[name].imports)if(!entry.external)visit(entry.path);
  if(outputs[name+'.LEGAL.txt'])reachable.add(name+'.LEGAL.txt');
}
for(const entry of ['main','team-optimizer-worker','outfit-decode-worker'])visit('hololive-dist/app/'+entry+'.js');
const assetFamilies=new Set(['achievements','boards','cards','fonts','game-inventory','leaderboards','materials',
  'members','outfit-updates','team-optimizer','ui']);
const html=await fs.readFile(path.join(dist,'index.html'),'utf8');
const styles=new Set([...html.matchAll(/href="\/(captured\/[\w-]+\.css)"/g)].map(match=>match[1]));
async function include(source){
  if(externalMedia.has(source))return false;
  const name=path.relative(dist,source).split(path.sep).join('/');
  if(name==='branding/logo.png')return false; // Lossless WebP is the runtime logo.
  const stat=await fs.lstat(source);
  if(stat.isSymbolicLink()||/(^|[./ _-])(?:bak|backup|copy|old|temp|tmp|test|debug)([./ _-]|$)/i.test(name))
    throw Error('Unexpected desktop payload: '+name);
  if(name.startsWith('app/') && stat.isFile()){
    const key='hololive-dist/'+name;
    if(!outputs[key]||stat.size!==outputs[key].bytes)throw Error('Stale or unknown application output: '+name);
    return reachable.has(key);
  }
  const isGameAsset=name.startsWith('assets/')&&assetFamilies.has(name.split('/')[1]);
  if(stat.isDirectory()){
    if(['','app','assets','branding','captured','img','img/flags','img/other'].includes(name)||isGameAsset)return true;
  }else if(stat.isFile()){
    if(name==='index.html'||name==='assets/outfit-waist-anchors.json'||/^branding\/(?:icon\.ico|logo\.webp)$/.test(name)||
      styles.has(name)||/^img\/(?:flags|other)\/[\w-]+\.svg$/.test(name))return true;
    if(isGameAsset&&(/\.(?:json|ico|png|webp|otf|wav|svg)$/.test(name)||
      /^assets\/team-optimizer\/(?:hdsolver\.(?:js|wasm)|optimizer-preview-lanes\.bin)$/.test(name)))return true;
  }
  throw Error('Unexpected desktop payload: '+name);
}

if (path.dirname(shell) !== root || path.basename(shell) !== '.desktop-shell')
  throw Error('Unexpected desktop staging directory.');
await fs.rm(shell, {recursive:true,force:true});
await fs.cp(dist, shell, {recursive:true,filter:include});
for(const key of reachable)await fs.access(path.join(shell,path.relative(dist,path.resolve(root,key))));
for(const media of [chartArtwork,soundtracks]){
  const fallback=path.join(shell,path.relative(dist,media));
  await fs.mkdir(fallback,{recursive:true});
  await fs.writeFile(path.join(fallback,'index.json'),'{}');
}
