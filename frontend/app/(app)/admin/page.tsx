'use client';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { Card, Empty, PageHeader } from '@/components/ui';
import { ADMIN_SECTIONS } from '@/lib/admin';

export default function AdminHub() {
  const { can } = useSession();
  const sections = ADMIN_SECTIONS.filter((s) => can(s.perm));
  return (
    <div>
      <PageHeader title="Administration" />
      {!sections.length ? (
        <Empty>Your role has no administration access.</Empty>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {sections.map((s) => (
            <Link key={s.href} href={s.href}>
              <Card className="h-full hover:border-brand-400">
                <div className="font-semibold">{s.label}</div>
                <p className="mt-1 text-gray-600">{s.desc}</p>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
