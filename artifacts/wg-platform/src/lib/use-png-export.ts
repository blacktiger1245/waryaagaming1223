/**
 * usePngExport — turn any rendered card/panel into a downloadable branded PNG
 * poster.
 *
 * The heavy lifting (poster frame, rasterising, device-aware saving) lives in
 * `@/lib/poster-export`; this hook just holds the element ref and the busy
 * state for the "PNG" button.
 */
import { useCallback, useRef, useState } from "react";
import { exportPosterPng, type PosterExportOptions } from "@/lib/poster-export";

export type { PosterExportOptions };

export function usePngExport<T extends HTMLElement = HTMLElement>(options: PosterExportOptions) {
  const ref = useRef<T | null>(null);
  const [downloading, setDownloading] = useState(false);
  // Keep the latest options in a ref so the callback identity stays stable.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const exportPng = useCallback(async () => {
    const node = ref.current;
    if (!node || downloading) return;
    setDownloading(true);
    try {
      await exportPosterPng(node, optionsRef.current);
    } finally {
      setDownloading(false);
    }
  }, [downloading]);

  return { ref, downloading, exportPng } as const;
}

export default usePngExport;
