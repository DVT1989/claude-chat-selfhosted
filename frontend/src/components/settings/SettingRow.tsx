'use client';

import type { ReactNode } from 'react';

/** Switch 44x26, never shrinks in a flex row. Styles: .pf-tg in globals.css. */
export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)} className="pf-tg c">
      <i />
    </button>
  );
}

/** Settings row: title + description left, control right. With `label`, the whole row toggles its control. */
export function SettingRow({ title, desc, children, label = false }: { title: string; desc?: ReactNode; children?: ReactNode; label?: boolean }) {
  const inner = (
    <>
      <span className="pf-t"><b>{title}</b>{desc && <small>{desc}</small>}</span>
      {children != null && <span className="pf-c">{children}</span>}
    </>
  );
  return label ? <label className="pf-row">{inner}</label> : <div className="pf-row">{inner}</div>;
}
