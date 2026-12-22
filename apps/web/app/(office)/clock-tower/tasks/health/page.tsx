import Link from 'next/link';

import { OperatorQueueHealth } from '../../../../../components/tasks/operator-queue-health';

export const metadata = { title: 'Queue Health — FLUX-88' };

export default function QueueHealthPage() {
  return (
    <section aria-labelledby="queue-health-title">
      <Link href="/clock-tower/tasks" className="text-sm text-cyan-neon underline">← Task Board</Link>
      <h1 id="queue-health-title" className="neon-glow mt-3 text-2xl font-bold text-amber-warm">
        Queue Health
      </h1>
      <p className="mb-5 mt-1 text-sm text-cyan-soft">
        Monitor running work, retries, and recent failures from one place.
      </p>
      <OperatorQueueHealth />
    </section>
  );
}
