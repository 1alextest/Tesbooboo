"use client";

import { useEffect, useRef, useState } from "react";
import {
  ApiError, getZyraGraphSourceBinding, setZyraGraphSourceBinding,
  type GraphSourceBinding, type GraphSourceBindingResponse
} from "@/lib/api";

const EMPTY: GraphSourceBinding = {
  repositoryId: "", checkoutKey: "", refName: "development", selectionPrefixes: [], enabled: false
};

// GET can report an authorized but unconfigured project. A POST success must
// instead acknowledge the exact submitted binding (the native writer returns it).
function validBinding(value: unknown): value is GraphSourceBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  return [b.repositoryId, b.checkoutKey, b.refName].every(v => typeof v === "string" && v.trim().length > 0) &&
    typeof b.enabled === "boolean" && Array.isArray(b.selectionPrefixes) &&
    b.selectionPrefixes.every(v => typeof v === "string" && v.trim().length > 0);
}
function validBindingRead(value: unknown): value is GraphSourceBindingResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.configured === false ? r.binding === null : r.configured === true && validBinding(r.binding);
}
function acknowledgesBinding(value: unknown, submitted: GraphSourceBinding): boolean {
  if (!validBindingRead(value) || value.configured !== true || !value.binding) return false;
  const b = value.binding;
  return b.repositoryId === submitted.repositoryId && b.checkoutKey === submitted.checkoutKey &&
    b.refName === submitted.refName && b.enabled === submitted.enabled &&
    b.selectionPrefixes.length === submitted.selectionPrefixes.length &&
    b.selectionPrefixes.every((prefix, i) => prefix === submitted.selectionPrefixes[i]);
}

/**
 * Reuses the native Zyra change review, not a separate repository manager.
 * The backend never exposes the approved checkout root or credentials.
 */
