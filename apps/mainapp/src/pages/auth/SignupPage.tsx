import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, Check, Loader2, Lock, Mail } from 'lucide-react';
import clsx from 'clsx';
import { AuthLayout } from '../../components/auth/AuthLayout';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../lib/api';
import { ZetSiteSignInButton } from '../../components/auth/ZetSiteSignIn';

export function SignupPage() {
  const { signup } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Second step: the 6-digit code emailed to prove the address.
  const [askingCode, setAskingCode] = useState(false);
  const [code, setCode] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const hasMinLength = password.length >= 8;
  const resendIn = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => {
    if (!resendIn) return;
    const timer = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [resendIn, now]);

  /** Emails a code; true when one is on its way. */
  const sendCode = async (): Promise<boolean> => {
    setError('');
    try {
      const res = await api.post('/auth/signup/code', { email });
      setResendAt(Date.now() + (res.data.resendIn ?? 60) * 1000);
      setNow(Date.now());
      return true;
    } catch (err) {
      const data = (err as { data?: { resendIn?: number } }).data;
      if (data?.resendIn) {
        // One was sent a moment ago and still works.
        setResendAt(Date.now() + data.resendIn * 1000);
        setNow(Date.now());
        return true;
      }
      setError(err instanceof Error ? err.message : 'Could not send the code.');
      return false;
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!hasMinLength) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setSubmitting(true);
    try {
      if (await sendCode()) {
        setCode('');
        setAskingCode(true);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const createAccount = async (typed: string) => {
    setError('');
    setSubmitting(true);
    try {
      await signup(email, password, typed);
      navigate('/onboarding', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create your account.');
      if ((err as { data?: { expired?: boolean } }).data?.expired) setResendAt(0);
      setCode('');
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

  if (askingCode) {
    return (
      <AuthLayout>
        <button
          type="button"
          onClick={() => {
            setAskingCode(false);
            setError('');
          }}
          className="mb-6 flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-slate-700"
        >
          <ArrowLeft size={15} />
          Back
        </button>
        <div className="mb-8">
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Check your email</h2>
          <p className="mt-1.5 text-sm text-slate-500">
            We sent a 6-digit code to <span className="break-words font-medium text-slate-700">{email}</span>.
          </p>
        </div>

        {error && (
          <div className="mb-5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">{error}</div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void createAccount(code);
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="signup-code" className="mb-1.5 block text-sm font-medium text-slate-700">Code</label>
            <input
              id="signup-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              autoFocus
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(e) => {
                const typed = e.target.value.replace(/\D/g, '').slice(0, 6);
                setCode(typed);
                // Pasting or finishing the code creates the account at once.
                if (typed.length === 6 && !submitting) void createAccount(typed);
              }}
              className="w-full rounded-lg border border-slate-200 py-3 text-center text-2xl font-semibold tracking-[0.5em] text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15"
            />
            <div className="mt-2 text-xs text-slate-500">
              {resendIn ? (
                `You can ask for a new code in ${resendIn}s.`
              ) : (
                <button type="button" disabled={submitting} onClick={() => void resend()} className="font-semibold text-indigo-600 hover:text-indigo-700 disabled:text-slate-400">
                  Send a new code
                </button>
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting || code.length !== 6}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
          >
            {submitting && <Loader2 size={15} className="animate-spin" />}
            Create account
          </button>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <div className="mb-8">
        <h2 className="text-2xl font-bold tracking-tight text-slate-900">Create your workspace</h2>
        <p className="mt-1.5 text-sm text-slate-500">Start managing your COD business in minutes.</p>
      </div>

      {error && (
        <div className="mb-5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">{error}</div>
      )}

      <ZetSiteSignInButton label="Sign up with ZetSite" />

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1.5 block text-sm font-medium text-slate-700">Email address</label>
          <div className="relative">
            <Mail size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@business.com"
              className="w-full rounded-lg border border-slate-200 py-2.5 pl-9 pr-3 text-sm text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15"
            />
          </div>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-slate-700">Password</label>
          <div className="relative">
            <Lock size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <PasswordInput
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 8 characters"
              className="w-full rounded-lg border border-slate-200 py-2.5 pl-9 pr-3 text-sm text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15"
            />
          </div>
          {password.length > 0 && (
            <div className={clsx('mt-1.5 flex items-center gap-1.5 text-xs', hasMinLength ? 'text-emerald-600' : 'text-slate-400')}>
              <Check size={12} />
              At least 8 characters
            </div>
          )}
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
        >
          {submitting && <Loader2 size={15} className="animate-spin" />}
          Continue
        </button>
      </form>

      <p className="mt-6 text-center text-sm text-slate-500">
        Already have an account?{' '}
        <Link to="/login" className="font-semibold text-indigo-600 hover:text-indigo-700">
          Sign in
        </Link>
      </p>
    </AuthLayout>
  );
}
