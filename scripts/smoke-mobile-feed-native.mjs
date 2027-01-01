import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';

const [executable,feedDir,mode,previous]=process.argv.slice(2);
const hosted=feedDir==='--hosted';
if(!executable||!feedDir||(hosted?process.argv.length!==4:mode&&mode!=='--automatic'))
  throw Error('Supply the executable followed by --hosted or a feed directory [--automatic [previous cache file]].');
const automatic=mode==='--automatic';
const root=path.resolve(import.meta.dirname,'..','.mobile-scoring-work','audit');
const created=await fs.mkdir(root,{recursive:true});
const audit=await fs.realpath(root);
const isolated=await fs.mkdtemp(path.join(audit,'native-mobile-'));
const data=path.join(isolated,'data'),catalog=path.join(data,'optimizer-catalog');
const active=path.join(catalog,'mobile-last-good.json');
const backup=path.join(catalog,'mobile-last-good.bak');
const incoming=path.join(catalog,'mobile-update.json');
const read=filename=>fs.readFile(filename,'utf8').then(JSON.parse);
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
try{
  await smoke();
}finally{
  const directory=await fs.realpath(isolated);
  assert.ok(directory===isolated&&path.dirname(directory)===audit&&/^native-mobile-\w{6}$/.test(path.basename(directory)),
    'Refusing to remove an unexpected audit path.');
  await fs.rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  if(created)await fs.rmdir(root).catch(error=>{
    if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;
  });
}

