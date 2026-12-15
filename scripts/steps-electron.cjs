const {app, BrowserWindow} = require('electron');
const {readFile, writeFile, mkdir} = require('node:fs/promises');
const path = require('node:path');

const [fixture, output] = process.argv.slice(2);
app.setPath('userData', path.join(fixture, 'profile'));
app.disableHardwareAcceleration();
// Keep the host alive between cases. Each one gets a new renderer.
app.on('window-all-closed',()=>{});

app.whenReady().then(async () => {
  const {runBatchSteps} = await import('../src/step-batch.mjs');
  const {saveJson} = await import('../src/storage.mjs');
  const plan = JSON.parse(await readFile(path.join(output,'plan.json'),'utf8'));
  for (const row of plan.filter(item=>item.status === 'ready')) {
    const dir = path.join(output,'cases','case-'+row.id);
    await mkdir(dir,{recursive:true});
    const win = new BrowserWindow({show:false,width:1360,height:850,useContentSize:true,
      webPreferences:{offscreen:true,sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
    const wc = win.webContents;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    wc.on('will-navigate',event=>event.preventDefault());
    const errors = [];
    wc.on('console-message',(_event,level,message)=>{ if (level >= 3) errors.push(message); });
    try {
      await win.loadFile(path.join(fixture,'page.html'));
      const result = await runBatchSteps(row,{
        evaluate:expression=>wc.executeJavaScript(expression),
        capture:async name=>{
          let image = await wc.capturePage();
          for (let i=0; image.isEmpty() && i<10; i++) {
            wc.invalidate();
            await new Promise(resolve=>setTimeout(resolve,80));
            image = await wc.capturePage();
          }
          if (image.isEmpty()) { errors.push('截图为空 '+name); return null; }
          await writeFile(path.join(dir,name),image.toPNG());
          return name;
        }
      });
      if (errors.length) result.rendererErrors = errors.slice(-4);
      await saveJson(path.join(dir,'result.json'),result);
      console.log(row.id,result.execution,result.status,result.error || '');
    } finally {
      win.destroy();
    }
  }
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
