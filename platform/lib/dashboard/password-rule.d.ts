export const passwordMessages: Record<'weak_password' | 'password_too_long', string>;
export function passwordProblem(password: string): 'weak_password' | 'password_too_long' | null;
