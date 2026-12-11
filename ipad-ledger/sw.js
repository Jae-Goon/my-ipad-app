const C='ledger-v45';
const APP='./jd_ledger.html';
self.addEventListener('install',event=>event.waitUntil(caches.open(C).then(cache=>cache.addAll([APP,'./supabase-sync.js','./manifest.webmanifest','./icon.svg','./icon.png']))));
self.addEventListener('activate',event=>event.waitUntil((async()=>{const keys=await caches.keys();await Promise.all(keys.filter(key=>key.startsWith('ledger-')&&key!==C).map(key=>caches.delete(key)));await self.clients.claim()})()));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.hostname.endsWith('.supabase.co'))return;
  const isAppPage=event.request.mode==='navigate'||url.pathname.endsWith('.html');
  if(isAppPage){
    event.respondWith(fetch(event.request).then(response=>{if(response.ok){const copy=response.clone();caches.open(C).then(cache=>cache.put(event.request,copy))}return response}).catch(async()=>{const cache=await caches.open(C);return await cache.match(event.request)||await cache.match(APP)}));
    return;
  }
  event.respondWith(caches.open(C).then(async cache=>await cache.match(event.request)||fetch(event.request).then(response=>{if(response.ok)cache.put(event.request,response.clone());return response})));
});
