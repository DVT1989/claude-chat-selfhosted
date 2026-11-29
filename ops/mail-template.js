'use strict';
// Watchdog-mail v2 (Designer, 2026-11-26). renderMail(kind, d) -> { subject, html, text }. Zelfde API als v1.
// kind: storing | herinnering | hersteld | test. Alleen tabellen + inline CSS, 600 px, geen webfonts.
// d: { host, time, since, minutes, checks:[{area,status,msg}], restart:{done,services,at}, link, appUrl, logoSrc, transport, to, warn }
// Idee: de statuskleur is een VOL gekleurd blok (bgcolor + inline) met witte tekst: werkt zonder dark-mode-regels en
// overleeft Gmail-omkleuring (donkere vlakken blijven staan). Knop staat IN het blok, boven de vouw.
const K = {
  storing:     { bg: '#b42318', line: '#d4574c', lead: '#ffe4e0', mut: '#ffd0ca', label: 'Storing' },
  herinnering: { bg: '#8f1b11', line: '#b8574d', lead: '#ffe4e0', mut: '#ffd0ca', label: 'Nog steeds storing' },
  hersteld:    { bg: '#14632f', line: '#4a9462', lead: '#dcf3e3', mut: '#bfe6cc', label: 'Hersteld' },
  test:        { bg: '#4a3f66', line: '#7a6f96', lead: '#e9e4f5', mut: '#d3cbe6', label: 'Test' },
};
const P = { l: { bg: '#f1ecf0', card: '#ffffff', tx: '#18141f', mu: '#625b70', bd: '#e6e0e8' }, d: { bg: '#100c13', card: '#1b1620', tx: '#ece9f2', mu: '#a7a1b8', bd: '#322a3b' } };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const tm = (iso) => new Date(iso).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
const dur = (m) => (m >= 60 ? `${Math.floor(m / 60)} u${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`);
const F = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
const dotc = { fail: '#b42318', warn: '#b45309', ok: '#14632f' };

