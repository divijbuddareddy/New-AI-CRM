'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useSession } from '@/lib/session';
import { cx } from '@/components/ui';
import { ADMIN_SECTIONS } from '@/lib/admin';



export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const { can } = useSession();
  const sections = ADMIN_SECTIONS.filter((s) => can(s.perm));
  return (
    <div>
      {path !== '/admin' && (
        <nav className="mb-4 flex gap-1 overflow-x-auto border-b border-gray-200" aria-label="Admin sections">
          {sections.map((s) => (
            <Link key={s.href} href={s.href} className={cx('-mb-px border-b-2 px-3 py-2 whitespace-nowrap', path.startsWith(s.href) ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-gray-600 hover:text-gray-900')}>
              {s.label}
            </Link>
          ))}
        </nav>
      )}
      {children}
    </div>
  );
}