export function SourceBindingSettings({ projectId }: { projectId: string }) {
  const [authorized, setAuthorized] = useState(false);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [form, setForm] = useState<GraphSourceBinding>({ ...EMPTY });
  const [prefixText, setPrefixText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lifetime = useRef<{ generation: number; attempt: object | null }>({ generation: 0, attempt: null });

  useEffect(() => {
    let alive = true;
    const state = lifetime.current;
    state.generation++;
    state.attempt = null;
    setLoading(true);
    setAuthorized(false);
    setOwnerOnly(false);
    setSaving(false);
    setNotice(null);
    setError(null);
    void getZyraGraphSourceBinding(projectId).then((response) => {
      if (!alive) return;
      if (!validBindingRead(response)) throw new Error("Invalid source binding response");
      setAuthorized(true);
      setOwnerOnly(false);
      setConfigured(response.configured);
      setForm(response.binding ?? { ...EMPTY });
      setPrefixText(response.binding?.selectionPrefixes.join("\n") ?? "");
      setError(null);
    }).catch((cause) => {
      if (!alive) return;
      // Non-owners should not see the administrative setup form.
      // This is presentation only; server-side ownership remains mandatory.
      const message = cause instanceof Error ? cause.message : "Could not load source settings";
      // The native owner-only read is the authority. A known 403 can explain
      // the next human action, but other errors must not be mistaken for
      // lack of permission or for an unconfigured source binding.
      const forbidden = cause instanceof ApiError && cause.status === 403;
      setAuthorized(false);
      setOwnerOnly(forbidden);
      setError(forbidden ? null : `Source binding settings could not be loaded: ${message}`);
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; state.generation++; };
  }, [projectId]);

  if (loading) return null;
  if (!authorized) {
    if (ownerOnly) return (
      <section aria-label="Source setup access" className="rounded-lg border border-[var(--border)] p-3 text-sm">
        <p>Source configuration is managed by a project owner. This account cannot inspect
          or change the source binding, so its configured state is unknown here.</p>
        <p className="mt-2 text-[var(--muted)]">
          To capture source changes, ask a project owner to verify the approved checkout
          and enable the binding. You can still review existing authorized QA records.
        </p>
      </section>
    );
    return error ? <p role="alert" className="text-sm">
      {error}
    </p> : null;
  }

  async function save() {
    // Own one submitted snapshot until its response settles. A second event
    // can arrive before React commits the disabled state.
    const state = lifetime.current;
    if (state.attempt) return;
    const generation = state.generation;
    const attempt = {};
    state.attempt = attempt;
    const isCurrent = () => state.generation === generation && state.attempt === attempt;
    setSaving(true);
    setNotice(null);
    setError(null);
    // Reconcile the existing authorized read once for either an unreadable
    // response or a decoded but inexact acknowledgement. Current matching
    // values cannot identify which request wrote them; never replay the POST.
    async function reconcileUnconfirmed() {
      try {
        const current = await getZyraGraphSourceBinding(projectId);
        if (!isCurrent()) return;
        if (!validBindingRead(current)) throw new Error("Invalid source binding response");
        setConfigured(current.configured);
        setForm(current.binding ?? { ...EMPTY });
        setPrefixText(current.binding?.selectionPrefixes.join("\n") ?? "");
        setError("Source binding save outcome unconfirmed. Current settings were reloaded; this does not confirm the save.");
      } catch {
        if (!isCurrent()) return;
        setAuthorized(false);
        setOwnerOnly(false);
        setConfigured(false);
        setForm({ ...EMPTY });
        setPrefixText("");
        setError("Source binding save outcome unconfirmed. Current settings could not be rechecked. Reload this page to recheck access.");
      }
    }
    try {
      const data = {
        ...form,
        selectionPrefixes: prefixText.trim()
          ? prefixText.split(/\r?\n/).map((part) => part.trim())
          : []
      };
      // The shared API can report a lost mutation response (and, on older
      // clients, unreadable successful response bodies as plain errors).
      // Without an HTTP error disposition, do not assume the write failed.
      let response: GraphSourceBindingResponse;
      try {
        response = await setZyraGraphSourceBinding(projectId, data);
      } catch (cause) {
        if (cause instanceof ApiError) throw cause;
        if (isCurrent()) await reconcileUnconfirmed();
        return;
      }
      if (!isCurrent()) return;
      if (!acknowledgesBinding(response, data)) {
        await reconcileUnconfirmed();
        return;
      }
      setConfigured(response.configured);
      if (response.binding) {
        setForm(response.binding);
        setPrefixText(response.binding.selectionPrefixes.join("\n"));
      }
      setNotice(response.binding?.enabled
        ? "Approved source binding saved. Capture still requires a valid server checkout."
        : "Source binding saved as disabled; graph capture is unavailable until enabled.");
    } catch (cause) {
      if (!isCurrent()) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        // A definitive native refusal supersedes the earlier owner-only read.
        // Do not keep administrative values or allow retries under that old basis.
        // Reload must obtain a fresh authorized read; ordinary validation/conflict/
        // transport failures still retain the draft for correction or recovery.
        setAuthorized(false);
        // A write refusal does not prove a subsequent read would be forbidden.
        setOwnerOnly(false);
        setConfigured(false);
        setForm({ ...EMPTY });
        setPrefixText("");
        setError(cause.status === 401
          ? "Source binding save was refused. Sign in again and reload this page to recheck access."
          : "Source binding save was refused. Reload this page to recheck access.");
      } else {
        setError(cause instanceof Error ? cause.message : "Source binding could not be saved");
      }
    } finally {
      if (isCurrent()) {
        state.attempt = null;
        setSaving(false);
      }
    }
  }

  return (
    <details className="rounded-lg border border-[var(--border)] p-4 text-sm" data-testid="zyra-source-binding">
      <summary className="cursor-pointer font-semibold">Project source binding (owners)</summary>
      <fieldset disabled={saving} aria-label="Project source binding settings" className="mt-3 min-w-0 space-y-3">
        <p className="text-[var(--muted)]">
          {configured ? "A project source binding exists." : "No project source binding has been configured."}
          {" "}Only an approved server checkout key can be used. Filesystem roots and credentials
          cannot be entered here. An empty selection checks the entire repository within source limits.
        </p>
        <label className="block">
          Repository identity (owner/repository)
          <input aria-label="Source repository identity" value={form.repositoryId}
            onChange={(event) => setForm({ ...form, repositoryId: event.target.value })}
            className="mt-1 w-full rounded border border-[var(--border)] bg-transparent p-2" />
        </label>
        <label className="block">
          Server-approved checkout key
          <input aria-label="Approved checkout key" value={form.checkoutKey}
            onChange={(event) => setForm({ ...form, checkoutKey: event.target.value })}
            className="mt-1 w-full rounded border border-[var(--border)] bg-transparent p-2" />
        </label>
        <label className="block">
          Git ref
          <input aria-label="Source Git ref" value={form.refName}
            onChange={(event) => setForm({ ...form, refName: event.target.value })}
            className="mt-1 w-full rounded border border-[var(--border)] bg-transparent p-2" />
        </label>
        <label className="block">
          Source selection prefixes (one relative path per line)
          <textarea aria-label="Source selection prefixes" value={prefixText}
            onChange={(event) => setPrefixText(event.target.value)} rows={3}
            className="mt-1 w-full rounded border border-[var(--border)] bg-transparent p-2" />
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={form.enabled}
            onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
          Enable configured source capture
        </label>
        {error && <p role="alert" className="text-[var(--destructive)]">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <button type="button" disabled={saving} onClick={() => void save()}
          className="rounded border border-[var(--border)] px-4 py-2 disabled:opacity-60">
          {saving ? "Saving source binding…" : "Save source binding"}
        </button>
      </fieldset>
    </details>
  );
}
