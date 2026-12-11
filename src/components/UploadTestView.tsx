import React, { useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Download,
  ExternalLink,
  Trash2,
  Upload,
  User,
} from 'lucide-react';
import type { UploadResult } from '../types/evisa.ts';

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const UploadTestView: React.FC = () => {
  const [host, setHost] = useState('https://aula.uclv.edu.cu/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');

  const [target, setTarget] = useState<'calendar' | 'perfil'>('calendar');
  const [autoFallback, setAutoFallback] = useState(true);
  const [eventName, setEventName] = useState('');
  const [eventDescription, setEventDescription] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);

  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    label: string;
    loaded: number;
    total: number;
    pct: number;
  } | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadResult | null>(null);

  const [directDownloadUrl, setDirectDownloadUrl] = useState('');
  const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<{
    fileName: string;
    loaded: number;
    total: number;
    pct: number;
  } | null>(null);

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length) {
      setSelectedFiles((prev) => [...prev, ...files]);
    }
    e.target.value = '';
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFiles.length) {
      setError('Selecciona al menos un archivo autorizado para subir.');
      return;
    }

    setError(null);
    setResult(null);
    setUploading(true);
    const totalSelectedBytes = selectedFiles.reduce((acc, f) => acc + f.size, 0);
    const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setUploadProgress({
      label: 'Enviando archivos al servidor...',
      loaded: 0,
      total: totalSelectedBytes,
      pct: 0,
    });

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const startMoodlePoll = () => {
      if (pollTimer) return;
      pollTimer = setInterval(async () => {
        try {
          const pr = await fetch(`/api/upload/progress/${encodeURIComponent(uploadId)}`);
          if (!pr.ok) return;
          const p = await pr.json();
          if (p.phase === 'login') {
            setUploadProgress({
              label: 'Iniciando sesión en EVISA...',
              loaded: 0,
              total: p.total || totalSelectedBytes,
              pct: 5,
            });
          } else if (p.phase === 'upload') {
            const pct = p.total > 0 ? Math.min(100, Math.round((p.loaded * 100) / p.total)) : 0;
            setUploadProgress({
              label: `Subiendo a EVISA (${p.partIndex}/${p.totalParts}): ${p.fileName}`,
              loaded: p.loaded,
              total: p.total,
              pct,
            });
          }
        } catch {
          // ignore transient poll error
        }
      }, 450);
    };

    try {
      const form = new FormData();
      form.append('uploadId', uploadId);
      form.append('host', host);
      form.append('username', username);
      form.append('password', password);
      if (proxyUrl.trim()) form.append('proxyUrl', proxyUrl.trim());
      form.append('target', target);
      form.append('autoFallbackToCalendar', String(autoFallback));
      if (eventName.trim()) form.append('eventName', eventName.trim());
      if (eventDescription.trim()) form.append('eventDescription', eventDescription.trim());

      for (const file of selectedFiles) {
        form.append('files', file, file.name);
      }

      const data = await new Promise<any>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/upload');

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable) {
            const pct = Math.min(100, Math.round((evt.loaded * 100) / evt.total));
            setUploadProgress({
              label:
                pct >= 100
                  ? 'Conectando con EVISA para subir...'
                  : '1/2 Transfiriendo archivo al servidor...',
              loaded: evt.loaded,
              total: evt.total,
              pct,
            });
            if (pct >= 100) {
              startMoodlePoll();
            }
          }
        };

        xhr.upload.onload = () => {
          startMoodlePoll();
        };

        xhr.onload = () => {
          try {
            const parsed = JSON.parse(xhr.responseText || '{}');
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error || `Error HTTP ${xhr.status} durante la subida.`));
            }
          } catch {
            reject(new Error(`Respuesta inválida del servidor (HTTP ${xhr.status}).`));
          }
        };

        xhr.onerror = () => reject(new Error('Error de red durante la subida.'));
        xhr.send(form);
      });

      setResult(data.result);
    } catch (err: any) {
      setError(err?.message || 'Error inesperado durante la subida.');
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const handleAuthenticatedDownload = async (fileUrl: string, fallbackName = 'archivo_evisa') => {
    const targetUrl = fileUrl.trim();
    if (!targetUrl) {
      setError('Introduce la URL de aula.uclv.edu.cu que deseas descargar.');
      return;
    }
    if (!username || !password) {
      setError('Introduce usuario y contraseña arriba para iniciar sesión antes de descargar.');
      return;
    }

    setError(null);
    setDownloadingUrl(targetUrl);
    setDownloadProgress({
      fileName: fallbackName,
      loaded: 0,
      total: 0,
      pct: 0,
    });

    try {
      const res = await fetch('/api/download-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host,
          username,
          password,
          proxyUrl: proxyUrl.trim() || undefined,
          fileUrl: targetUrl,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `Error HTTP ${res.status} al descargar.`);
      }

      const disp = res.headers.get('content-disposition') || '';
      const dispMatch = disp.match(/filename="?([^";\n]+)"?/i);
      const resolvedName = dispMatch ? dispMatch[1] : fallbackName;
      const total = Number(res.headers.get('content-length') || 0);
      const contentType = res.headers.get('content-type') || 'application/octet-stream';

      let blob: Blob;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: BlobPart[] = [];
        let loaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            loaded += value.byteLength;
            setDownloadProgress({
              fileName: resolvedName,
              loaded,
              total,
              pct: total > 0 ? Math.min(100, Math.round((loaded * 100) / total)) : 0,
            });
          }
        }
        blob = new Blob(chunks, { type: contentType });
      } else {
        blob = await res.blob();
      }

      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = resolvedName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
    } catch (err: any) {
      setError(err?.message || 'Fallo en la descarga autenticada.');
    } finally {
      setDownloadingUrl(null);
      setDownloadProgress(null);
    }
  };

  return (
    <div className="space-y-8">
      <section className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="pb-5 border-b border-slate-100">
          <h2 className="text-xl font-semibold text-slate-900">
            Subida Real Autorizada a EVISA (Perfil y Calendario)
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            Ejecuta subidas reales usando el protocolo verificado: en Calendario agrupa todas las
            partes bajo el mismo <code className="font-mono text-xs">description[itemid]</code> en
            un único evento persistente.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-6">
          {/* Credentials row */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Host Moodle</label>
              <input
                type="url"
                required
                value={host}
                onChange={(e) => setHost(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Usuario</label>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="usuario"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Contraseña (no se guarda)
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Proxy opcional
              </label>
              <input
                type="text"
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="socks5h://..."
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          {/* Target selector */}
          <div className="pt-2 border-t border-slate-100">
            <label className="block text-xs font-medium text-slate-700 mb-2">
              Apartado de destino en Moodle
            </label>
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setTarget('calendar')}
                className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  target === 'calendar'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                Calendario (Evento único · cualquier formato)
              </button>
              <button
                type="button"
                onClick={() => setTarget('perfil')}
                className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  target === 'perfil'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <User className="w-3.5 h-3.5" />
                Perfil (1 imagen · con respaldo adaptativo)
              </button>
            </div>

            {target === 'perfil' && (
              <label className="mt-3 flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoFallback}
                  onChange={(e) => setAutoFallback(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>
                  Si el archivo no es imagen (.jpg/.png/.gif) o hay múltiples partes, publicar
                  automáticamente en Calendario (evento único)
                </span>
              </label>
            )}
          </div>

          {/* Event metadata */}
          {(target === 'calendar' || autoFallback) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Título del evento en Calendario (opcional)
                </label>
                <input
                  type="text"
                  value={eventName}
                  onChange={(e) => setEventName(e.target.value)}
                  placeholder="Ej. Respaldo documento o lote multiparte"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nota descriptiva (opcional)
                </label>
                <input
                  type="text"
                  value={eventDescription}
                  onChange={(e) => setEventDescription(e.target.value)}
                  placeholder="Descripción breve dentro del evento"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>
          )}

          {/* File picker & queue */}
          <div className="pt-2 border-t border-slate-100">
            <label className="block text-xs font-medium text-slate-700 mb-2">
              Archivos o partes a subir (hasta 20 archivos por lote)
            </label>
            <input
              type="file"
              multiple
              onChange={handleFilesSelected}
              className="block w-full text-xs text-slate-600 file:mr-4 file:py-2 file:px-4 file:rounded-md file:border file:border-slate-300 file:text-xs file:font-medium file:bg-slate-50 file:text-slate-700 hover:file:bg-slate-100"
            />

            {selectedFiles.length > 0 && (
              <div className="mt-4 border border-slate-200 rounded-md divide-y divide-slate-100">
                {selectedFiles.map((f, idx) => (
                  <div
                    key={`${f.name}-${idx}`}
                    className="px-4 py-2.5 flex items-center justify-between text-xs"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="font-mono tabular-nums text-slate-400">#{idx + 1}</span>
                      <span className="font-medium text-slate-800 truncate">{f.name}</span>
                      <span className="font-mono tabular-nums text-slate-500 shrink-0">
                        {formatFileSize(f.size)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeFile(idx)}
                      className="text-slate-400 hover:text-red-600 p-1"
                      aria-label={`Quitar ${f.name}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {uploadProgress && (
            <div className="p-4 rounded-md bg-slate-50 border border-slate-200 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-800">{uploadProgress.label}</span>
                <span className="font-mono tabular-nums text-slate-600">
                  {uploadProgress.pct}% ({formatFileSize(uploadProgress.loaded)} /{' '}
                  {formatFileSize(uploadProgress.total)})
                </span>
              </div>
              <progress
                value={uploadProgress.pct}
                max={100}
                className="w-full h-2 rounded overflow-hidden accent-blue-700"
              />
            </div>
          )}

          {error && (
            <div className="p-3.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center gap-4">
            <button
              type="submit"
              disabled={uploading || selectedFiles.length === 0}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4" />
              {uploading ? 'Subiendo y publicando...' : 'Ejecutar subida real en EVISA'}
            </button>
            <span className="text-xs text-slate-500">
              Las sesiones se cierran limpiamente tras completar la subida.
            </span>
          </div>
        </form>
      </section>

      {/* Direct Authenticated Download Card */}
      <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            Descarga Autenticada desde Enlace EVISA (sin token)
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Como EVISA tiene desactivado <code className="font-mono">login/token.php</code>, esta
            herramienta inicia sesión primero con tus credenciales de arriba y descarga cualquier URL{' '}
            <code className="font-mono">pluginfile.php</code> mostrando el progreso en tiempo real.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          <input
            type="url"
            value={directDownloadUrl}
            onChange={(e) => setDirectDownloadUrl(e.target.value)}
            placeholder="https://aula.uclv.edu.cu/pluginfile.php/.../archivo.ext"
            className="flex-1 px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          <button
            type="button"
            disabled={Boolean(downloadingUrl)}
            onClick={() => void handleAuthenticatedDownload(directDownloadUrl)}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {downloadingUrl === directDownloadUrl.trim() && downloadingUrl
              ? 'Descargando...'
              : 'Iniciar sesión y descargar'}
          </button>
        </div>

        {downloadProgress && (
          <div className="p-4 rounded-md bg-slate-50 border border-slate-200 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-800 truncate">
                Descargando: {downloadProgress.fileName}
              </span>
              <span className="font-mono tabular-nums text-slate-600 whitespace-nowrap">
                {downloadProgress.total > 0
                  ? `${downloadProgress.pct}% (${formatFileSize(downloadProgress.loaded)} / ${formatFileSize(downloadProgress.total)})`
                  : formatFileSize(downloadProgress.loaded)}
              </span>
            </div>
            {downloadProgress.total > 0 && (
              <progress
                value={downloadProgress.pct}
                max={100}
                className="w-full h-2 rounded overflow-hidden accent-slate-900"
              />
            )}
          </div>
        )}
      </section>

      {/* Upload Result Panel */}
      {result && (
        <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-100">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {result.target === 'calendar'
                    ? `Evento único publicado: ${result.eventName}`
                    : 'Imagen de perfil actualizada'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  <span>Destino: {result.target}</span>
                  {result.eventId && (
                    <>
                      <span className="mx-2" aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">Event ID: {result.eventId}</span>
                    </>
                  )}
                  <span className="mx-2" aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">itemid: {result.itemid}</span>
                </p>
              </div>
            </div>

            {(result.eventUrl || result.profileUrl) && (
              <a
                href={result.eventUrl || result.profileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <span>Abrir en EVISA</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>

          {result.notice && (
            <div className="p-3 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-800">
              {result.notice}
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                  <th className="py-2.5 px-4">Archivo</th>
                  <th className="py-2.5 px-4">Tamaño</th>
                  <th className="py-2.5 px-4">URL Persistente (`pluginfile.php`)</th>
                  <th className="py-2.5 px-4 text-right">Descarga autenticada</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {result.files.map((f, idx) => (
                  <tr key={`${f.name}-${idx}`}>
                    <td className="py-3 px-4 font-medium text-slate-900">{f.name}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {formatFileSize(f.size)}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-700 break-all max-w-md">
                      {f.persistentUrl}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={Boolean(downloadingUrl)}
                        onClick={() => void handleAuthenticatedDownload(f.persistentUrl, f.name)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {downloadingUrl === f.persistentUrl ? 'Descargando...' : 'Descargar'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};
