import { useEffect, useState } from 'react';
import { useRuntime, useSnapshot } from '../state/RuntimeContext.js';

/**
 * Adaptive media (Lever 4): requests the tier chosen by the active policy and degrades
 * to an instant text-only card instead of a broken image when nothing is cached.
 */
export function AdaptiveMedia({ assetId, caption }: { assetId: string; caption: string }) {
  const rt = useRuntime();
  const { mediaTier } = useSnapshot();
  const [failed, setFailed] = useState(false);
  const src = rt.getMediaUrl(assetId, mediaTier);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const showText = mediaTier === 'text-only' || failed;

  return (
    <figure className="overflow-hidden rounded-lg border border-slate-800 bg-slate-900">
      {showText ? (
        <div className="flex aspect-[16/10] flex-col items-center justify-center gap-1 bg-gradient-to-br from-slate-800 to-slate-900 p-4 text-center">
          <span className="font-mono text-[10px] uppercase tracking-widest text-slate-500">
            text-only placeholder
          </span>
          <span className="text-sm text-slate-300">{caption}</span>
        </div>
      ) : (
        <img
          key={src}
          src={src}
          alt={caption}
          loading="eager"
          decoding="async"
          onError={() => setFailed(true)}
          className="aspect-[16/10] w-full object-cover"
        />
      )}
      <figcaption className="flex items-center justify-between border-t border-slate-800 px-3 py-1.5 text-[11px] text-slate-400">
        <span className="truncate pr-2">{caption}</span>
        <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300">
          {showText && mediaTier !== 'text-only' ? 'text-only (fallback)' : mediaTier}
        </span>
      </figcaption>
    </figure>
  );
}
