import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet';
import { ComputerReadPanel } from './ComputerReadPanel';

export function ComputerReadSheet({
  jid,
  sessionId,
}: {
  jid: string;
  sessionId: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="min-h-11 w-full rounded-lg border px-3 py-2 text-left text-sm"
        onClick={() => setOpen(true)}
      >
        查看电脑状态
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          className="mx-auto max-h-[90dvh] max-w-2xl overflow-y-auto rounded-t-2xl pb-8"
          onCloseAutoFocus={(event) => {
            const target = triggerRef.current;
            if (!target?.isConnected) return;
            event.preventDefault();
            requestAnimationFrame(() => {
              if (target.isConnected) target.focus({ preventScroll: true });
            });
          }}
        >
          <SheetClose asChild>
            <button
              type="button"
              aria-label="关闭电脑状态"
              className="absolute right-3 top-3 flex size-11 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </SheetClose>
          <SheetHeader className="pr-16">
            <SheetTitle>电脑状态</SheetTitle>
            <SheetDescription>
              查看此会话的电脑资源和授权状态。
            </SheetDescription>
          </SheetHeader>
          <ComputerReadPanel jid={jid} sessionId={sessionId} />
        </SheetContent>
      </Sheet>
    </>
  );
}
