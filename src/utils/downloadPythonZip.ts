import JSZip from 'jszip';

function triggerBlobDownload(blob: Blob, filename: string) {
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
}

export async function downloadPythonBotZip(): Promise<void> {
  // 1. Fetch binary ZIP inside authenticated SPA context
  try {
    const res = await fetch('/api/python/download.zip', { credentials: 'same-origin' });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ct.includes('zip')) {
      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);
      // Verify PK zip magic header (0x50 0x4B)
      if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
        triggerBlobDownload(
          new Blob([bytes], { type: 'application/zip' }),
          'evisa_telegram_bot_corregido.zip'
        );
        return;
      }
    }
  } catch {
    // Fall through to JSON -> client-side JSZip assembly
  }

  // 2. Fallback: fetch JSON files list and build real ZIP in browser
  const filesRes = await fetch('/api/python/files', { credentials: 'same-origin' });
  if (!filesRes.ok) {
    throw new Error('No se pudo obtener el paquete Python del servidor.');
  }
  const data = await filesRes.json();
  if (!Array.isArray(data.files) || data.files.length === 0) {
    throw new Error('La lista de archivos Python está vacía.');
  }

  const zip = new JSZip();
  for (const mod of data.files) {
    zip.file(mod.filename, mod.content);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'evisa_telegram_bot_corregido.zip');
}
