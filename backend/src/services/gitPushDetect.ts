/** Herkenning van git/gh-push-commando's voor de auditlog-risicoregels (puur, geen imports). Heuristiek, geen beveiligingsgrens. Alleen de detectie uit another installation; het owner-beleid (gitPushPolicy) hoort bij de NAS niet. */

/** git [global options] push|send-pack|subtree push|lfs push|svn dcommit, also nested in bash -c "...", eval, xargs, $(...). */
const GIT_PUSH_RE = /(?:^|[\s;&|(`'"=])git(?:\.exe)?(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env)(?:=|\s+)\S+|--[a-z][\w-]*|-[pPh]))*\s+(?:push|send-pack|subtree\s+push|lfs\s+push|svn\s+dcommit)\b/i;
/** gh commands that push a branch or write to a repo. */
const GH_WRITE_RE = /(?:^|[\s;&|(`'"])gh\s+(?:(?:-R|--repo)\s+\S+\s+)?(?:pr\s+(?:create|merge)|repo\s+(?:create|sync|fork|clone\s+\S+\s+--push)|release\s+(?:create|upload|edit)|workflow\s+run|gist\s+create|issue\s+(?:create|comment)|auth\s+setup-git)\b/i;
const GH_API_WRITE_RE = /(?:^|[\s;&|(`'"])gh\s+api\b[^\n;&|]*?(?:(?:-X|--method)[\s=]*['"]?(?:POST|PUT|PATCH|DELETE)\b|\s-[fF]\s|\s--(?:raw-)?field\b|\s--input\b)/i;
/** Direct API write to a git host with curl/wget (a push without git). */
const HOST_API_WRITE_RE = /\b(?:curl|wget|http|xh)\b(?=[^\n;&|]*(?:api\.github\.com|gitlab\.[\w.]+\/api|bitbucket\.org\/(?:api|\d)|dev\.azure\.com|\/api\/v[34]\/projects))(?=[^\n;&|]*(?:(?:-X|--request)[\s=]*['"]?(?:POST|PUT|PATCH|DELETE)\b|\s-d\s|\s--data|\s-T\s|--upload-file))/i;

export interface PushMatch { kind: 'git' | 'gh' | 'api' }

/** The push-like action in a shell command, or null. */
export function detectPush(command: string): PushMatch | null {
  const c = String(command ?? '').slice(0, 50_000);
  if (!c) return null;
  if (GIT_PUSH_RE.test(c)) return { kind: 'git' };
  if (GH_WRITE_RE.test(c) || GH_API_WRITE_RE.test(c)) return { kind: 'gh' };
  if (HOST_API_WRITE_RE.test(c)) return { kind: 'api' };
  return null;
}
export const isPushCommand = (command: string): boolean => detectPush(command) !== null;
