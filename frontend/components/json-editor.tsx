'use client';
import { useState } from 'react';
import { Button, Textarea } from './ui';

/** Small JSON editor for structured admin settings: validates before calling onSave. */
export function JsonEditor({ value, onSave, rows = 12 }: { value: any; onSave: (v: any) => Promise<any>; rows?: number }) {
  const [text, setText] = useState(() => JSON.stringify(value, null, 2));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-2">
      <Textarea rows={rows} className="font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="JSON" />
      {err && <p className="text-xs text-red-700">{err}</p>}
      <Button
        variant="primary"
        size="sm"
        busy={busy}
        onClick={async () => {
          let v: any;
          try {
            v = JSON.parse(text);
          } catch (e: any) {
            return setErr(`Invalid JSON: ${e.message}`);
          }
          setErr(null);
          setBusy(true);
          try {
            await onSave(v);
          } catch (e: any) {
            setErr(e?.message ?? 'Save failed');
          } finally {
            setBusy(false);
          }
        }}
      >
        Save
      </Button>
    </div>
  );
}
