"use client";

import Link from "next/link";
import { useParams } from "@/lib/routeParams";
import { Milestones } from "@/components/roadmap/Milestones";

export default function RoadmapPage() {
  const { id } = useParams<{ id: string }>();
  return <main className="mx-auto max-w-4xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Roadmap</h1>
    <p>Choose a milestone to open its saved plan and check the evidence for each acceptance criterion.</p>
    <Milestones projectId={id} />
    <Link href={`/projects/${id}/knowledge-base`} className="inline-block underline">Open Knowledge Base</Link>
  </main>;
}
