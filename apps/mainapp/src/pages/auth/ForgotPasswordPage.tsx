import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, Check, CheckCircle2, Loader2, Lock, Mail } from 'lucide-react';
import clsx from 'clsx';
import { AuthLayout } from '../../components/auth/AuthLayout';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { requestPasswordReset, resetPassword } from '../../lib/passwordResetApi';

const FIELD =
  'w-full rounded-lg border border-slate-200 py-2.5 pl-9 pr-3 text-sm text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15';

/** A forgotten password in two steps: the email, then the emailed 6-digit code with a new password. */
export function ForgotPasswordPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [step, setStep] = useState<'email' | 'code' | 'done'>('email');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const hasMinLength = password.length >= 8;
  const mismatch = confirmPassword.length > 0 && password !== confirmPassword;
  const canReset = code.length === 6 && hasMinLength && password === confirmPassword && !submitting;
  const resendIn = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => {
    if (!resendIn) return;
    const timer = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [resendIn, now]);

  const sendCode = async (): Promise<boolean> => {
    setError('');
    try {
      // The reply is the same whether or not the email has an account.
      const resendInS = await requestPasswordReset(email);
      setResendAt(Date.now() + resendInS * 1000);
      setNow(Date.now());
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
      return false;
    }
  };

  const handleEmail = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      if (await sendCode()) {
        setCode('');
        setStep('code');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleReset = async (e: FormEvent) => {
    e.preventDefault();
    if (!canReset) return;
    setError('');
    setSubmitting(true);
    try {
      await resetPassword(email, code, password);
      setStep('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change your password.');
      if ((err as { data?: { expired?: boolean } }).data?.expired) {
        setResendAt(0);
        setCode('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const resend = async () => {
    setSubmitting(true);
    try {
      if (await sendCode()) setCode('');
    } finally {
      setSubmitting(false);
    }
  };

  const errorBox = error ? (
    <div className="mb-5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">{error}</div>
  ) : null;

  if (step === 'done') {
    return (
      <AuthLayout>
        <div className="flex flex-col items-center text-center">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-50">
            <CheckCircle2 size={22} className="text-emerald-600" />
          </div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Password updated</h2>
          <p className="mt-1.5 text-sm text-slate-500">You can now sign in with your new password. Other devices have been signed out.</p>
          <button
            onClick={() => navigate('/login', { replace: true })}
            className="mt-6 rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-800"
          >
            Go to sign in
          </button>
        </div>
      </AuthLayout>
    );
  }

  if (step === 'code') {
    return (
      <AuthLayout>
        <button
          type="button"
          onClick={() => {
            setStep('email');
            setError('');
          }}
          className="mb-6 flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-slate-700"
        >
          <ArrowLeft size={15} />
          Back
        </button>
        <div className="mb-8">
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Set a new password</h2>
          <p className="mt-1.5 text-sm text-slate-500">
            If an account exists for <span className="break-words font-medium text-slate-700">{email}</span>, we've sent it a 6-digit code.
          </p>
        </div>

        {errorBox}

        <form onSubmit={handleReset} className="space-y-4">
          <div>
            <label htmlFor="reset-code" className="mb-1.5 block text-sm font-medium text-slate-700">Code</label>
            <input
              id="reset-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              autoFocus
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="w-full rounded-lg border border-slate-200 py-3 text-center text-2xl font-semibold tracking-[0.5em] text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15"
            />
            <div className="mt-2 text-xs text-slate-500">
              {resendIn ? (
                `Nothing yet? Check spam. You can ask for a new code in ${resendIn}s.`
              ) : (
                <button type="button" disabled={submitting} onClick={() => void resend()} className="font-semibold text-indigo-600 hover:text-indigo-700 disabled:text-slate-400">
                  Send a new code
                </button>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="new-password" className="mb-1.5 block text-sm font-medium text-slate-700">New password</label>
            <div className="relative">
              <Lock size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <PasswordInput
                id="new-password"
                autoComplete="new-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
                className={FIELD}
              />
            </div>
            {password.length > 0 && (
              <div className={clsx('mt-1.5 flex items-center gap-1.5 text-xs', hasMinLength ? 'text-emerald-600' : 'text-slate-400')}>
                <Check size={12} />
                At least 8 characters
              </div>
            )}
          </div>

          <div>
            <label htmlFor="confirm-password" className="mb-1.5 block text-sm font-medium text-slate-700">Confirm new password</label>
            <div className="relative">
              <Lock size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <PasswordInput
                id="confirm-password"
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter your new password"
                className={FIELD}
              />
            </div>
            {mismatch && <p className="mt-1.5 text-xs font-medium text-rose-600">Passwords don't match.</p>}
          </div>

          <button
            type="submit"
            disabled={!canReset}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
          >
            {submitting && <Loader2 size={15} className="animate-spin" />}
            Update password
          </button>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <div className="mb-8">
        <h2 className="text-2xl font-bold tracking-tight text-slate-900">Forgot your password?</h2>
        <p className="mt-1.5 text-sm text-slate-500">Enter your email and we'll send you a code to reset it.</p>
      </div>

      {errorBox}

      <form onSubmit={handleEmail} className="space-y-4">
        <div>
          <label htmlFor="reset-email" className="mb-1.5 block text-sm font-medium text-slate-700">Email address</label>
          <div className="relative">
            <Mail size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              id="reset-email"
              type="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@business.com"
              className={FIELD}
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
        >
          {submitting && <Loader2 size={15} className="animate-spin" />}
          Send code
        </button>
      </form>

      <p className="mt-6 text-center text-sm text-slate-500">
        Remembered it?{' '}
        <Link to="/login" className="font-semibold text-indigo-600 hover:text-indigo-700">
          Back to sign in
        </Link>
      </p>
    </AuthLayout>
  );
}
