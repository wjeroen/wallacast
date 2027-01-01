// The browser button: a browser bookmark that saves the article open in the user's own browser,
// which can often read what the server cannot (a paywall, a login, a bot check). A bookmark can
// hold a small program, which runs on the page where it is tapped. One tap does the next step:
//   - on an article: saves it
//   - on the preview of a paid article: opens archive.ph's newest copy, in the same tab
//   - on that copy: saves it, under the article's own address (browserPageAddress in the backend)
//
// The page travels in the address the tab goes to (/share#page=, gzipped): browsers never send
// the part after # to a server. The app, where the user is signed in, reads it there (readShare
// in App.tsx) and sends it on. So the button holds no key, and the server has no door that is
// open to everyone. A message between two tabs or a form does not work everywhere: many news
// sites cut the link between tabs (tested 2026-12-26), and some block forms to other sites.
// In the app it is never called a bookmark, because that word means a marked paragraph there.

/** The part of the address after # that holds a page. */
export const PAGE_HASH = '#page=';

/** The most characters an unpacked page may have (the server refuses a page over 5 MB). */
const MAX_PAGE_CHARS = 12_000_000;

// Plain JavaScript for the site's own page: no imports, and no // comments, because the lines
// are joined. paywall() is 0 for an article that its site does not mark as paid, or that is
// long. A paid article with little text, or without its paid part, is surely a preview (2). In
// between (1) only the user can tell: the previews of the New York Times and The Atlantic hold
// as much text as a whole article of Axios.
// save() makes its copy in an empty document, where the site's own elements do not start to run.
// An image that the site loads late has its real address only in currentSrc. What is fixed on
// the screen (a cookie notice, a menu) stays out, unless it holds most of the page. Chrome
// refuses an address over 2 MB.
const PROGRAM = `(function(){
var d=document,l=location,h=l.href.split('#')[0];
function chars(q){
var n=0;
d.querySelectorAll(q).forEach(function(e){n+=e.textContent.replace(/\\s+/g,'').length});
return n
}
function paywall(){
var j='',q=[],m,r=/"cssSelector"\\s*:\\s*"([^"]+)"/g;
d.querySelectorAll('script[type="application/ld+json"]').forEach(function(e){j+=e.textContent});
if(!/"isAccessibleForFree"\\s*:\\s*"?false/i.test(j))return 0;
while(m=r.exec(j))q.push(m[1]);
try{if(q.length&&chars(q.join(','))<200)return 2}catch(e){}
var n=chars(d.querySelector('article,main')?'article p,main p':'p');
return n<1000?2:n<8000?1:0
}
function archived(){
var k=d.querySelector('link[rel="canonical"]');
if(k&&k.href&&new URL(k.href).hostname===l.hostname)h=k.href;
l.href='https://archive.ph/newest/'+h
}
async function save(){
try{
var c=d.implementation.createHTMLDocument('').importNode(d.documentElement,true);
var a=d.body.querySelectorAll('*'),b=c.querySelector('body').querySelectorAll('*'),n=d.body.innerText.length,r=[],i,s,g;
for(i=0;i<a.length;i++){
if(a[i].tagName==='IMG'){
s=a[i].currentSrc||'';
g=b[i].getAttribute('src')||'';
if(/^http/.test(s)&&(!g||/^data:/.test(g)))b[i].setAttribute('src',s)
}
if(getComputedStyle(a[i]).position==='fixed'&&(a[i].innerText||'').length<n/2)r.push(b[i])
}
r.forEach(function(e){e.remove()});
c.querySelectorAll('script:not([type="application/ld+json"]):not(#preloads-json),style,link:not([rel="canonical"]),svg,template').forEach(function(e){e.remove()});
var z=new Blob([JSON.stringify({url:h,html:'<!DOCTYPE html>'+c.outerHTML})]).stream().pipeThrough(new CompressionStream('gzip'));
var u=new Uint8Array(await new Response(z).arrayBuffer()),x='';
for(i=0;i<u.length;i+=8192)x+=String.fromCharCode.apply(null,u.subarray(i,i+8192));
x=APP+'/share#page='+btoa(x).replace(/[+]/g,'-').replace(/[/]/g,'_').replace(/=/g,'');
if(x.length>2000000)throw Error('it is too large.');
l.href=x
}catch(e){alert('Wallacast could not save this page: '+e.message)}
}
if(l.origin===APP)alert('Open an article first.');
else if(/(^|[.])archive[.](is|ph|today|li|vn|fo|md)$/i.test(l.hostname)){
if(d.querySelector('#CONTENT'))save();
else alert('There is no article on this page yet.')
}
else{
var w=paywall();
if(w===2){if(confirm('This article has a paywall. Open an archived copy? Tap the button again there.'))archived()}
else if(w===1&&!confirm('Do you see the whole article?\\n\\nOK: save it.\\nCancel: open an archived copy, and tap the button again there.'))archived();
else save()
}
})()`;

/** The address of the browser button, for the Wallacast at `app` (its origin). */
export function browserButton(app: string): string {
  const program = PROGRAM.replaceAll('APP', JSON.stringify(app)).split('\n').join('');
  return `javascript:${program.replace(/%/g, '%25')}`;
}

/** Unpacks what the browser button put after #page=. Throws when it is damaged. */
export async function unpackPage(packed: string): Promise<{ url: string; html: string }> {
  const bytes = Uint8Array.from(atob(packed.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const reader = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream('gzip'))
    .pipeThrough(new TextDecoderStream())
    .getReader();
  let text = '';
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    text += part.value;
    if (text.length > MAX_PAGE_CHARS) {
      await reader.cancel();
      throw new Error('This page is too large to save.');
    }
  }
  const page = JSON.parse(text) as { url?: unknown; html?: unknown };
  if (typeof page.url !== 'string' || typeof page.html !== 'string' || !/^https?:\/\//i.test(page.url)) {
    throw new Error('This page could not be read.');
  }
  return { url: page.url, html: page.html };
}
