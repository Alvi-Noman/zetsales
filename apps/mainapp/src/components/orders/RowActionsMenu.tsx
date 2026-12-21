import { useState } from 'react';
import { Ban, Check, Copy, Eye, MoreVertical, PhoneCall, PhoneOff, Undo2, UserX, UserCheck } from 'lucide-react';
import clsx from 'clsx';
import type { OrderDTO } from '@zetsales/shared';
import { Popover } from '../ui/Popover';
import { canCancel, canMoveToPending, inferCancelReason } from './reasons';

const PRIORITY_ELIGIBLE_STAGES = ['Pending', 'Flagged', 'On Hold', 'Confirmed'];

interface RowActionsMenuProps {
  order: OrderDTO;
  onView: () => void;
  onConfirm: () => void;
  onMoveToPending: () => void;
  onCancel: (reason: ReturnType<typeof inferCancelReason>) => void;
  onTogglePriority: (next: boolean) => void;
  onToggleBlock: (next: boolean) => void;
}

// A deliberate click target for quick single-row actions — the row itself only opens the drawer,
// so nothing here fires by accident the way the old hover-confirm button did.
export function RowActionsMenu({ order, onView, onConfirm, onMoveToPending, onCancel, onTogglePriority, onToggleBlock }: RowActionsMenuProps) {
  const [copied, setCopied] = useState(false);
  const canConfirm = order.stage === 'Pending' || order.stage === 'Flagged';
  const canMarkPriority = PRIORITY_ELIGIBLE_STAGES.includes(order.stage);

  return (
    <Popover
      align="right"
      widthClass="w-44"
      trigger={() => (
        <div className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer">
          <MoreVertical size={15} />
        </div>
      )}
    >
      {(close: () => void) => (
        <div className="py-1.5">
          <button
            onClick={() => {
              close();
              onView();
            }}
            className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
          >
            <Eye size={13} className="text-slate-400" /> View details
          </button>
          {canConfirm && (
            <button
              onClick={() => {
                close();
                onConfirm();
              }}
              className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              <PhoneCall size={13} className="text-slate-400" /> Confirm order
            </button>
          )}
          {order.isPriorityCall ? (
            <button
              onClick={() => {
                close();
                onTogglePriority(false);
              }}
              className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              <PhoneOff size={13} className="text-slate-400" /> Unmark priority
            </button>
          ) : (
            canMarkPriority && (
              <button
                onClick={() => {
                  close();
                  onTogglePriority(true);
                }}
                className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
              >
                <PhoneCall size={13} className="text-slate-400" /> Mark priority
              </button>
            )
          )}
          <button
            onClick={() => {
              navigator.clipboard.writeText(order.number);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
            className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
          >
            {copied ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} className="text-slate-400" />}
            {copied ? 'Copied' : 'Copy order ID'}
          </button>
          {order.customerPhone && (
            order.isCustomerBlocked ? (
              <button
                onClick={() => {
                  close();
                  onToggleBlock(false);
                }}
                className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
              >
                <UserCheck size={13} className="text-slate-400" /> Unblock customer
              </button>
            ) : (
              <button
                onClick={() => {
                  close();
                  onToggleBlock(true);
                }}
                className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-rose-600 hover:bg-rose-50"
              >
                <UserX size={13} /> Block customer
              </button>
            )
          )}
          {canMoveToPending(order) && (
            <button
              onClick={() => {
                close();
                onMoveToPending();
              }}
              className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              <Undo2 size={13} className="text-slate-400" /> Move to Pending
            </button>
          )}
          {canCancel(order.stage) && (
            <button
              onClick={() => {
                close();
                onCancel(inferCancelReason(order));
              }}
              className={clsx('flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-rose-600 hover:bg-rose-50')}
            >
              <Ban size={13} /> Cancel order
            </button>
          )}
        </div>
      )}
    </Popover>
  );
}
