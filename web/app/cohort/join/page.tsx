import CohortInviteGate from '@/components/CohortInviteGate';

export default async function CohortJoinPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const params = await searchParams;
  return (
    <main className="min-h-screen bg-slate-100 px-4 py-10">
      <CohortInviteGate initialCode={params?.code ?? ''} />
    </main>
  );
}
