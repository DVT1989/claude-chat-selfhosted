/** Rollen op de NAS: user < admin. Geen imports, zodat elke module dit veilig kan gebruiken. */
export type Role = 'user' | 'admin';
export const isAdminRole = (role?: string | null): boolean => role === 'admin';
