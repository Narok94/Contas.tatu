// Starts its own in-memory database. All records below are fictitious.
const {chromium}=require(process.argv[2] || 'playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {randomBytes,randomInt}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
(async()=>{
 const password=randomBytes(20).toString('base64url'),port=String(randomInt(20000,60000)),base=`http://127.0.0.1:${port}`;
 const out=path.join(require('node:os').tmpdir(),'contas-audit-validation');fs.mkdirSync(out,{recursive:true});
 const app=spawn(process.execPath,['node_modules/tsx/dist/cli.mjs','scripts/controlled-dev.ts','--isolated'],{env:{...process.env,CONTAS_TATU_TEST_PASSWORD:password,CONTAS_TATU_LOCAL_PORT:port},stdio:['ignore','pipe','pipe'],windowsHide:true});
 let browser;let stderr='';app.stderr.on('data',d=>stderr+=d);
 try {
  await new Promise((resolve,reject)=>{app.stdout.on('data',d=>{if(d.toString().includes('Controlled isolated'))resolve();});app.on('exit',()=>reject(new Error(stderr)));setTimeout(()=>reject(new Error('Server timeout: '+stderr)),60000).unref();});
  browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  const context=await browser.newContext({locale:'pt-BR',timezoneId:'America/Sao_Paulo',extraHTTPHeaders:{Origin:base}});
  const api=context.request;
  assert.equal((await api.get(base+'/api/auth/session')).headers()['x-contas-tatu-isolated'],'true');
  assert.equal((await api.post(base+'/api/auth/login',{data:{login:'henrique',password,remember:true}})).status(),200);
  const month='2026-10';
  const view=()=>api.get(base+'/api/finance?month='+month+'&view=state').then(r=>r.json());
  async function write(action,data){
    const res=await api.post(base+'/api/finance/commands',{data:{action,data,month,expectedRevision:(await view()).revision}});
    assert.equal(res.status(),200);return (await res.json()).state;
  }
  const account=(await write('simple.create',{name:'Conta fictícia',value:42})).simpleAccounts[0];
  const card=(await write('card.create',{name:'Cartão fictício'})).creditCards[0];
  await write('expense.create',{cardId:card.id,amount:21,description:'Compra fictícia'});
  // Compare complete HTTP responses on the same synthetic history and warmed local DB.
  for(let i=0;i<36;i++) {
    const m=(2023+Math.floor(i/12))+'-'+String(i%12+1).padStart(2,'0');
    const res=await api.post(base+'/api/finance/commands',{data:{action:'simple.create',month:m,
      data:{name:'Histórico '+i,value:i+1,paid:true},expectedRevision:(await view()).revision}});
    assert.equal(res.status(),200);
  }
  for(const query of ['','&view=state']) {
    const url=base+'/api/finance?month='+month+query;
    await api.get(url);
    const times=[];let bytes=0;
    for(let n=0;n<7;n++) {
      const start=performance.now();const response=await api.get(url);assert.ok(response.ok());
      bytes=(await response.body()).length;times.push(performance.now()-start);
    }
    console.log(query||'full','bytes',bytes,'median ms',times.sort((a,b)=>a-b)[3].toFixed(1));
  }
  const page=await context.newPage();
  await page.clock.setFixedTime(new Date('2026-10-15T12:00:00-03:00'));
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:860});
    await page.goto(base);
    if(width===390) await page.getByRole('button',{name:/^Contas Confira/}).click();
    else await page.locator('#tab-accounts').click();
    const tile=page.locator('#account-card-'+account.id);
    const toggle=tile.locator('[id^=btn-toggle-]');
    await toggle.click();await tile.locator('text=Pago').first().waitFor();
    const styles=()=>tile.evaluate(el=>({
      name:getComputedStyle(el.querySelector('.entry-details-title summary')).textDecorationLine,
      value:getComputedStyle(el.querySelector('.text-xl')).textDecorationLine,
      edge:getComputedStyle(el).borderLeftColor,
      overflow:document.documentElement.scrollWidth>innerWidth
    }));
    const paid=await styles();assert.equal(paid.name,'line-through');assert.equal(paid.value,'none');
    assert.equal(paid.overflow,false);
    await page.screenshot({path:path.join(out,'paid-'+width+'.png')});
    await toggle.click();await tile.getByText('Pendente',{exact:true}).waitFor();
    const pending=await styles();assert.equal(pending.name,'none');assert.notEqual(pending.edge,paid.edge);
    const edit=tile.locator('[id^=btn-edit-]');await edit.click();
    const dialog=page.getByRole('dialog',{name:'Editar Conta'});await dialog.waitFor();
    await page.keyboard.press('Tab');assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    assert.ok(await edit.evaluate(el=>el===document.activeElement));
    await page.locator('#btn-expand-card-'+card.id).click();
    await page.getByText('Data não informada',{exact:true}).first().waitFor();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: desktop e celular, pagamento e reversão, teclado, foco e extrato.');
 } finally {await browser?.close();app.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});
