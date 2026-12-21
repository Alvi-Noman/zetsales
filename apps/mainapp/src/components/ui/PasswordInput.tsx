import { forwardRef, useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import clsx from 'clsx';

/** A password field with an eye button to show or hide what was typed. Use it for every password. */
export const PasswordInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>>(
  ({ className, ...props }, ref) => {
    const [shown, setShown] = useState(false);
    return (
      <>
        <input ref={ref} {...props} type={shown ? 'text' : 'password'} className={clsx(className, '!pr-10')} />
        <button
          type="button"
          onClick={() => setShown((v) => !v)}
          aria-label={shown ? 'Hide password' : 'Show password'}
          title={shown ? 'Hide password' : 'Show password'}
          aria-pressed={shown}
          className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:text-slate-600"
        >
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </>
    );
  },
);
PasswordInput.displayName = 'PasswordInput';
