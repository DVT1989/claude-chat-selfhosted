# Converts Claude Code session jsonl files (~/.claude/projects/<dir>/*.jsonl, copied to <raw>/<dir>/) into a bundle for importHistory.
# usage: python3 cc-sessions-bundle.py <raw> <outdir> <bundle.tgz>
import json, sys, os, hashlib, re, shutil, tarfile
raw, out = sys.argv[1], sys.argv[2]
def project_name(d):
    # 'C--Users-<naam>-OneDrive---Bedrijf-Bureaublad' -> 'Bureaublad'; the bare home folder -> 'Home'
    m = re.sub(r'^[A-Za-z]--Users-[^-]+', '', d)
    m = re.sub(r'-AppData-Roaming-|-OneDrive---[^-]+-', '-', m).strip('-')
    return m or 'Home'
shutil.rmtree(out, ignore_errors=True); os.makedirs(out + '/sessions'); os.makedirs(out + '/archive')
def slug(s): return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')
def clip(v, n=4000):
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return s if len(s) <= n else s[:n] + ' …'
nd = open(out + '/bundle.ndjson', 'w', encoding='utf-8'); stats = []
for proj_dir in sorted(os.listdir(raw)):
    proj = project_name(proj_dir)
    for fn in sorted(os.listdir(os.path.join(raw, proj_dir))):
        path = os.path.join(raw, proj_dir, fn); sid = fn[:-6]
        data = open(path, 'rb').read(); sha = hashlib.sha256(data).hexdigest()
        msgs, title, ai_title, cwd, first_ts, last_ts = [], None, None, '', None, None
        pending = {}
        for line in data.decode('utf-8', 'replace').splitlines():
            try: o = json.loads(line)
            except Exception: continue
            t = o.get('type')
            if t == 'custom-title': title = o.get('customTitle') or title; continue
            if t in ('ai-title', 'summary'): ai_title = o.get('aiTitle') or o.get('title') or o.get('summary') or ai_title; continue
            if t not in ('user', 'assistant') or o.get('isSidechain') or o.get('isCompactSummary'): continue
            ts = o.get('timestamp') or ''; cwd = o.get('cwd') or cwd
            first_ts = first_ts or ts; last_ts = ts or last_ts
            c = (o.get('message') or {}).get('content')
            blocks = [{'type': 'text', 'text': c}] if isinstance(c, str) else (c or [])
            if t == 'user':
                texts = []
                for b in blocks:
                    if b.get('type') == 'tool_result':
                        r = b.get('content'); r = '\n'.join(x.get('text', '') for x in r if isinstance(x, dict)) if isinstance(r, list) else r
                        if msgs and msgs[-1]['role'] == 'assistant':
                            msgs[-1]['ev'].append({'type': 'tool_result', 'toolUseId': b.get('tool_use_id'), 'content': clip(r or ''), 'isError': bool(b.get('is_error'))})
                    elif b.get('type') == 'text' and not o.get('isMeta'):
                        tx = b['text']
                        if tx.lstrip().startswith(('<local-command', '<command-', '<system-reminder', 'Caveat:', 'This session is being continued', '[Request interrupted')): continue
                        tx = re.sub(r'\[Image #\d+\]\s*', '', re.sub(r'</?pasted_content[^>]*>\n?', '', tx)).strip()
                        if tx: texts.append(tx)
                if texts: msgs.append({'role': 'user', 'content': '\n\n'.join(texts), 'created_at': ts, 'tools': []})
            else:
                if not msgs or msgs[-1]['role'] != 'assistant':
                    msgs.append({'role': 'assistant', 'ev': [], 'created_at': ts, 'tools': []})
                for b in blocks:
                    if b.get('type') == 'text' and b.get('text', '').strip():
                        msgs[-1]['ev'].append({'type': 'text', 'text': b['text']})
                    elif b.get('type') == 'tool_use':
                        msgs[-1]['ev'].append({'type': 'tool_use', 'toolName': b.get('name'), 'toolInput': b.get('input'), 'toolUseId': b.get('id')})
        # assistant turns in the native claude-chat format: plain text, or a JSON list of events when tools ran
        for m in msgs:
            ev = m.pop('ev', None)
            if ev is None: continue
            m['names'] = [e['toolName'] for e in ev if e['type'] == 'tool_use']
            m['content'] = json.dumps(ev, ensure_ascii=False) if m['names'] else '\n\n'.join(e['text'] for e in ev)
            m['text'] = '\n\n'.join(e['text'] for e in ev if e['type'] == 'text')
        msgs = [m for m in msgs if m['content']]
        if not any(m['role'] == 'user' for m in msgs): continue
        first_user = next(m['content'] for m in msgs if m['role'] == 'user')
        ttl = (title or ai_title or first_user.split('\n')[0])[:120].strip()
        day = (first_ts or '')[:10]
        arch = f"{slug(proj)}/{day}_{slug(ttl)[:50]}_{sid[:8]}.md"
        os.makedirs(os.path.join(out, 'archive', slug(proj)), exist_ok=True)
        with open(os.path.join(out, 'archive', arch), 'w', encoding='utf-8') as md:
            md.write(f"# {ttl}\n\nProject: {proj} · {first_ts} – {last_ts} · Session {sid}\n\n")
            for m in msgs:
                md.write(f"## {'Sam' if m['role']=='user' else 'Claude'}\n\n{m.get('text', m['content'])}\n\n")
                for n in m.get('names', []): md.write(f"- tool: {n}\n")
                if m.get('names'): md.write('\n')
        shutil.copy(path, os.path.join(out, 'sessions', fn))
        nd.write(json.dumps({'session_id': sid, 'project': proj, 'cwd': cwd, 'title': ttl, 'started_at': first_ts,
                             'updated_at': last_ts, 'messages': [{k: m[k] for k in ('role', 'content', 'created_at', 'tools')} for m in msgs], 'sha256': sha, 'archive_path': arch}, ensure_ascii=False) + '\n')
        stats.append((proj, day, len(msgs), ttl[:60]))
nd.close()
with tarfile.open(sys.argv[3], 'w:gz') as tf:
    for n in ('bundle.ndjson', 'sessions', 'archive'): tf.add(os.path.join(out, n), arcname=n)
for s in stats: print(*s, sep=' | ')
print(len(stats), 'sessies')
