/**
 * usePngExport — turn any rendered card/panel into a downloadable branded PNG
 * poster.
 *
 * The heavy lifting (poster frame, rasterising, device-aware saving) lives in
 * `@/lib/poster-export`; this hook just holds the element ref and the busy
 * state for the "PNG" button.
 *
 * `useTotwPosterExport` is the Team-of-the-Week variant: instead of capturing
 * the widget it renders the dedicated esports poster (see `@/lib/totw-poster`)
 * straight from the week's data, so the download always gets the full premium
 * look regardless of the on-screen layout.
 */
import { useCallback, useRef, useState } from "react";
import { exportPosterPng, type PosterExportOptions } from "@/lib/poster-export";
import { renderTotwPoster, type TotwPosterData } from "@/lib/totw-poster";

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

/** Data-driven Team of the Week poster hook (no DOM capture involved). */
export function useTotwPosterExport(getData: () => TotwPosterData | null) {
  const [downloading, setDownloading] = useState(false);
  // Latest data getter in a ref so the callback identity stays stable.
  const getDataRef = useRef(getData);
  getDataRef.current = getData;
  const busyRef = useRef(false);

  const exportPng = useCallback(async () => {
    if (busyRef.current) return;
    const data = getDataRef.current();
    if (!data) return;
    busyRef.current = true;
    setDownloading(true);
    try {
      await renderTotwPoster(data);
    } finally {
      busyRef.current = false;
      setDownloading(false);
    }
  }, []);

  return { downloading, exportPng } as const;
}

export default usePngExport;
