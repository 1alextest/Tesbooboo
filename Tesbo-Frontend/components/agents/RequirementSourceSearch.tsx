import Link from "next/link";
import { useRef, useState } from "react";
import { searchKnowledgeBase } from "@/lib/api";

type Source = { id: string; title: string; kind: string; status: string };

export function RequirementSourceSearch({ projectId, title }: { projectId: string; title: string }) {
  const [query, setQuery] = useState(title);
  const [results, setResults] = useState<Source[] | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  async function search() {
    const id = ++request.current;
    setPending(true);
    setFailed(false);
    setResults(null);
    try {
      const response = await searchKnowledgeBase(projectId, { q: query.trim(), type: "document" });
      if (request.current !== id) return;
      setResults(response.list.flatMap(item => {
        if (item.type !== "document" || !("documentType" in item) || item.projectId !== projectId ||
          (item.documentType !== "policy" && item.documentType !== "user_manual")) return [];
        return [{ id: item.id, title: item.title, kind: item.documentType === "policy" ? "Policy" : "User manual", status: item.status }];
      }));
    } catch {
      if (request.current === id) setFailed(true);
    } finally {
      if (request.current === id) setPending(false);
    }
  }

  return <details className="rounded-lg border border-[var(--border)] p-3 text-sm">
    <summary className="cursor-pointer font-medium">Find related manuals and policies</summary>
    <form className="mt-2 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void search(); }}>
      <label>Search project documents <input value={query} onChange={event => {
        ++request.current;
        setQuery(event.target.value);
        setResults(null);
        setFailed(false);
        setPending(false);
      }} /></label>
      <button type="submit" disabled={!query.trim() || pending}>{pending ? "Searching…" : "Find sources"}</button>
    </form>
    {failed && <p role="alert">Document search was unavailable. Retry the search.</p>}
    {results && <div aria-live="polite">
      <p>{results.length ? "Possible sources from the first 50 document matches. Check the document’s revision and applicability." : "No manuals or policies in the first 50 document matches. Try another term."}</p>
      <ul>{results.map(source => <li key={source.id}>
        <Link className="underline" href={`/projects/${projectId}/knowledge-base/documents/${source.id}`}>{source.title}</Link>
        {" · "}{source.kind} · {source.status}
      </li>)}</ul>
    </div>}
  </details>;
}
