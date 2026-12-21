import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Check, Loader2, RotateCw } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getZetSiteSyncProgress, resyncStore, type ZetSiteSyncProgress } from '../../lib/commerceApi';
import { ZetSiteMark } from '../../components/auth/ZetSiteSignIn';

// Shown once, right after "Continue with ZetSite" brings a new store in, before the dashboard:
// the store's first import (commerce-service's zetsiteImport.ts) reported step by step. The steps
// follow the server's real progress, but never faster than one per STEP_MS, so a small store
// doesn't flash past and a big one shows its counts climbing.
const STEP_MS = 650;
const POLL_MS = 1000;
// A sync that never reported starting (e.g. commerce-service restarted mid-connect) is started again.
const KICK_AFTER_MS = 6000;

const STEPS = [
  { title: 'Connecting to your ZetSite store', doneTitle: 'Connected to ZetSite', weight: 5 },
  { title: 'Importing products', doneTitle: 'Products imported', weight: 35 },
  { title: 'Importing orders', doneTitle: 'Orders imported', weight: 40 },
  { title: 'Syncing inventory', doneTitle: 'Inventory synced', weight: 10 },
  { title: 'Turning on real-time sync', doneTitle: 'Real-time sync on', weight: 5 },
  { title: 'Preparing your dashboard', doneTitle: 'Dashboard ready', weight: 5 },
] as const;
const ALL_DONE = STEPS.length;

function serverStep(data: ZetSiteSyncProgress | null): number {
  const phase = data?.progress?.phase;
  // "done" from an earlier sync still counts only once the store says it's ready.
  if (data?.ready && !data.syncing) return ALL_DONE;
  switch (phase) {
    case 'reading':
    case 'products':
      return 1;
    case 'orders':
      return 2;
    case 'stock':
    case 'done':
      return 3;
    default:
      return 0;
  }
}

