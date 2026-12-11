"use client";

import { useEffect, useRef, useState } from "react";
import {
  ApiError, getZyraGraphSourceBinding, setZyraGraphSourceBinding,
  type GraphSourceBinding
} from "@/lib/api";

const EMPTY: GraphSourceBinding = {
  repositoryId: "", checkoutKey: "", refName: "development", selectionPrefixes: [], enabled: false
};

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
      setError(forbidden ? null : message);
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
      Source binding settings could not be loaded: {error}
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
    try {
      const data = {
        ...form,
        selectionPrefixes: prefixText.trim()
          ? prefixText.split(/\r?\n/).map((part) => part.trim())
          : []
      };
      const response = await setZyraGraphSourceBinding(projectId, data);
      if (!isCurrent()) return;
      setConfigured(response.configured);
      if (response.binding) {
        setForm(response.binding);
        setPrefixText(response.binding.selectionPrefixes.join("\n"));
      }
      setNotice(response.binding?.enabled
        ? "Approved source binding saved. Capture still requires a valid server checkout."
        : "Source binding saved as disabled; graph capture is unavailable until enabled.");
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : "Source binding could not be saved");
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
