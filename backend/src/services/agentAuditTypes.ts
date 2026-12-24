/** Enum lists of the audit log (no imports, so pure modules and tests can use them). */
export const SYSTEM_TYPES = ['ssh', 'm365', 'ninjaone', 'unifi', 'gripp', 'agenthub', 'github', 'device', 'browser', 'messenger', 'bestand', 'web', 'overig'] as const;
export const ACTOR_TYPES = ['agent', 'user', 'task', 'bot', 'system'] as const;
export const TRIGGERS = ['chat', 'taak', 'telegram', 'whatsapp', 'delegatie', 'api'] as const;
export const SOURCES = ['tool', 'proxy', 'route', 'bot'] as const;
export const STATUSES = ['ok', 'fout', 'geweigerd', 'onbekend'] as const;
