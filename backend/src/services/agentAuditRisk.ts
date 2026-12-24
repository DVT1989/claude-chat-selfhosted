/**
 * Risk level of one audit event (laag | midden | hoog). Pure, rule based; a heuristic for filtering,
 * not a security verdict. Unknown actions are 'midden' when they look like a change, otherwise 'laag'.
 */
import { isPushCommand } from './gitPushDetect';

export type Risk = 'laag' | 'midden' | 'hoog';

export interface RiskInput {
  systemType?: string | null;
  action?: string | null;     // tool name or route action, e.g. 'Bash', 'ssh.exec', 'POST'
  command?: string | null;    // shell command or request line, when there is one
  method?: string | null;     // HTTP method for proxy calls
  path?: string | null;       // URL path or file path
  outsideWorkspace?: boolean; // write outside the own workspace
}

const HIGH_CMD: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)/, /\brm\s+\S/, /\bunlink\b/, /\bshred\b/, /\bdd\s+[^\n]*\bof=/, /\bmkfs(\.\w+)?\b/, /\bwipefs\b/, /\bfdisk\b|\bparted\b/,
  /\b(shutdown|reboot|poweroff|halt)\b/, /\binit\s+[06]\b/, /\bkill(all)?\s+-9\b/, /\bpkill\b/,
  /\b(drop|truncate)\s+(table|database|schema)\b/i, /\bdelete\s+from\b/i,
  /\bchmod\b/, /\bchown\b/, /\bchgrp\b/, /\bsetfacl\b/, /\b(usermod|useradd|userdel|adduser|deluser|groupadd|gpasswd|visudo)\b/, /\bpasswd\b|\bchpasswd\b/,
  /\bsudo\b/, /\bsu\s+-?\s*\w*/, /\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm|compose\s+down)\b/, /\bsystemctl\s+(stop|disable|mask)\b/,
  /\bgit\s+(push\s+[^\n]*--force|push\s+-f|reset\s+--hard|clean\s+-[a-z]*f)/, /\biptables\b|\bufw\b|\bcsf\s+-[dtr]\b/,
  /\bRemove-(Item|Mailbox|User|Computer)\b/i, /\bSet-(ExecutionPolicy|MailboxPermission)\b/i, /\bformat-volume\b/i,
];
const MID_CMD: RegExp[] = [
  />>?\s*[^\s&|]/, /\btee\b/, /\b(mv|cp|rsync|scp|sftp|ln|mkdir|touch|truncate|install)\b/, /\bsed\s+(-[a-z]*i|--in-place)/, /\bgit\s+(push|commit|merge|rebase|checkout|pull)\b/,
  /\b(apt|apt-get|yum|dnf|npm|pip|pip3|composer|gem)\s+(install|remove|upgrade|update|uninstall)\b/, /\bsystemctl\s+(restart|start|reload|enable)\b/, /\bservice\s+\S+\s+(restart|start|reload)\b/,
  /\bdocker\s+(run|exec|restart|start|stop|build|compose\s+up|cp)\b/, /\b(wp|php\s+artisan)\s+\S*\s*(update|install|activate|deactivate|delete|plugin|user)\b/, /\bcurl\b[^\n]*(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s|-F\s|--upload)/i,
  /\b(New|Set|Add|Update|Enable|Disable|Install|Start|Stop|Restart)-\w+/i,
];
const SEND_RE = /(sendmail|\/send\b|\/messages\/send|send-?mail|\/reply|\/forward|\/telegram|\/whatsapp|\/sms\b|\/call\b)/i;
const RIGHTS_PATH_RE = /(roleassign|\/roles?\b|\/licen[cs]e|assignlicense|\/permissions?\b|\/members?\b|\/memberof|\/users?\/[^/]+\/(?:authentication|revoke|password)|\/grants?\b|\/policies|\/appRoleAssignments)/i;

export function riskOf(i: RiskInput): Risk {
  const cmd = (i.command ?? '').slice(0, 20_000);
  const path = (i.path ?? '').slice(0, 2000);
  const method = (i.method ?? '').toUpperCase();
  const action = (i.action ?? '').toLowerCase();
  const sys = (i.systemType ?? '').toLowerCase();

  if (i.outsideWorkspace) return 'hoog';
  if (method === 'DELETE' || /(^|[._:/-])(delete|remove|destroy|wipe|purge|format|reboot|shutdown)($|[._:/-])/.test(action)) return 'hoog';
  if (sys === 'messenger' && /(send|stuur|post)/i.test(action + ' ' + method + ' ' + path)) return 'hoog';
  if (SEND_RE.test(path) && method !== 'GET') return 'hoog';
  if (RIGHTS_PATH_RE.test(path) && method !== 'GET' && method !== '') return 'hoog';
  if (/(fill|type|password|wachtwoord|login)/.test(action) && sys === 'browser') return 'hoog';
  if (cmd && isPushCommand(cmd)) return 'hoog'; // every push attempt (git, gh, other remotes), allowed or denied
  if (cmd && HIGH_CMD.some((r) => r.test(cmd))) return 'hoog';

  if (['POST', 'PUT', 'PATCH'].includes(method)) return 'midden';
  if (/(^|[._:/-])(write|edit|update|create|upload|put|patch|move|copy|set|add|exec|run|click|act|navigate|install|restart|start|stop)($|[._:/-])/.test(action)) return 'midden';
  const cmdNoNull = cmd.replace(/\d?>>?\s*\/dev\/null|2>&1/g, '');
  if (cmd && MID_CMD.some((r) => r.test(cmdNoNull))) return 'midden';
  if ((sys === 'ssh' || sys === 'device') && cmd && !isReadOnlyCommand(cmd)) return 'midden';
  return 'laag';
}

const READONLY_START = /^\s*(ls|cat|head|tail|grep|egrep|rg|find|stat|df|du|free|uptime|top|ps|pgrep|whoami|id|hostname|uname|date|pwd|echo|env|printenv|which|command\s+-v|file|wc|sort|uniq|awk|cut|journalctl|dmesg|lsblk|lscpu|ip\s+(a|addr|r|route|link)|ss|netstat|dig|nslookup|ping|curl\s+(-s\s+)?(-I\s+)?https?:|git\s+(status|log|diff|show|branch|remote)|docker\s+(ps|logs|inspect|images|stats)|systemctl\s+(status|is-active|list-units|is-enabled)|crontab\s+-l|wp\s+\S+\s+(list|get|status|version)|getent|last|w|who|lsof|nproc|mount|openssl\s+(x509|s_client)|tar\s+-?t|zcat|zgrep|sed\s+-n|jq|yq|test|\[)\b/;

/** Conservative: only a plain pipeline of read commands counts; anything with a redirect/substitution that writes does not. */
export function isReadOnlyCommand(cmd: string): boolean {
  const parts = cmd.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  if (!parts.length) return true;
  if (/(^|[^>&0-9])>(?!&)/.test(cmd.replace(/2>\s*\/dev\/null|>\s*\/dev\/null|2>&1/g, ''))) return false;
  return parts.every((p) => READONLY_START.test(p));
}
