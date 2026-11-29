'use strict';
// Herstelpagina van de watchdog (ontwerp Designer, docs/design-herstel/herstel-proto.html): een bestand, eigen CSS en JS, geen externe bronnen.
module.exports = function page(theme) {
  const blue = theme === 'blue';
  // neutral = coral (NAS-palet); blue = blauw
  const sol = blue ? ':root{--accent:#2B84AE;--btn:#1f6f96;--btn-h:#195c7d;--g1:rgba(43,132,174,.20)}@media(prefers-color-scheme:dark){:root{--accent:#4fa6d1;--g1:rgba(43,132,174,.24)}}' : '';
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>Herstel claude-chat</title>
<style>
:root{--accent:#D97757;--btn:#B35536;--btn-h:#9f4a2e;--tx:#18141f;--mu:#625b70;--bd:rgba(30,20,50,.10);--card:rgba(255,255,255,.66);--card-bd:rgba(255,255,255,.85);--soft:rgba(30,20,50,.045);--inset:rgba(255,255,255,.9);
 --ok:#14632f;--bad:#b42318;--warn:#b45309;--bad-btn:#b42318;--base:#ebe0e5;--g1:rgba(217,119,87,.20);--g2:rgba(120,100,220,.26);--g3:rgba(170,150,240,.20);--sh:0 12px 32px -20px rgba(40,30,70,.30),0 1px 3px rgba(40,30,70,.06);--scrim:rgba(24,20,31,.45);--r:22px;--rc:14px;--ease:cubic-bezier(.2,.8,.2,1)}
@media(prefers-color-scheme:dark){:root{--tx:#ece9f2;--mu:#a7a1b8;--bd:rgba(255,255,255,.09);--card:rgba(255,255,255,.055);--card-bd:rgba(255,255,255,.10);--soft:rgba(255,255,255,.05);--inset:rgba(255,255,255,.07);
 --ok:#4ade80;--bad:#f87171;--warn:#fbbf24;--bad-btn:#dc2626;--base:#181014;--g1:rgba(217,119,87,.22);--g2:rgba(88,56,160,.40);--g3:rgba(70,60,150,.34);--sh:0 18px 40px -22px rgba(0,0,0,.6);--scrim:rgba(0,0,0,.6)}}
*{box-sizing:border-box}html{background:var(--base);min-height:100%}
body{margin:0;min-height:100vh;color:var(--tx);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:radial-gradient(60% 50% at 8% 0%,var(--g1),transparent 70%),radial-gradient(55% 50% at 100% 100%,var(--g2),transparent 70%),radial-gradient(40% 40% at 90% 10%,var(--g3),transparent 70%),var(--base)}
main{max-width:820px;margin:0 auto;padding:20px 16px 40px}
.top{display:flex;align-items:center;gap:12px;margin:4px 0 18px}.logo{width:40px;height:40px;border-radius:12px;background:var(--accent);display:grid;place-items:center;flex:none}.logo svg{width:24px;height:24px}
h1{font-size:1.25rem;line-height:1.2;margin:0;font-weight:650}.meta{color:var(--mu);font-size:.875rem;margin:2px 0 0}
.live{margin-left:auto;display:flex;align-items:center;gap:6px;color:var(--mu);font-size:.8125rem;white-space:nowrap}.live i{width:7px;height:7px;border-radius:50%;background:var(--ok);animation:pulse 2.4s ease-in-out infinite}
@keyframes pulse{50%{opacity:.35}}
.card{background:var(--card);border:1px solid var(--card-bd);border-radius:var(--r);box-shadow:inset 0 1px 0 var(--inset),var(--sh);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);margin:0 0 14px}
.hero{display:flex;gap:16px;align-items:center;padding:20px;border-left:0;position:relative;overflow:hidden}
.hero::before{content:"";position:absolute;inset:0;background:color-mix(in srgb,var(--st) 11%,transparent);transition:background .4s}
.hero>*{position:relative}.ring{width:52px;height:52px;border-radius:50%;flex:none;display:grid;place-items:center;background:color-mix(in srgb,var(--st) 18%,transparent);color:var(--st);box-shadow:0 0 0 1px color-mix(in srgb,var(--st) 40%,transparent) inset;transition:all .4s}
.ring svg{width:26px;height:26px;stroke:currentColor;fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.hero h2{margin:0;font-size:1.375rem;line-height:1.2;color:var(--st);font-weight:700}.hero p{margin:3px 0 0;color:var(--tx);font-size:.9375rem}
.s-ok{--st:var(--ok)}.s-warn{--st:var(--warn)}.s-fail{--st:var(--bad)}
.sec{padding:6px 20px 8px}.sec>h3,.act>h3{margin:0;padding:14px 0 6px;font-size:.75rem;letter-spacing:.08em;text-transform:uppercase;color:var(--mu);font-weight:650}
.item{display:flex;gap:12px;padding:12px 0;border-top:1px solid var(--bd);animation:in .3s var(--ease) both;animation-delay:calc(var(--i,0)*40ms)}.item:first-of-type{border-top:0}
.pill{width:10px;height:10px;border-radius:50%;margin-top:7px;flex:none;background:var(--st);box-shadow:0 0 0 4px color-mix(in srgb,var(--st) 18%,transparent)}
.item b{display:block;font-weight:600;font-size:.9375rem}.item span{display:block;color:var(--mu);font-size:.875rem;word-break:break-word}.item.problem span{color:var(--tx)}
details{border-top:1px solid var(--bd)}summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:10px;min-height:48px;font-weight:600;font-size:.9375rem;color:var(--ok)}summary::-webkit-details-marker{display:none}
summary .chev{margin-left:auto;transition:transform .25s var(--ease);color:var(--mu)}details[open] .chev{transform:rotate(180deg)}summary:focus-visible{outline:3px solid var(--accent);outline-offset:2px;border-radius:8px}
.oks{display:grid;grid-template-columns:1fr;column-gap:24px;padding-bottom:6px}@media(min-width:700px){.oks{grid-template-columns:1fr 1fr}.oks .item:nth-child(2){border-top:0}}
@keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.act{padding:6px 20px 18px}.lead{margin:0 0 6px;color:var(--mu);font-size:.875rem}
.opt{display:flex;gap:14px;align-items:center;padding:14px;margin-top:10px;border:1px solid var(--bd);border-radius:var(--rc);background:var(--soft)}
.opt.rec{border-color:color-mix(in srgb,var(--accent) 55%,transparent);background:color-mix(in srgb,var(--accent) 8%,transparent)}
.opt .t{flex:1;min-width:0}.opt b{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:1rem}.opt p{margin:3px 0 0;color:var(--mu);font-size:.875rem}
.tag{font-size:.6875rem;font-weight:650;letter-spacing:.04em;text-transform:uppercase;padding:2px 8px;border-radius:99px;color:var(--mu);border:1px solid var(--bd)}.tag.rec{color:#fff;background:var(--btn);border-color:transparent}
.risk-1{color:var(--ok)}.risk-2{color:var(--warn)}.risk-3{color:var(--bad)}
.btn{font:inherit;font-weight:600;font-size:.9375rem;border-radius:var(--rc);padding:0 18px;min-height:46px;cursor:pointer;border:1px solid var(--btn);background:var(--btn);color:#fff;transition:background .2s,transform .12s,opacity .2s;white-space:nowrap}
.btn:hover{background:var(--btn-h)}.btn:active{transform:scale(.98)}.btn:disabled{opacity:.45;cursor:default}.btn.sec{background:transparent;color:var(--tx);border-color:color-mix(in srgb,var(--tx) 28%,transparent)}.btn.sec:hover{background:var(--soft)}
.btn.bad{background:var(--bad-btn);border-color:var(--bad-btn)}.btn:focus-visible,input:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.note{display:flex;gap:10px;margin-top:14px;padding:12px 14px;border-radius:var(--rc);background:var(--soft);color:var(--mu);font-size:.8125rem}.note svg{flex:none;width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:2;margin-top:1px}
.run{display:grid;grid-template-rows:0fr;transition:grid-template-rows .35s var(--ease)}.run.open{grid-template-rows:1fr}.run>div{overflow:hidden}
.runbox{margin-top:14px;border:1px solid var(--bd);border-radius:var(--rc);background:var(--soft);padding:14px}.runhd{display:flex;align-items:center;gap:10px;font-weight:600;font-size:.9375rem}
.spin{width:16px;height:16px;border-radius:50%;border:2px solid color-mix(in srgb,var(--accent) 30%,transparent);border-top-color:var(--accent);animation:sp .8s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
.runhd.done{color:var(--ok)}.runhd.err{color:var(--bad)}
pre{margin:10px 0 0;max-height:220px;overflow:auto;font:.75rem/1.55 ui-monospace,"SF Mono",Menlo,monospace;color:var(--mu);white-space:pre-wrap;word-break:break-word}
.scrim{position:fixed;inset:0;background:var(--scrim);display:flex;align-items:flex-end;justify-content:center;opacity:0;pointer-events:none;transition:opacity .2s;-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);z-index:10}.scrim.open{opacity:1;pointer-events:auto}
.sheet{width:100%;max-width:440px;background:color-mix(in srgb,var(--base) 92%,#fff);border:1px solid var(--card-bd);border-radius:var(--r) var(--r) 0 0;padding:22px 20px calc(20px + env(safe-area-inset-bottom));box-shadow:0 -20px 50px -20px rgba(0,0,0,.5);transform:translateY(24px);transition:transform .28s var(--ease)}.scrim.open .sheet{transform:none}
@media(min-width:600px){.scrim{align-items:center}.sheet{border-radius:var(--r);transform:translateY(10px) scale(.98);padding-bottom:22px}.scrim.open .sheet{transform:none}}
.sheet h4{margin:0;font-size:1.125rem}.sheet p{margin:8px 0 0;color:var(--mu);font-size:.9375rem}.sheet ul{margin:10px 0 0;padding-left:1.1em;color:var(--tx);font-size:.875rem}
label{display:block;margin:16px 0 6px;font-size:.8125rem;font-weight:600;color:var(--mu)}
input{font:inherit;font-size:1.125rem;letter-spacing:.2em;width:100%;min-height:50px;padding:0 14px;border-radius:var(--rc);border:1px solid color-mix(in srgb,var(--tx) 25%,transparent);background:var(--soft);color:var(--tx)}
input.err{border-color:var(--bad);animation:shake .3s}@keyframes shake{25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
.perr{min-height:20px;margin:6px 0 0;color:var(--bad);font-size:.8125rem;font-weight:600}
.sbtns{display:flex;gap:10px;margin-top:10px}.sbtns .btn{flex:1}
@media(max-width:559px){h1{font-size:1.125rem;white-space:nowrap}.live span{display:none}.opt{flex-direction:column;align-items:stretch}.opt .btn{width:100%}.hero{padding:16px}.sheet .sbtns{flex-direction:column-reverse}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
${sol}
.runhd:focus{outline:none}.sheet .perr{color:var(--bad)}.scrim{visibility:hidden;transition:opacity .2s,visibility 0s .2s}.scrim.open{visibility:visible;transition:opacity .2s,visibility 0s}[hidden]{display:none!important}
</style></head><body><main>
<header class="top"><div class="logo"><svg viewBox="4 4 240 240"><path d="M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z" fill="#fff"/></svg></div><div><h1>Herstel claude-chat</h1><p class="meta" id="meta">Bezig met laden...</p></div><div class="live"><i></i><span id="live"></span></div></header>
<section class="card hero" id="s_hero" hidden></section>
<section class="card sec" id="s_parts" hidden></section>
<section class="card act" id="s_act" hidden><h3>Herstel</h3><div id="opts"></div>
<div class="run" id="run"><div><div class="runbox"><div class="runhd" id="runhd" role="status" aria-live="polite" tabindex="-1"></div><pre id="out"></pre></div></div></div>
<div class="note"><svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg><span>De database terugzetten kan niet via deze pagina. Vraag dat aan Builder of de admin-chat; er staat dagelijks een back-up klaar.</span></div></section>
<div class="scrim" id="scrim" aria-hidden="true"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="dt"><h4 id="dt"></h4><p id="dd"></p><ul id="dl"></ul><label for="pin">Pincode</label><input id="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="32"><p class="perr" id="perr" role="alert"></p><div class="sbtns"><button class="btn sec" id="no" type="button">Annuleren</button><button class="btn" id="go" type="button">Bevestigen</button></div></div></div>
</main><script>
(function(){
var T=new URLSearchParams(location.search).get('t')||'';try{history.replaceState(null,'',location.pathname)}catch(e){}
var $=function(i){return document.getElementById(i)},NAMES=${JSON.stringify(require('./names').NAMES)},RM=window.matchMedia&&matchMedia('(prefers-reduced-motion:reduce)').matches;
var busy=false,pend=null,lastFocus=null,pinOn=false,sig='',okOpen=null,LG=null,RESTART=false,OVERALL='ok';
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function fmtMeta(d){var x=new Date(d);return x.toLocaleDateString('nl-NL',{weekday:'short',day:'numeric',month:'short',timeZone:'Europe/Amsterdam'}).replace(/\\./g,'')+', '+x.toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Amsterdam'})}
function fmtTime(d){return d.toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Amsterdam'})}
function api(path,body){var o=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
 return fetch('/herstel/api/'+path+(body?'':(path.indexOf('?')<0?'?':'&')+'t='+encodeURIComponent(T)),o).then(function(r){return r.text().then(function(t){var j;try{j=JSON.parse(t)}catch(e){j={error:r.status===404?'Sessie verlopen: open de link uit de mail opnieuw.':'Fout '+r.status}}j._s=r.status;return j})})}
var ICON={ok:'<path d="M5 12.5l4.5 4.5L19 7.5"/>',warn:'<path d="M12 8v5M12 17h.01"/>',fail:'<path d="M7 7l10 10M17 7L7 17"/>'};
var TT={ok:'Alles in orde',warn:'Let op',fail:'Storing'};
function group(checks){var by={},order=[];checks.forEach(function(c){if(!by[c.area]){by[c.area]={area:c.area,st:'ok',msgs:[]};order.push(c.area)}var g=by[c.area];g.msgs.push(c.msg);if(c.status==='fail')g.st='fail';else if(c.status==='warn'&&g.st!=='fail')g.st='warn'});return order.map(function(a){return by[a]})}
function item(g,i){return '<div class="item s-'+g.st+(g.st!=='ok'?' problem':'')+'" style="--i:'+i+'"><i class="pill"></i><div><b>'+esc(NAMES[g.area]||g.area)+'</b>'+g.msgs.map(function(m){return '<span>'+esc(m)+'</span>'}).join('')+'</div></div>'}
function lgText(){return LG?'versie '+esc(LG.commit)+' van '+fmtMeta(LG.at):'de laatst goede versie'}
function paint(d){
 var secs=['hero','parts','act'];
 if(d.error){$('meta').textContent=d.error;secs.forEach(function(i){$('s_'+i).hidden=true});return}
 secs.forEach(function(i){$('s_'+i).hidden=false});
 var gs=group(d.checks||[]),bad=gs.filter(function(g){return g.st==='fail'}).length,wr=gs.filter(function(g){return g.st==='warn'}).length,ov=bad?'fail':wr?'warn':'ok';
 LG=d.last_good||null;pinOn=!!d.pin_enabled;RESTART=!!d.restart_done;OVERALL=ov;
 $('meta').textContent=(d.host?d.host+' · ':'')+fmtMeta(d.time);
 $('live').textContent='ververst '+fmtTime(new Date());
 var s=JSON.stringify([d.checks,d.restart_done,d.last_good,d.pin_enabled,d.host]);
 if(s!==sig){sig=s;
  var sub={fail:bad+' van '+gs.length+' onderdelen rood.'+(RESTART?' De watchdog probeerde al een herstart.':''),warn:wr+' waarschuwing'+(wr>1?'en':'')+', maar alles werkt.',ok:'Alle '+gs.length+' onderdelen werken.'}[ov];
  var h=$('s_hero');h.className='card hero s-'+ov;h.innerHTML='<div class="ring"><svg viewBox="0 0 24 24">'+ICON[ov]+'</svg></div><div><h2>'+TT[ov]+'</h2><p>'+esc(sub)+'</p></div>';
  var pr=gs.filter(function(g){return g.st!=='ok'}),oks=gs.filter(function(g){return g.st==='ok'});
  var open=okOpen===null?!pr.length:okOpen;
  $('s_parts').innerHTML='<h3>Onderdelen</h3>'+pr.map(item).join('')+(oks.length?'<details id="oks"'+(open?' open':'')+'><summary><i class="pill" style="--st:var(--ok);margin-top:0"></i>In orde ('+oks.length+')<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg></summary><div class="oks">'+oks.map(function(g,i){return item(g,i+pr.length)}).join('')+'</div></details>':'');
  var dt=$('oks');if(dt)dt.addEventListener('toggle',function(){okOpen=dt.open});
  paintAct();
 }
 setBtns();
}
function opt(id,title,txt,risk,rk,primary){var rec=primary&&OVERALL==='fail';return '<div class="opt'+(rec?' rec':'')+'"><div class="t"><b>'+title+(rec?'<span class="tag rec">Probeer eerst</span>':'')+'<span class="tag risk-'+rk+'">'+risk+'</span></b><p>'+txt+'</p></div><button class="btn'+(rec?'':' sec')+'" data-a="'+id+'" type="button">'+title+'</button></div>'}
function paintAct(){
 $('opts').innerHTML='<p class="lead">Van mild naar zwaar. Elke actie vraagt eerst een bevestiging met je pincode.</p><p class="perr" id="pinoff" role="status" hidden>De knoppen zijn uit: er is geen pincode ingesteld (WATCHDOG_PIN in .env).</p>'
 +opt('restart','Herstarten','Zet alleen de rode services opnieuw aan. Gesprekken en data blijven staan.','Geen dataverlies',1,true)
 +opt('fix','Automatisch herstellen','Herstart eerst, en draait zo nodig terug naar de laatst goede versie. Loopt zelf door.','Kan terugdraaien',2,false)
 +opt('rollback','Terugdraaien','Zet de code terug naar '+lgText()+'. De database blijft zoals hij is.','Zware ingreep',3,false);
 document.querySelectorAll('[data-a]').forEach(function(b){b.onclick=function(){openDlg(b.dataset.a)}});
}
function setBtns(){document.querySelectorAll('[data-a]').forEach(function(b){b.disabled=busy||!pinOn});var l=$('pinoff');if(l)l.hidden=pinOn}
function refresh(){api('status').then(paint).catch(function(){$('meta').textContent='Watchdog niet bereikbaar'})}
function tx(a){var v=lgText();return{restart:['Herstarten?','De rode services starten opnieuw op.',['De chat is 10 tot 30 seconden niet bereikbaar','Gesprekken en data blijven bewaard'],'Herstarten'],fix:['Automatisch herstellen?','Eerst herstarten; helpt dat niet, dan terugdraaien naar de laatst goede versie.',['Duurt 1 tot 5 minuten','Bij terugdraaien wordt de code vervangen, de database niet'],'Herstellen'],rollback:['Terugdraaien naar de laatst goede versie?','De code gaat terug naar '+v+'.',['Wijzigingen sinds die versie verdwijnen uit de draaiende app','De database blijft zoals hij nu is','De chat is even niet bereikbaar'],'Terugdraaien']}[a]}
function openDlg(a){pend=a;lastFocus=document.activeElement;var t=tx(a);$('dt').textContent=t[0];$('dd').textContent=t[1];$('dl').innerHTML=t[2].map(function(x){return '<li>'+x+'</li>'}).join('');
 $('go').textContent=t[3];$('go').className='btn'+(a==='rollback'?' bad':'');$('pin').value='';$('pin').className='';$('perr').textContent='';$('scrim').classList.add('open');$('scrim').setAttribute('aria-hidden','false');setTimeout(function(){$('pin').focus()},RM?0:60)}
function closeDlg(back){$('scrim').classList.remove('open');$('scrim').setAttribute('aria-hidden','true');if(back!==false&&lastFocus&&lastFocus.focus)lastFocus.focus()}
$('no').onclick=function(){closeDlg()};$('scrim').onclick=function(e){if(e.target===$('scrim'))closeDlg()};
document.addEventListener('keydown',function(e){if(!$('scrim').classList.contains('open'))return;
 if(e.key==='Escape'){e.preventDefault();closeDlg();return}
 if(e.key==='Tab'){var f=[$('pin'),$('no'),$('go')].filter(function(x){return !x.disabled}),i=f.indexOf(document.activeElement);
  if(e.shiftKey&&i<=0){e.preventDefault();f[f.length-1].focus()}else if(!e.shiftKey&&i===f.length-1){e.preventDefault();f[0].focus()}}});
$('pin').onkeydown=function(e){if(e.key==='Enter')$('go').click()};
function perr(m){$('perr').textContent=m;var p=$('pin');p.className='';void p.offsetWidth;p.className='err'}
$('go').onclick=function(){var pin=$('pin').value;if(!pend)return;if(!pin){perr('Vul je pincode in');return}
 var a=pend;$('go').disabled=true;
 api('actie',{t:T,pin:pin,actie:a}).then(function(j){$('go').disabled=false;
  if(j._s===202){$('pin').value='';closeDlg(false);start(a,j.job)}
  else perr(j.error||'Mislukt')}).catch(function(){$('go').disabled=false;perr('Watchdog niet bereikbaar')})};
var VERB={restart:'herstarten',fix:'herstellen',rollback:'terugdraaien'};
function runHd(kind,txt){var h=$('runhd');h.className='runhd'+(kind==='spin'?'':' '+kind);
 var ic={done:'<path d="M5 12.5l4.5 4.5L19 7.5"/>',err:'<path d="M7 7l10 10M17 7L7 17"/>'};
 h.innerHTML=(kind==='spin'?'<i class="spin"></i>':'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">'+ic[kind]+'</svg>')+'<span>'+txt+'</span>'}
function start(a,id){busy=true;setBtns();runHd('spin','Bezig met '+VERB[a]+'... even geduld');$('out').textContent='';$('run').classList.add('open');
 $('runhd').focus({preventScroll:true});$('run').scrollIntoView({behavior:RM?'auto':'smooth',block:'nearest'});poll(id)}
function poll(id){api('job?id='+encodeURIComponent(id)).then(function(j){$('out').textContent=j.output||'';
 if(j.status==='running'){setTimeout(function(){poll(id)},3000)}
 else{busy=false;if(j.status==='done')runHd('done','Afgerond. De diagnose hierboven ververst zelf.');else runHd('err','Mislukt, zie de uitvoer');setBtns();refresh()}})
 .catch(function(){setTimeout(function(){poll(id)},4000)})}
refresh();setInterval(refresh,15000);
})();
</script></body></html>`;
};
