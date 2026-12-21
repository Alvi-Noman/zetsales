import { api } from './api';

/** Emails a 6-digit code; resolves to the seconds until another may be asked for. */
export async function requestPasswordReset(email: string): Promise<number> {
  const res = await api.post('/auth/forgot-password', { email });
  return res.data.resendIn ?? 60;
}

export async function resetPassword(email: string, code: string, newPassword: string): Promise<void> {
  await api.post('/auth/reset-password', { email, code, newPassword });
}
