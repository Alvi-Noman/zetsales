import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { zetsiteLoginUrl } from '../../lib/commerceApi';

// Why a "Continue with ZetSite" round trip came back to the sign-in page (zetsiteLoginController.ts).
const ERRORS: Record<string, string> = {
  cancelled: 'ZetSite sign-in was cancelled.',
  expired: 'That sign-in attempt expired. Please try again.',
  failed: "We couldn't sign you in with ZetSite. Please try again.",
  unavailable: "Signing in with ZetSite isn't available right now.",
  unsupported: "ZetSite didn't share your account details. Please try again in a few minutes.",
  'link-required':
    'A ZetSales account already uses this email. Sign in with your password once and connect ZetSite from Integrations. After that, Continue with ZetSite signs you straight in.',
};

export function useZetSiteSignInError(): string {
  const [params] = useSearchParams();
  const reason = params.get('zetsite');
  return reason ? (ERRORS[reason] ?? ERRORS.failed) : '';
}

export function ZetSiteMark({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-md bg-slate-950 font-bold text-[#c6f432] ${className}`}>
      <svg viewBox="0 0 16 16" className="h-[62%] w-[62%]" aria-hidden="true">
        <path d="M3 3.5h10L4.5 12.5H13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

// One click: ZetSite signs the merchant in, creates their workspace from their store if they
// don't have one, and connects the store.
export function ZetSiteSignInButton({ label = 'Continue with ZetSite' }: { label?: string }) {
  const [redirecting, setRedirecting] = useState(false);

  return (
    <>
      <a
        href={zetsiteLoginUrl()}
        onClick={() => setRedirecting(true)}
        aria-disabled={redirecting}
        className={`flex w-full items-center justify-center gap-2.5 rounded-lg border border-slate-200 bg-white py-2.5 text-sm font-semibold text-slate-900 shadow-sm transition hover:border-slate-300 hover:bg-slate-50 ${redirecting ? 'pointer-events-none opacity-70' : ''}`}
      >
        {redirecting ? <Loader2 size={16} className="animate-spin" /> : <ZetSiteMark />}
        {label}
      </a>
      <p className="mt-2 text-center text-xs text-slate-400">Your products, orders and stock come over automatically.</p>
      <div className="my-6 flex items-center gap-3">
        <div className="h-px flex-1 bg-slate-200" />
        <span className="text-xs font-medium uppercase tracking-wider text-slate-400">or</span>
        <div className="h-px flex-1 bg-slate-200" />
      </div>
    </>
  );
}
