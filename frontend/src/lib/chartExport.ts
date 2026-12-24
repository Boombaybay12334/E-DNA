/**
 * Reusable SVG & high-DPI (2x) PNG export utility for visualization containers.
 */

function findPrimarySvg(container: HTMLElement): SVGSVGElement | null {
  const svgs = Array.from(container.querySelectorAll('svg'));
  if (svgs.length === 0) return null;

  let best: SVGSVGElement | null = null;
  let bestArea = -1;
  for (const svg of svgs) {
    const rect = svg.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = svg;
    }
  }
  return best;
}

function serializeSvg(svg: SVGSVGElement): { xml: string; width: number; height: number } {
  const rect = svg.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width || Number(svg.getAttribute('width')) || 800));
  const height = Math.max(1, Math.round(rect.height || Number(svg.getAttribute('height')) || 500));

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  }

  const serializer = new XMLSerializer();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${serializer.serializeToString(clone)}`;
  return { xml, width, height };
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function exportContainerSvg(container: HTMLElement | null, filenameBase: string): boolean {
  if (!container) return false;
  const svg = findPrimarySvg(container);
  if (!svg) return false;
  const { xml } = serializeSvg(svg);
  triggerDownload(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }), `${filenameBase}.svg`);
  return true;
}

export function exportContainerPng(
  container: HTMLElement | null,
  filenameBase: string,
  scale = 2
): Promise<boolean> {
  return new Promise((resolve) => {
    if (!container) {
      resolve(false);
      return;
    }
    const svg = findPrimarySvg(container);
    if (!svg) {
      resolve(false);
      return;
    }

    const { xml, width, height } = serializeSvg(svg);
    const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = width * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(url);
          resolve(false);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((pngBlob) => {
          URL.revokeObjectURL(url);
          if (!pngBlob) {
            resolve(false);
            return;
          }
          triggerDownload(pngBlob, `${filenameBase}.png`);
          resolve(true);
        }, 'image/png');
      } catch {
        URL.revokeObjectURL(url);
        resolve(false);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(false);
    };
    img.src = url;
  });
}
