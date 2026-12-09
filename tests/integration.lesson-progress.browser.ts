import { chromium, expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { recognizePriorLearning } from '../src/server/prior-learning';
import { priorTargets } from '../src/shared/prior-learning';
import { learningParts } from '../src/shared/learning';
import { createApp } from '../src/server/app';
import { connectDatabase } from '../src/server/db';
import { createLink, consumeLink } from '../src/server/auth';
import { loadCourse } from '../src/server/course';
import { disposableDatabase } from './helpers/disposable-database';
import { nextFixtureIp } from './helpers/fixture-ip';

const url = process.env.JAPANESE_INTEGRATION_DATABASE_URL;
if (!url || !disposableDatabase(new URL(url))) throw new Error('Disposable local test DB required');
const db=connectDatabase(url), course=loadCourse(), dist=resolve(import.meta.dir,'../dist');
const output=resolve(import.meta.dir,'../test-results/lesson-progress-video'); mkdirSync(output,{recursive:true});
let app: ReturnType<typeof createApp>;
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
  const path=new URL(request.url).pathname;
  if(path.startsWith('/api/'))return app.fetch(request);
  const file=resolve(dist,'.'+decodeURIComponent(path==='/'?'/index.html':path));
  if(!file.startsWith(dist+'/'))return new Response('Not found',{status:404});
  const asset=Bun.file(file);return await asset.exists()?new Response(asset):new Response('Not found',{status:404});
}});
const base=server.url.origin;
app=createApp({database:db,course,config:{DATABASE_URL:url,BETTER_AUTH_SECRET:crypto.randomUUID()+crypto.randomUUID(),APP_URL:base,HOST:'127.0.0.1',PORT:server.port!}});
const browser=await chromium.launch({channel:'chrome',headless:true}), users:string[]=[],emails:string[]=[],errors:string[]=[];
const snap=(page:Page)=>page.evaluate(()=> (window as any).__ALBUM__.snapshot());
async function click(page:Page,id:string) {
  // Canvas controls exist before account settings finish loading, while the
  // startup overlay still intercepts real pointer input.
  await page.locator('#startup').waitFor({state:'hidden'});
  // Audio can publish an unrelated frame while a click is in flight. Wait for
  // that frame before reading targets and for the click's frame before returning.
  const settled=()=>page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await settled();
  let before:any;
  try {
    const handle=await page.waitForFunction(id=>{
      const state=(window as any).__ALBUM__?.snapshot(),control=state?.controls?.find((c:any)=>c.id===id&&c.enabled);
      return control?{renderCount:state.renderCount,control}:null;
    },id);
    before=await handle.jsonValue();await handle.dispose();
  } catch(error) {
    const state=await snap(page);
    console.error('Unavailable review control',id,JSON.stringify({page:state.page,controls:state.controls,review:state.review}));
    throw error;
  }
  const control=before.control;
  await page.mouse.click(control.rect.x+control.rect.width/2,control.rect.y+control.rect.height/2,{delay:60});
  await page.waitForFunction(renderCount=>(window as any).__ALBUM__.snapshot().renderCount>renderCount,before.renderCount);
  await settled();
}
try {
  for(const width of [390,1280]) {
    const context=await browser.newContext({viewport:{width,height:844},reducedMotion:'reduce',extraHTTPHeaders:{'x-forwarded-for':nextFixtureIp()}});
    const email=`lesson-video-${crypto.randomUUID()}@example.test`,password='Lesson-video-local-fixture!';emails.push(email);
    const link=await createLink(db,'invite',email,null);await consumeLink(db,'invite',link.token,password,'Lesson video');
    const [user]=await db.sql`select id from users where email=${email}`;users.push(user.id);
    expect((await context.request.post(base+'/api/auth/sign-in/email',{headers:{origin:base},data:{email,password}})).status()).toBe(200);
    const route=course.learning!.find(r=>r.lessonId==='marugoto.starter-a1.lesson.03')!;
    const parts=learningParts(route),partIndex=parts.findIndex(p=>p.some(s=>s.kind==='video')),first=parts[partIndex]!,index=first.findIndex(s=>s.kind==='video'),target=first[index]!;
    expect(index).toBeGreaterThan(0);
    const seed={partIndex,pendingStepIds:first.slice(index).map(s=>s.id),completedStepIds:[...parts.slice(0,partIndex).flat(),...first.slice(0,index)].map(s=>s.id),recallPolicy:'recall-v1'};
    await db.sql`insert into learning_states(user_id,lesson_id,route_version,version,state) values(${user.id},${route.lessonId},${route.version},1,${seed})`;
    await recognizePriorLearning(db,user.id,course,{requestId:crypto.randomUUID(),selection:{targets:priorTargets(course,{lessonId:route.lessonId,scope:'main'})}});
    const schedules=()=>db.sql`select item_id,mode,version,card,due from review_states where user_id=${user.id} order by item_id,mode`;
    const before=await schedules(),page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    // Playback of official sources is checked separately; this check proves the real Canvas route exposes the embedded player.
    await context.route('https://a1.marugotoweb.jp/**',r=>r.abort());
    await page.goto(base+'/?lesson='+route.lessonId);
    await click(page,'book-learn');
    await page.waitForFunction(()=> (window as any).__ALBUM__?.snapshot().guided.step?.kind==='video');
    await expect(page.locator('video:visible')).toHaveCount(1);
    expect(await page.locator('video:visible').evaluate((v:HTMLVideoElement)=>v.playsInline)).toBe(true);
    expect((await snap(page)).controls.some((c:any)=>c.id==='video-play')).toBe(true);
    await page.screenshot({path:`${output}/embedded-${width}.png`});
    await click(page,'video-skip');
    await page.waitForFunction(id=> (window as any).__ALBUM__?.snapshot().guided.step?.id!==id,target.id);
    const [saved]=await db.sql`select state from learning_states where user_id=${user.id} and lesson_id=${route.lessonId}`;
    expect(saved.state.completedStepIds).toContain(target.id);
    expect(await schedules()).toEqual(before);
    expect(await db.sql`select 1 from review_attempts where user_id=${user.id}`).toHaveLength(0);
    await context.close();
  }
  expect(errors).toEqual([]);
  console.log('PASS Canvas embedded lesson video at 390/1280px; next step saved; SRS unchanged');
} catch (error) {
  console.error(error);throw error;
} finally {
  await browser.close();server.stop(true);
  for(const id of users)await db.sql`delete from users where id=${id}`;
  for(const email of emails)await db.sql`delete from access_links where email=${email}`;
  await db.sql.close();
}