async function smoke(){
  let expectedId,previousId;
  if(!hosted){
    await fs.mkdir(catalog,{recursive:true});
    for(const file of ['mobile-feed.json','mobile-update.json'])
      await fs.copyFile(path.join(feedDir,file),path.join(catalog,file));
    expectedId=sha256(await fs.readFile(incoming));
    previousId=previous?(await read(previous)).id:null;
    if(previousId===expectedId)throw Error('The previous and incoming releases must differ.');
    if(previous)await fs.copyFile(previous,active);
    await fs.writeFile(path.join(data,'workspace.json'),JSON.stringify({
      schema:1,revision:0,profiles:[],values:{
        game_id:'hololive-dreams',account:'main',accounts:'[]',catalog_updates:automatic?'true':'false',
      },
    }));
  }
  const socket=net.createServer();
  await new Promise((resolve,reject)=>socket.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const child=spawn(path.resolve(executable),[],{windowsHide:true,stdio:'ignore',env:{...process.env,
    HOLODORI_DATA_DIR:data,WEBVIEW2_USER_DATA_FOLDER:path.join(isolated,'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});
  let spawnError;
  const finished=new Promise(resolve=>child.once('close',resolve).once('error',error=>{spawnError=error;}));
  let browser,page;
  try {
    const endpoint=`http://127.0.0.1:${port}`;
    for(let attempt=0;attempt<60&&!browser;attempt++){
      if(spawnError)throw spawnError;
      if(child.exitCode!==null)throw Error('The isolated app exited before WebView was available. Close any other Planner instance first.');
      if(await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(600)}).then(response=>response.ok).catch(()=>false))
        browser=await chromium.connectOverCDP(endpoint);
      else await delay(500);
    }
    assert.ok(browser,'The isolated WebView did not open.');
    const [context]=browser.contexts();
    page=context.pages()[0]??await context.waitForEvent('page',{timeout:15000});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await waitForDesktop(page);
    if(hosted)return await verifyHosted(page,errors);
    const result=automatic?await (async()=>{
      const deadline=Date.now()+60000;
      while(Date.now()<deadline){
        if((await read(active).catch(()=>null))?.id===expectedId)return {id:expectedId};
        await new Promise(resolve=>setTimeout(resolve,500));
      }
      const status=await page.evaluate(async()=>{
        const desktop=window.__holodoriDesktop;
        const boot=await window.__TAURI__.core.invoke('desktop_bootstrap');
        return {route:location.pathname,hidden:document.hidden,bootCatalog:!!boot.catalog,
          updates:localStorage.getItem('catalog_updates'),state:desktop.settingsState.catalog};
      });
      throw Error('The normal startup update check did not activate the signed release. '+JSON.stringify({status,errors}));
    })():await page.evaluate(async()=>{
      const invoke=window.__TAURI__.core.invoke;
      const staged=await invoke('desktop_mobile_scoring_stage');
      if(!staged)throw Error('No native feed candidate was staged.');
      const {id,publicKey,json}=staged;
      const url=URL.createObjectURL(new Blob([json],{type:'application/json'}));
      try{
        const revision=await new Promise((resolve,reject)=>{
          const worker=new Worker('/app/team-optimizer-worker.js',{type:'module'});
          const finish=(callback,value)=>{clearTimeout(timer);worker.terminate();callback(value);};
          const timer=setTimeout(()=>finish(reject,Error('Native scoring verification timed out.')),15000);
          worker.onerror=error=>finish(reject,Error(error.message||'Native scoring worker failed'));
          worker.onmessage=({data})=>{
            if(data.type==='validated')finish(resolve,data.revision);
            if(data.type==='error')finish(reject,Error(data.message));
          };
          worker.postMessage({type:'validate-mobile-scoring',source:{id,publicKey,url}});
        });
        await invoke('desktop_mobile_scoring_commit',{id,publicKey});
        return {id,revision,active:(await invoke('desktop_mobile_scoring_read'))?.id,
          unchanged:(await invoke('desktop_mobile_scoring_stage'))===null};
      }finally{URL.revokeObjectURL(url);}
    });
    if(!automatic)assert.ok(result.revision>=1&&result.id===result.active&&result.unchanged);
    if(previous)assert.equal((await read(backup)).id,previousId);
    else await fs.copyFile(active,backup);
    await fs.rename(incoming,incoming+'.offline');
    await fs.writeFile(active,'invalid');
    assert.equal(await page.evaluate(async()=>{
      return (await window.__TAURI__.core.invoke('desktop_mobile_scoring_read'))?.id;
    }),previousId??result.id);
    console.log(automatic
      ? 'PASS Normal Windows startup activated the signed release, and the offline backup recovered after cache corruption.'
      : 'PASS Windows native stage, Ed25519 verification, commit, unchanged check, and corrupt-cache recovery.');
  }finally{
    if(page&&!page.isClosed()){
      await Promise.race([page.evaluate(()=>window.__holodoriDesktop?.requestClose()).catch(()=>{}),delay(2000)]);
      await Promise.race([finished,delay(3000)]);
    }
    await browser?.close().catch(()=>{});
    if(child.pid&&child.exitCode===null)child.kill();
    await finished;
  }
}

async function waitForDesktop(page){
  await page.waitForFunction(()=>!!window.__holodoriDesktop,undefined,{timeout:15000});
  const directory=await page.evaluate(async()=>{
    await window.__holodoriDesktop.ready;
    return window.__holodoriDesktop.settingsState.dataDir;
  });
  assert.equal(path.resolve(directory),data,'Expected a fresh isolated Planner workspace.');
}

async function verifyHosted(page,errors){
  // No pre-seeded feed, workspace, or cache. The normal startup timer alone
  // has to find, verify and commit the hosted release before we run a search.
  const deadline=Date.now()+120000;
  while(!await fs.stat(active).catch(error=>{
    if(error.code!=='ENOENT')throw error;
    return null;
  })){
    if(Date.now()>deadline){
      const state=await page.evaluate(()=>window.__holodoriDesktop.settingsState.catalog);
      throw Error('Automatic hosted Mobile activation timed out. '+JSON.stringify({state,errors}));
    }
    await delay(500);
  }
  const {id,json,publicKey}=await read(active);
  assert.equal(sha256(json),id);
  assert.equal(Buffer.from(publicKey,'base64').length,32);
  const release=JSON.parse(JSON.parse(json).payload);
  assert.ok(Number.isSafeInteger(release.revision)&&release.revision>=28,'Expected the hosted Lucky Loud release or newer.');
  const mobileFiles=async()=>(await fs.readdir(catalog)).filter(file=>file.startsWith('mobile-'));
  assert.deepEqual(await mobileFiles(),[path.basename(active)],'Unexpected local feed or staged Mobile duplicate.');
  const initial=(await fs.stat(active)).mtimeMs;
  await page.waitForFunction(async id=>(await window.__holodoriDesktop.optimizerWorkspaceSource())?.mobile?.id===id,
    id,{timeout:15000,polling:250});
  const scores=await scoreLuckyLoud(page,id,release,['easy','normal','hard','expert']);
  assert.equal(await page.evaluate(async()=>(await window.__TAURI__.core.invoke('desktop_mobile_scoring_stage'))===null),true,
    'Rechecking an unchanged feed should not stage it again.');
  assert.equal((await fs.stat(active)).mtimeMs,initial);
  assert.deepEqual(await mobileFiles(),[path.basename(active)]);
  console.log('PASS Hosted Mobile revision '+release.revision+' activated on a clean install. Lucky Loud '+JSON.stringify(scores));

  // A second launch normally has a .bak after the next release. Simulate
  // loss of the primary without ever overwriting the only verified copy.
  await page.evaluate(async()=>{
    localStorage.setItem('catalog_updates','false');
    await window.__holodoriDesktop.flush();
  });
  await fs.rename(active,backup);
  await page.context().route(/^https?:\/\/(?!([\w-]+\.)?localhost[/:])/i,route=>route.abort('internetdisconnected'));
  await page.reload({waitUntil:'domcontentloaded',timeout:30000});
  await waitForDesktop(page);
  assert.equal(await page.evaluate(()=>localStorage.getItem('catalog_updates')),'false');
  assert.equal(await page.evaluate(async()=>(await window.__TAURI__.core.invoke('desktop_mobile_scoring_read'))?.id),id);
  const recovered=await scoreLuckyLoud(page,id,release,['expert']);
  assert.deepEqual(recovered.expert,scores.expert);
  assert.deepEqual(errors,[]);
  console.log('PASS Unchanged check, no duplicate files and matching cached Expert scores after offline recovery.');
}

async function scoreLuckyLoud(page,id,release,difficulties){
  // Use the five-card synthetic fixture in memory. Nothing is imported or
  // saved into the workspace. Search uses the same source as the actual UI.
  const {seed,capture}=await read(path.resolve(import.meta.dirname,'../evidence/team-optimizer/reference/score-synthetic-search.json'));
  const {leaderChar,outfitId}=capture.result.flatMap(shard=>shard.results??[])[0];
  const input={
    objective:'score',reviewedMobile:true,useBoards:false,resultLimit:1,
    cards:Object.entries(seed.cardCollection).map(([cardId,card])=>({cardId,
      level:cardId.includes('-3-')?60:card.level,potentialUpgradeCount:card.bloom})),
    members:Object.entries(seed.ownedHolomems).map(([characterId,level])=>({characterId,level})),
    dreamRank:seed.dreamRank,memoryCount:seed.memoryCount,options:{leaderMode:'fixed',leaderChar,outfitId},
  };
  const scores=await page.evaluate(async({id,input,difficulties})=>{
    const source=await window.__holodoriDesktop.optimizerWorkspaceSource();
    if(source?.mobile?.id!==id)throw Error('The optimizer did not select the activated Mobile release.');
    const worker=new Worker('/app/team-optimizer-worker.js',{type:'module'});
    const ask=(message,type)=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error(message.type+' timed out')),45000);
      worker.onerror=error=>{clearTimeout(timer);reject(Error(error.message||'Desktop optimizer worker failed'));};
      worker.onmessage=({data})=>{
        if(data.type!==type&&data.type!=='error')return;
        clearTimeout(timer);
        if(data.type==='error'||data.error)reject(Error(data.error||data.message));
        else resolve(data);
      };
      worker.postMessage(message);
    });
    try{
      const results={};
      for(const difficulty of difficulties){
        const chartKey='m0738_'+difficulty;
        const run=await ask({type:'search',source,input:{...input,chartKey}},'result');
        const team=run.results?.[0];
        if(run.scoringModel!=='mobile'||!team?.reviewedScore)throw Error(chartKey+' missed Mobile scoring. '+JSON.stringify(run.notes));
        const preview=await ask({type:'review-details',request:1,stream:true,team,chartKey,pc:false},'review-details');
        if(preview.backend!=='reviewed-mobile'||preview.chart.key!==chartKey||preview.score!==team.score||
          preview.maxScore!==team.maxScore||preview.score!==team.reviewedScore.average||preview.maxScore!==team.reviewedScore.maximum)
          throw Error('Mobile search and preview disagree on '+chartKey);
        results[difficulty]={average:team.score,maximum:team.maxScore,hash:preview.chart.events.officialHash,notes:preview.chart.notes};
      }
      return results;
    }finally{worker.terminate();}
  },{id,input,difficulties});
  for(const difficulty of difficulties){
    const {average,maximum,notes,hash}=scores[difficulty];
    assert.ok(average>0&&maximum>=average);
    assert.equal(notes,{easy:272,normal:472,hard:630,expert:865}[difficulty]);
    assert.equal(hash,release.denominators.charts['m0738_'+difficulty].officialChartHash);
  }
  return scores;
}
