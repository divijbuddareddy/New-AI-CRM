'use client';
import { use } from 'react';
import { DirectoryDetail } from '@/components/directory';
export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <DirectoryDetail kind="organizations" id={id} />;
}