// Counts glide to their new value instead of jumping.
function useTweened(target: number) {
  const [value, setValue] = useState(target);
  const fromRef = useRef(target);
  useEffect(() => {
    const from = fromRef.current;
    if (from === target) return;
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 500);
      const next = Math.round(from + (target - from) * (1 - Math.pow(1 - t, 3)));
      fromRef.current = next;
      setValue(next);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return value;
}

const fmt = (n: number) => n.toLocaleString();

export function ZetSiteSetupPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const storeId = params.get('store');
  const connectError = params.get('error') === 'connect';

  const [data, setData] = useState<ZetSiteSyncProgress | null>(null);
  const [displayStep, setDisplayStep] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const kicked = useRef(false);
  const startedAt = useRef(Date.now());

  const target = serverStep(data);
  const complete = displayStep >= ALL_DONE;
  const storeName = data?.storeName || user?.businessName || 'your store';

  useEffect(() => {
    if (!storeId && !connectError) navigate('/home', { replace: true });
  }, [storeId, connectError, navigate]);

  // Poll the import until it finishes or stops.
  useEffect(() => {
    if (!storeId || complete || failed) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await getZetSiteSyncProgress(storeId);
        if (cancelled) return;
        setData(next);
        if (next.progress?.phase === 'failed' && !next.syncing) setFailed(true);
        // Not running, not finished and not failed: nothing is importing it.
        const neverStarted = !next.syncing && !next.ready && next.progress?.phase !== 'failed';
        if (neverStarted && !kicked.current && Date.now() - startedAt.current > KICK_AFTER_MS) {
          kicked.current = true;
          await resyncStore(storeId).catch(() => undefined);
        }
      } catch {
        // A blip; the next poll tries again.
      }
    };
    void poll();
    const id = window.setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [storeId, complete, failed]);

  // Walk the visible steps toward where the server is, one at a time.
  useEffect(() => {
    if (failed || displayStep >= target) return;
    const id = window.setTimeout(() => setDisplayStep((s) => s + 1), STEP_MS);
    return () => window.clearTimeout(id);
  }, [displayStep, target, failed]);

  useEffect(() => {
    if (!complete) return;
    const id = window.setTimeout(() => navigate('/home', { replace: true }), 1600);
    return () => window.clearTimeout(id);
  }, [complete, navigate]);

  const progress = data?.progress;
  const productsDone = useTweened(progress?.productsDone ?? 0);
  const ordersDone = useTweened(progress?.ordersDone ?? 0);
  const productsTotal = progress?.productsTotal ?? null;
  const ordersTotal = progress?.ordersTotal ?? null;

  // Overall bar: finished steps plus how far into the current one the counts are. Never goes back.
  const maxPercent = useRef(0);
  const percent = useMemo(() => {
    let p = STEPS.slice(0, Math.min(displayStep, ALL_DONE)).reduce((sum, s) => sum + s.weight, 0);
    if (displayStep === 1 && productsTotal) p += STEPS[1].weight * Math.min(1, productsDone / productsTotal);
    if (displayStep === 2 && ordersTotal) p += STEPS[2].weight * Math.min(1, ordersDone / ordersTotal);
    maxPercent.current = Math.max(maxPercent.current, Math.round(p));
    return maxPercent.current;
  }, [displayStep, productsDone, productsTotal, ordersDone, ordersTotal]);

  function detail(index: number, done: boolean): string {
    switch (index) {
      case 0:
        return done ? storeName : 'Linking your account securely';
      case 1:
        if (done) return productsTotal != null ? `${fmt(productsTotal)} products` : 'Catalog imported';
        if (progress?.phase === 'reading' || progress?.phase === 'connecting' || !productsTotal) return 'Reading your catalog…';
        return `${fmt(productsDone)} of ${fmt(productsTotal)}`;
      case 2:
        if (done) return ordersTotal != null ? `${fmt(ordersTotal)} orders` : 'Order history imported';
        return ordersTotal ? `${fmt(ordersDone)} of ${fmt(ordersTotal)}` : 'Reading order history…';
      case 3:
        return done ? 'Stock levels matched' : 'Matching stock levels for every variant';
      case 4:
        return done ? 'Products, orders and stock stay in step' : 'Subscribing to live store updates';
      default:
        return done ? "Let's go" : 'Almost there';
    }
  }

  async function retry() {
    if (!storeId) return;
    setRetrying(true);
    try {
      await resyncStore(storeId);
      setFailed(false);
      setDisplayStep(0);
      maxPercent.current = 0;
      startedAt.current = Date.now();
      kicked.current = true;
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className="relative flex min-h-screen w-full items-center justify-center overflow-hidden bg-slate-950 px-5 py-12 text-white">
      <div className="pointer-events-none absolute top-[-15%] left-[-10%] h-[460px] w-[460px] rounded-full bg-indigo-600/25 blur-[120px]" />
      <div className="pointer-events-none absolute bottom-[-15%] right-[-10%] h-[460px] w-[460px] rounded-full bg-violet-600/25 blur-[120px]" />

      <div className="relative z-10 w-full max-w-md animate-dialog-in">
        <Bridge state={connectError || failed ? 'error' : complete ? 'done' : 'active'} />

        {connectError ? (
          <Notice
            title="You're signed in"
            body="We couldn't connect your ZetSite store this time. You can connect it from Integrations in one click."
          >
            <Link to="/integrations" className="flex items-center justify-center gap-2 rounded-lg bg-white py-2.5 text-sm font-semibold text-slate-900 hover:bg-slate-100">
              Connect from Integrations <ArrowRight size={15} />
            </Link>
            <Link to="/home" className="py-2 text-center text-sm font-medium text-slate-400 hover:text-white">
              Go to dashboard
            </Link>
          </Notice>
        ) : (
          <>
            <div className="mt-8 text-center">
              <h1 className="font-outfit text-2xl font-bold tracking-tight">
                {failed ? 'The import stopped' : complete ? `${storeName} is ready` : `Setting up ${storeName}`}
              </h1>
              <p className="mt-2 text-sm text-slate-400">
                {failed
                  ? "Your store is connected, but the first import didn't finish."
                  : complete
                    ? 'Taking you to your dashboard…'
                    : 'Bringing your store over from ZetSite. This usually takes under a minute.'}
              </p>
            </div>

            <div className="mt-7 rounded-2xl border border-white/10 bg-white/[0.03] p-5 backdrop-blur">
              <div className="mb-5">
                <div className="mb-2 flex items-center justify-between text-xs font-medium text-slate-400">
                  <span>{complete ? 'Complete' : failed ? 'Stopped' : 'Syncing'}</span>
                  <span className="tabular-nums">{percent}%</span>
                </div>
                <div className="relative h-1.5 overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`relative h-full overflow-hidden rounded-full transition-[width] duration-700 ease-out ${failed ? 'bg-amber-400' : complete ? 'bg-emerald-400' : 'bg-gradient-to-r from-indigo-500 to-violet-400'}`}
                    style={{ width: `${Math.max(percent, 3)}%` }}
                  >
                    {!complete && !failed && <span className="zs-shimmer absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/40 to-transparent" />}
                  </div>
                </div>
              </div>

              <ol className="space-y-3.5">
                {STEPS.map((step, i) => {
                  const done = i < displayStep;
                  const active = i === displayStep && !failed;
                  const stopped = i === displayStep && failed;
                  return (
                    <li key={step.title} className="zs-step-in flex items-center gap-3" style={{ animationDelay: `${i * 70}ms` }}>
                      <StepIcon state={done ? 'done' : active ? 'active' : stopped ? 'error' : 'pending'} />
                      <div className="min-w-0 flex-1">
                        <p className={`text-sm font-semibold ${done || active ? 'text-white' : stopped ? 'text-amber-300' : 'text-slate-500'}`}>
                          {done ? step.doneTitle : step.title}
                        </p>
                        {(done || active) && <p className="truncate text-xs tabular-nums text-slate-400">{detail(i, done)}</p>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>

            {(failed || complete) && (
              <div className="mt-5 flex flex-col gap-2">
                {failed && (
                  <button
                    type="button"
                    onClick={retry}
                    disabled={retrying}
                    className="flex items-center justify-center gap-2 rounded-lg bg-white py-2.5 text-sm font-semibold text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                  >
                    {retrying ? <Loader2 size={15} className="animate-spin" /> : <RotateCw size={15} />} Try the import again
                  </button>
                )}
                <Link
                  to="/home"
                  replace
                  className={
                    complete
                      ? 'flex items-center justify-center gap-2 rounded-lg bg-white py-2.5 text-sm font-semibold text-slate-900 hover:bg-slate-100'
                      : 'py-2 text-center text-sm font-medium text-slate-400 hover:text-white'
                  }
                >
                  Go to dashboard {complete && <ArrowRight size={15} />}
                </Link>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ZetSite on the left, ZetSales on the right, data flowing between them.
function Bridge({ state }: { state: 'active' | 'done' | 'error' }) {
  return (
    <div className="flex items-center justify-center gap-4">
      <div className="zs-float flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-slate-900 shadow-xl shadow-black/40">
        <ZetSiteMark className="h-8 w-8" />
      </div>

      <div className="relative h-14 w-32" style={{ ['--zs-flow-distance' as string]: '128px' }}>
        <div
          className={`absolute inset-x-0 top-1/2 h-px -translate-y-1/2 ${state === 'done' ? 'bg-emerald-400/70' : state === 'error' ? 'bg-amber-400/40' : 'bg-white/15'}`}
        />
        {state === 'active' &&
          [0, 0.53, 1.06].map((delay) => (
            <span
              key={delay}
              className="zs-flow-dot absolute left-0 top-1/2 -mt-[3px] h-1.5 w-1.5 rounded-full bg-indigo-300 shadow-[0_0_10px_2px_rgba(129,140,248,0.7)]"
              style={{ animationDelay: `${delay}s` }}
            />
          ))}
        {state === 'done' && (
          <span className="absolute left-1/2 top-1/2 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 animate-pop-in items-center justify-center rounded-full bg-emerald-400 text-slate-950">
            <Check size={14} strokeWidth={3} />
          </span>
        )}
      </div>

      <div className="relative">
        {state === 'active' && <span className="zs-ring absolute inset-0 rounded-2xl border-2 border-indigo-400/60" />}
        <div
          className="zs-float relative flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-tr from-indigo-500 to-violet-500 text-xl font-bold shadow-xl shadow-indigo-500/30"
          style={{ animationDelay: '1.5s' }}
        >
          Z
        </div>
      </div>
    </div>
  );
}

function StepIcon({ state }: { state: 'done' | 'active' | 'pending' | 'error' }) {
  if (state === 'done') {
    return (
      <span className="flex h-6 w-6 shrink-0 animate-pop-in items-center justify-center rounded-full bg-emerald-400 text-slate-950">
        <Check size={13} strokeWidth={3} />
      </span>
    );
  }
  if (state === 'active') {
    return (
      <span className="relative flex h-6 w-6 shrink-0 items-center justify-center">
        <span className="absolute inset-0 animate-spin rounded-full border-2 border-indigo-400/90 border-t-transparent" />
        <span className="h-1.5 w-1.5 rounded-full bg-indigo-300" />
      </span>
    );
  }
  if (state === 'error') {
    return (
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-400/15 text-amber-300">
        <AlertTriangle size={13} />
      </span>
    );
  }
  return <span className="h-6 w-6 shrink-0 rounded-full border border-white/15" />;
}

function Notice({ title, body, children }: { title: string; body: string; children: ReactNode }) {
  return (
    <div className="mt-8">
      <div className="text-center">
        <h1 className="font-outfit text-2xl font-bold tracking-tight">{title}</h1>
        <p className="mt-2 text-sm text-slate-400">{body}</p>
      </div>
      <div className="mt-6 flex flex-col gap-2">{children}</div>
    </div>
  );
}