function renderMail(kind, d) {
  const k = K[kind], all = d.checks || [], bad = all.filter((c) => c.status !== 'ok'), nFail = all.filter((c) => c.status === 'fail').length;
  const min = d.minutes || 0, outage = kind === 'storing' || kind === 'herinnering', rs = d.restart && d.restart.done;
  const subject = {
    storing: `[${d.host}] STORING claude-chat: niet bereikbaar sinds ${tm(d.since)}`,
    herinnering: `[${d.host}] Nog steeds storing (${dur(min)}) - claude-chat`,
    hersteld: `[${d.host}] Hersteld: claude-chat weer in orde na ${dur(min)}`,
    test: `[test] claude-chat watchdog: de mail werkt`,
  }[kind];
  const title = { storing: 'claude-chat ligt eruit', herinnering: `Al ${dur(min)} niet bereikbaar`, hersteld: 'claude-chat is weer in orde', test: 'De mail werkt' }[kind];
  const lead = {
    storing: `${nFail} van ${all.length} onderdelen op ${d.host} ${nFail === 1 ? 'is' : 'zijn'} rood. ${rs ? 'De automatische herstart heeft het niet opgelost.' : 'De watchdog heeft nog niet herstart.'} Jij moet ingrijpen.`,
    herinnering: `Sinds ${tm(d.since)} is ${d.host} niet in orde.${rs ? ' De automatische herstart heeft niet geholpen.' : ''} Jij moet ingrijpen.`,
    hersteld: `De storing op ${d.host} is voorbij. Je hoeft niets te doen.`,
    test: 'De mailkoppeling van de watchdog werkt. Bij een echte storing zie je hier in 1 oogopslag wat stuk is, wat de watchdog deed en een knop naar de herstelpagina.',
  }[kind];
  const pre = { storing: `${bad.map((c) => c.area).join(', ')} rood. ${rs ? 'Herstart mislukt. ' : ''}Open de herstelpagina.`, herinnering: `Al ${dur(min)}. Open de herstelpagina.`, hersteld: `Alles weer groen op ${d.host}.`, test: 'Testmail: de mailkoppeling werkt.' }[kind];

  const cell = (lab, val) => `<td width="33%" valign="top" style="padding:14px 8px 0 0;"><div style="${F}font-size:11px;line-height:14px;letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:${k.mut};">${lab}</div><div style="${F}font-size:20px;line-height:26px;font-weight:700;color:#ffffff;padding-top:3px;">${esc(val)}</div></td>`;
  const facts = kind === 'test' ? '' : `<tr><td style="padding:20px 0 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td colspan="3" style="border-top:1px solid ${k.line};font-size:0;line-height:0;height:1px;">&nbsp;</td></tr><tr>${[
    cell(kind === 'hersteld' ? 'Begon' : 'Sinds', tm(d.since)),
    cell(kind === 'hersteld' ? 'Duur' : 'Al', dur(min)),
    outage ? cell('Herstart', rs ? 'Mislukt' : 'Nog niet') : cell('Nu', 'Alles groen'),
  ].join('')}</tr></table></td></tr>`;
  const btn = outage && d.link ? `<tr><td style="padding:22px 0 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;border-radius:12px;"><a href="${esc(d.link)}" style="display:block;padding:16px 24px;${F}font-size:17px;line-height:22px;font-weight:700;color:${k.bg};text-decoration:none;border-radius:12px;">Open de herstelpagina &rarr;</a></td></tr></table><div style="${F}font-size:13px;line-height:19px;color:${k.mut};padding:10px 0 0;text-align:center;">Link 24 uur geldig. Herstarten en terugdraaien vragen de pincode.</div></td></tr>` : '';

  const sec = (t, inner) => `<tr><td class="pad" style="padding:24px 28px 0;"><div class="mu" style="${F}font-size:12px;line-height:16px;letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:${P.l.mu};padding:0 0 10px;">${t}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${inner}</table></td></tr>`;
  const row = (icon, ic, main, sub, i) => `<tr><td width="28" valign="top" style="padding:${i ? 12 : 0}px 0 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="18" height="18" align="center" valign="middle" bgcolor="${ic}" style="width:18px;height:18px;border-radius:9px;background:${ic};${F}font-size:11px;line-height:18px;font-weight:700;color:#ffffff;">${icon}</td></tr></table></td><td valign="top" class="tx" style="padding:${i ? 12 : 0}px 0 0;${F}font-size:15px;line-height:21px;color:${P.l.tx};"><b style="font-weight:600;">${esc(main)}</b>${sub ? `<br><span class="mu" style="color:${P.l.mu};font-size:14px;">${esc(sub)}</span>` : ''}</td></tr>`;

  let blocks = '';
  if (outage) {
    blocks += sec(`Wat is stuk (${bad.length})`, bad.map((c, i) => row('!', dotc[c.status], c.area, c.msg, i)).join(''));
    blocks += sec('Wat de watchdog al deed', [
      row('&#10003;', '#14632f', 'Storing gezien', `${tm(d.since)}, controle elke 5 minuten`, 0),
      rs ? row('&#10005;', '#b42318', 'Herstart van ' + ((d.restart.services || []).join(', ') || 'de stuk gegane onderdelen'), `${tm(d.restart.at)}, geen effect`, 1) : row('&ndash;', '#8a8199', 'Nog geen herstart gedaan', 'De watchdog wacht op nog een rode controle', 1),
      row('&ndash;', '#8a8199', 'Terugdraaien naar de laatste goede versie', 'Doet de watchdog niet vanzelf: dit kies jij op de herstelpagina', 2),
    ].join(''));
  } else if (kind === 'hersteld') {
    blocks += sec('Verloop', row('&#10003;', '#14632f', `Alle ${all.length} onderdelen groen`, d.warn ? `${d.warn} waarschuwing${d.warn > 1 ? 'en' : ''} blijft staan` : '', 0) + row('&ndash;', '#8a8199', `Storing van ${tm(d.since)} tot ${tm(d.time)}`, `${dur(min)} in totaal`, 1));
  } else {
    blocks += sec('Instellingen', [['Verstuurd via', d.transport], ['Ontvanger', d.to], ['Server', d.host]].map(([a, b], i) => `<tr><td width="110" valign="top" class="mu" style="padding:${i ? 6 : 0}px 0 0;${F}font-size:14px;line-height:20px;color:${P.l.mu};">${a}</td><td valign="top" class="tx" style="padding:${i ? 6 : 0}px 0 0;${F}font-size:14px;line-height:20px;color:${P.l.tx};">${esc(b)}</td></tr>`).join(''));
  }
  const link2 = kind === 'hersteld' && d.appUrl ? `<tr><td class="pad" style="padding:22px 28px 0;"><a href="${esc(d.appUrl)}" class="lnk" style="${F}font-size:15px;line-height:20px;font-weight:600;color:#9f4425;text-decoration:none;">Open claude-chat &rarr;</a></td></tr>` : '';
  const foot = { storing: 'Elke 4 uur een herinnering zolang de storing duurt, en een bericht zodra alles weer groen is.', herinnering: 'Elke 4 uur een herinnering, en een bericht zodra alles weer groen is.', hersteld: 'Dit was het laatste bericht over deze storing.', test: 'Handmatig verstuurde testmail; er is niets aan de hand.' }[kind];

  const html = `<!doctype html>
<html lang="nl" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(subject)}</title>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
a{color:inherit}
@media (max-width:620px){.wrap{width:100%!important}.pad{padding-left:20px!important;padding-right:20px!important}.h1{font-size:26px!important;line-height:32px!important}.outer{padding:12px 8px 24px!important}}
@media (prefers-color-scheme:dark){
 body,.bg{background:${P.d.bg}!important}.card{background:${P.d.card}!important;border-color:${P.d.bd}!important}
 .tx{color:${P.d.tx}!important}.mu{color:${P.d.mu}!important}.lnk{color:#e8957a!important}
}
[data-ogsc] .tx{color:${P.d.tx}!important}[data-ogsc] .mu{color:${P.d.mu}!important}[data-ogsb] .card{background:${P.d.card}!important}[data-ogsb] .bg,[data-ogsb] body{background:${P.d.bg}!important}
</style></head>
<body class="bg" style="margin:0;padding:0;background:${P.l.bg};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${P.l.bg};">${esc(pre)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="bg" bgcolor="${P.l.bg}" style="background:${P.l.bg};"><tr><td class="outer" align="center" style="padding:24px 12px 32px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">
<tr><td class="pad" style="padding:0 6px 12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="34" valign="middle"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="30" height="30" align="center" valign="middle" bgcolor="#D97757" style="width:30px;height:30px;border-radius:8px;background:#D97757;"><img src="${d.logoSrc}" width="18" height="18" alt="" style="display:block;border:0;width:18px;height:18px;"></td></tr></table></td>
<td valign="middle" class="tx" style="padding-left:8px;${F}font-size:15px;line-height:20px;font-weight:600;color:${P.l.tx};">claude-chat</td>
<td align="right" valign="middle" class="mu" style="${F}font-size:13px;line-height:20px;color:${P.l.mu};">watchdog &middot; ${esc(d.host)}</td></tr></table></td></tr>
<tr><td class="card" bgcolor="#ffffff" style="background:#ffffff;border:1px solid ${P.l.bd};border-radius:18px;overflow:hidden;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td class="pad" bgcolor="${k.bg}" style="background:${k.bg};padding:26px 28px 28px;border-radius:17px 17px 0 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td><span style="${F}display:inline-block;font-size:12px;line-height:16px;letter-spacing:.1em;text-transform:uppercase;font-weight:700;color:#ffffff;border:1px solid ${k.line};border-radius:20px;padding:4px 12px;">${k.label}</span></td></tr>
<tr><td class="h1" style="${F}font-size:30px;line-height:36px;font-weight:800;color:#ffffff;padding:14px 0 0;">${esc(title)}</td></tr>
<tr><td style="${F}font-size:16px;line-height:23px;color:${k.lead};padding:8px 0 0;">${esc(lead)}</td></tr>
${facts}${btn}
</table></td></tr>
${blocks}${link2}
<tr><td style="padding:28px 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>
</table></td></tr>
<tr><td class="pad mu" style="padding:16px 8px 0;${F}font-size:12px;line-height:18px;color:${P.l.mu};text-align:center;">${esc(foot)}<br>Automatisch verstuurd door de watchdog van claude-chat op ${esc(d.host)}. Niet beantwoorden.</td></tr>
</table></td></tr></table></body></html>`;

  const L = [`${k.label.toUpperCase()}: ${title}`, lead, ''];
  if (kind !== 'test') L.push(`${kind === 'hersteld' ? 'Begon' : 'Sinds'} ${tm(d.since)} | ${dur(min)}${outage ? ' | Herstart: ' + (rs ? 'mislukt' : 'nog niet') : ''}`, '');
  if (outage && d.link) L.push('HERSTELPAGINA (24 uur geldig, pincode voor acties):', d.link, '');
  if (outage) { L.push('WAT IS STUK'); bad.forEach((c) => L.push(`- ${c.area}: ${c.msg}`)); L.push('', 'WAT DE WATCHDOG AL DEED', `${tm(d.since)}  Storing gezien`, rs ? `${tm(d.restart.at)}  Herstart ${(d.restart.services || []).join(', ')}: geen effect` : '--:--  Nog geen herstart', '--:--  Terugdraaien: kies jij op de herstelpagina'); }
  else if (kind === 'hersteld') L.push('VERLOOP', `Storing ${tm(d.since)} tot ${tm(d.time)} (${dur(min)})`, d.appUrl ? 'Open claude-chat: ' + d.appUrl : '');
  else L.push('INSTELLINGEN', `Verstuurd via: ${d.transport}`, `Ontvanger: ${d.to}`, `Server: ${d.host}`);
  L.push('', '--', foot, `Automatisch verstuurd door de watchdog van claude-chat op ${d.host}. Niet beantwoorden.`);
  return { subject, html, text: L.join('\n') + '\n' };
}
module.exports = { renderMail };
