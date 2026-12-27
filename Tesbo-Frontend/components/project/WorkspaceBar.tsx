"use client";

import { useEffect, useId, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconChevronDown } from "@tabler/icons-react";
import { useTopBarSlots } from "@/components/TopBarSlots";

const narrow = "(max-width: 1099px)";
function subscribe(notify: () => void) {
  const query = window.matchMedia(narrow);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

/** Keep the single set of page actions out of the fixed-height header on small screens. */
export function WorkspaceBar({ breadcrumb, children }: { breadcrumb: ReactNode; children: ReactNode }) {
  const { startEl, endEl, setFilled } = useTopBarSlots();
  const compact = useSyncExternalStore(subscribe, () => window.matchMedia(narrow).matches, () => false);
  const id = useId();
  useEffect(() => {
    setFilled(true);
    return () => setFilled(false);
  }, [setFilled]);
  if (!startEl || !endEl) return null;
  if (!compact) return <>{createPortal(breadcrumb, startEl)}{createPortal(children, endEl)}</>;

  return createPortal(
    <>
      <button type="button" popoverTarget={id} aria-label="Page actions"
        className="inline-flex h-9 items-center gap-1 rounded-lg border border-[var(--border)] px-2 text-sm font-medium">
        <span className="max-[370px]:sr-only">Actions</span><IconChevronDown size={16} aria-hidden />
      </button>
      <div id={id} popover="auto" aria-label="Page actions" role="group"
        className="fixed inset-auto right-3 top-14 m-0 max-h-[75dvh] w-[min(25rem,calc(100vw-5.25rem))] overflow-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-[var(--foreground)] shadow-xl"
        onClick={event => {
          const control = (event.target as Element).closest("button,a");
          if (control && !control.hasAttribute("aria-expanded")) event.currentTarget.hidePopover();
        }}>
        <div className="mb-3 border-b border-[var(--border)] pb-3 [&_nav]:flex-wrap">{breadcrumb}</div>
        {children}
      </div>
    </>, startEl
  );
}
