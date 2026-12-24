// Datum: 2026-12-23 | Gemaakt door: Builder (Claude Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Sam
// Videoverwerking: browsergeschikt maken (H.264/AAC mp4 met faststart), poster en frames voor Claude.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (out.length > 2e6) out = out.slice(-1e6); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 2e5) err = err.slice(-1e5); });
    const to = setTimeout(() => { p.kill('SIGKILL'); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(to); reject(e); });
    p.on('close', (code) => { clearTimeout(to); code === 0 ? resolve(out) : reject(new Error(`${cmd} exit ${code}: ${err.slice(-300)}`)); });
  });
}

async function probe(file) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], 120000));
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('geen videospoor gevonden');
  return {
    v, a, duration: Number(j.format?.duration) || Number(v.duration) || 0, formats: String(j.format?.format_name || ''),
    rotated: Math.abs(Number((v.side_data_list || []).find((x) => x.rotation != null)?.rotation || v.tags?.rotate || 0)) % 180 === 90,
  };
}

async function processVideo(job) {
  const dir = job.dir;
  const src = path.join(dir, job.storedName);
  const info = await probe(src);
  const base = job.storedName.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const id = job.storedName.slice(0, 36); // <uuid>_<naam>
  const chown = (p) => { try { fs.chownSync(p, job.uid, 0); } catch { /* eigenaar */ } };

  const vOk = info.v.codec_name === 'h264' && /^yuv420p/.test(info.v.pix_fmt || 'yuv420p') && info.v.pix_fmt !== 'yuv420p10le';
  const aOk = !info.a || ['aac', 'mp3'].includes(info.a.codec_name);
  const isWebm = /webm/.test(info.formats) && ['vp8', 'vp9', 'av1'].includes(info.v.codec_name) && (!info.a || ['opus', 'vorbis'].includes(info.a.codec_name));
  const width = Number(info.v.width) || 0;

  let finalName = job.storedName, mime = 'video/mp4', action = 'kept';
  if (isWebm) {
    mime = 'video/webm';
  } else {
    // mp4 met faststart; video/audio alleen omzetten als de browser het anders niet afspeelt
    finalName = base + '.mp4';
    if (finalName === job.storedName) finalName = base + '.web.mp4';
    const tmp = path.join(dir, `.tmp-${id}.mp4`);
    const args = ['-y', '-v', 'error', '-i', src, '-map', '0:v:0', ...(info.a ? ['-map', '0:a:0'] : []), '-sn', '-dn'];
    if (vOk) args.push('-c:v', 'copy');
    else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2',
      '-vf', width > 1280 && !info.rotated ? 'scale=1280:-2' : 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
    if (info.a) args.push(...(aOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']));
    args.push('-movflags', '+faststart', '-f', 'mp4', tmp);
    // geen rotatie-handmatig: ffmpeg past rotatie automatisch toe bij hercoderen en bewaart de tag bij kopiëren
    await run('nice', ['-n', '10', 'ffmpeg', ...args], 3 * 3600 * 1000).catch((e) => { try { fs.unlinkSync(tmp); } catch { /* weg */ } throw e; });
    fs.renameSync(tmp, path.join(dir, finalName));
    chown(path.join(dir, finalName));
    action = vOk && aOk ? 'remux' : 'transcode';
    if (finalName !== job.storedName) { try { fs.unlinkSync(src); } catch { /* weg */ } }
  }
  const out = path.join(dir, finalName);
  const meta = await probe(out);
  const dur = meta.duration || info.duration;

  // poster
  const posterName = `${id}.poster.jpg`;
  const at = Math.min(Math.max(dur * 0.1, 0.5), Math.max(dur - 0.2, 0));
  await run('ffmpeg', ['-y', '-v', 'error', '-ss', at.toFixed(2), '-i', out, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', path.join(dir, posterName)], 120000);
  chown(path.join(dir, posterName));

  // frames voor Claude: gelijk verdeeld, 4 tot 12 stuks, 768 px breed
  const n = Math.max(4, Math.min(12, Math.ceil(dur / 10)));
  const fdir = path.join(dir, `${id}.frames`);
  fs.mkdirSync(fdir, { recursive: true, mode: 0o2750 }); chown(fdir);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const t = dur > 0 ? (dur * (i + 0.5)) / n : 0;
    const f = path.join(fdir, `frame-${String(i + 1).padStart(2, '0')}.jpg`);
    try {
      await run('ffmpeg', ['-y', '-v', 'error', '-ss', t.toFixed(2), '-i', out, '-frames:v', '1', '-vf', 'scale=768:-2', '-q:v', '5', f], 120000);
      if (fs.existsSync(f)) { chown(f); count++; }
    } catch { /* frame overslaan */ }
  }
  return {
    status: 'ready', storedName: finalName, mime, sizeBytes: fs.statSync(out).size, durationS: dur,
    width: Number(meta.v.width) || null, height: Number(meta.v.height) || null,
    posterName, framesDir: `${id}.frames`, frameCount: count, action,
  };
}
module.exports = { processVideo };
