export type Role = 'user' | 'admin';
export const isAdminRole = (r?: string | null): boolean => r === 'admin';
