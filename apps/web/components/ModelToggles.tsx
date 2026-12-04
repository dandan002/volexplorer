'use client';
import { MODELS, type ModelId } from '@volexplorer/quant';
import { useUi } from '@/lib/store';

export function ModelToggles() {
  const { models, set } = useUi();
  const toggle = (id: ModelId) => {
    const next = { ...models, [id]: !models[id] };
    if (!Object.values(next).some(Boolean)) next[id] = true;
    set({ models: next });
  };
  return (
    <>
      {MODELS.map((m) => (
        <button key={m.id} className="toggle" aria-pressed={models[m.id]} title={m.note} onClick={() => toggle(m.id)}>
          <i style={{ background: `var(--${m.tok})` }} />
          {m.name}
        </button>
      ))}
    </>
  );
}
