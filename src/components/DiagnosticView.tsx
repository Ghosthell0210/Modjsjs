import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FileJson,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { DiagnosticReport } from '../types/evisa.ts';

interface DiagnosticViewProps {
  diagnostic: DiagnosticReport | null;
  loading: boolean;
  onDiagnosticUpdated: (report: DiagnosticReport) => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return 'No reportado';
  if (bytes < 0) return 'Sin límite de área (-1)';
  if (bytes === 0) return '0 B';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(0)} MB (${bytes.toLocaleString('es-ES')} B)`;
  return `${bytes.toLocaleString('es-ES')} B`;
}

export const DiagnosticView: React.FC<DiagnosticViewProps> = ({
  diagnostic,
  loading,
  onDiagnosticUpdated,
}) => {
  const [host, setHost] = useState('https://aula.uclv.edu.cu/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeSuccess, setProbeSuccess] = useState<string | null>(null);

  const [jsonInput, setJsonInput] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const handleRunProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    setProbeError(null);
    setProbeSuccess(null);
    setProbing(true);
    try {
      const res = await fetch('/api/diagnose/live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host,
          username,
          password,
          proxyUrl: proxyUrl.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Error ejecutando el diagnóstico en vivo.');
      }
      onDiagnosticUpdated(data.diagnostic);
      setPassword('');
      setProbeSuccess('Sondeo de solo lectura completado. Credenciales descartadas de memoria.');
    } catch (err: any) {
      setProbeError(err?.message || 'Fallo de conexión.');
    } finally {
      setProbing(false);
    }
  };

  const handleImportJsonText = async (rawText: string) => {
    setImportError(null);
    setImporting(true);
    try {
      const parsed = JSON.parse(rawText);
      const res = await fetch('/api/diagnose/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ report: parsed }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'No se pudo importar el JSON.');
      }
      onDiagnosticUpdated(data.diagnostic);
      setJsonInput('');
    } catch (err: any) {
      setImportError(err?.message || 'JSON inválido.');
    } finally {
      setImporting(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    await handleImportJsonText(text);
    e.target.value = '';
  };

  const handleResetBaseline = async () => {
    const res = await fetch('/api/diagnose/reset', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      onDiagnosticUpdated(data.diagnostic);
      setProbeError(null);
      setProbeSuccess('Restaurada la línea base verificada en EVISA.');
    }
  };

  if (loading && !diagnostic) {
    return (
      <div className="space-y-6">
        <div className="h-32 bg-white border border-slate-200 rounded-lg animate-pulse" />
        <div className="h-64 bg-white border border-slate-200 rounded-lg animate-pulse" />
      </div>
    );
  }

  if (!diagnostic) return null;

  const sourceLabel =
    diagnostic.source === 'live_probe'
      ? 'Sondeo en vivo'
      : diagnostic.source === 'imported_json'
      ? 'JSON importado'
      : 'Verificación en vivo EVISA';

  return (
    <div className="space-y-8">
      {/* Header Summary Strip */}
      <section className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 pb-5 border-b border-slate-100">
          <div>
            <h2 className="text-xl font-semibold text-slate-900">
              Capacidades Verificadas de la Instancia Moodle
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              <span>{diagnostic.host}</span>
              <span className="mx-2" aria-hidden="true">·</span>
              <span>Fuente: {sourceLabel}</span>
              <span className="mx-2" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {new Date(diagnostic.checkedAt).toLocaleString('es-ES')}
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetBaseline}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Restaurar línea base EVISA
          </button>
        </div>

        {/* 4-column metric strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-6 pt-5">
          <div>
            <p className="text-xs font-medium text-slate-500">Inicio de Sesión y Tema</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 flex items-center gap-2">
              {diagnostic.login.loggedIn ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span>{diagnostic.login.theme ? `Moodle (${diagnostic.login.theme})` : 'Desconocido'}</span>
            </p>
            <p className="mt-1 text-xs text-slate-500">
              logintoken {diagnostic.login.hasLogintoken ? 'activo' : 'ausente'} · reCAPTCHA{' '}
              {diagnostic.login.hasRecaptcha ? 'sí' : 'no'}
            </p>
          </div>

          <div>
            <p className="text-xs font-medium text-slate-500">Servicio Token Móvil</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 flex items-center gap-2">
              {diagnostic.mobileTokenEndpoint.tokenAvailable ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              )}
              <span>
                {diagnostic.mobileTokenEndpoint.tokenAvailable ? 'Habilitado' : 'Deshabilitado'}
              </span>
            </p>
            <p className="mt-1 text-xs text-slate-500 font-mono">
              {diagnostic.mobileTokenEndpoint.errorcode || 'Sin código de error'}
            </p>
          </div>

          <div>
            <p className="text-xs font-medium text-slate-500">Apartado de Perfil</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Solo 1 imagen</span>
            </p>
            <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
              repo_id={diagnostic.profileEdit.uploadRepoId || '5'} · Máx{' '}
              {diagnostic.profileEdit.maxbytes
                ? `${Math.round(diagnostic.profileEdit.maxbytes / (1024 * 1024))} MB`
                : '500 MB'}
            </p>
          </div>

          <div>
            <p className="text-xs font-medium text-slate-500">Calendario (Evento Único)</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900 flex items-center gap-2">
              {diagnostic.calendarEventForm.accessible ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span>Cualquier formato</span>
            </p>
            <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
              {diagnostic.calendarEventForm.editorType || 'editor_tiny'} · repo_id=
              {diagnostic.calendarEventForm.uploadRepoId || '5'} · 500 MB
            </p>
          </div>
        </div>
      </section>

      {/* Capability Breakdown Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200">
          <h3 className="text-base font-semibold text-slate-900">
            Matriz Detallada de Áreas, Límites y Repositorios
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Comparación directa de permisos reales por sección en EVISA
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-6">Sección / Mecanismo</th>
                <th className="py-3 px-4">Estado real</th>
                <th className="py-3 px-4">Límite por archivo</th>
                <th className="py-3 px-4">Formatos admitidos</th>
                <th className="py-3 px-6">Observación técnica</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              <tr className="hover:bg-slate-50/70 transition-colors">
                <td className="py-3.5 px-6 font-medium text-slate-900">
                  Perfil (`/user/edit.php`)
                </td>
                <td className="py-3.5 px-4 text-amber-700 font-medium whitespace-nowrap">
                  Restringido a avatar
                </td>
                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-700">
                  {formatBytes(diagnostic.profileEdit.maxbytes)}
                </td>
                <td className="py-3.5 px-4 font-mono text-xs text-slate-700">
                  {diagnostic.profileEdit.acceptedTypes.join(', ')} (máx{' '}
                  {diagnostic.profileEdit.maxfiles ?? 1})
                </td>
                <td className="py-3.5 px-6 text-slate-600">
                  Sin `<code className="font-mono text-xs">description_editor</code>` ni `
                  <code className="font-mono text-xs">&lt;object&gt;</code>`. Botón:{' '}
                  <span className="font-medium text-slate-800">
                    {diagnostic.profileEdit.submitButtonValue}
                  </span>
                </td>
              </tr>

              <tr className="hover:bg-slate-50/70 transition-colors">
                <td className="py-3.5 px-6 font-medium text-slate-900">
                  Archivos Privados (`/user/files.php`)
                </td>
                <td className="py-3.5 px-4 text-red-700 font-medium whitespace-nowrap">
                  {diagnostic.privateFiles.accessible
                    ? 'Habilitado'
                    : `Bloqueado (HTTP ${diagnostic.privateFiles.status ?? 404})`}
                </td>
                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-500">—</td>
                <td className="py-3.5 px-4 font-mono text-xs text-slate-500">—</td>
                <td className="py-3.5 px-6 text-slate-600">
                  {diagnostic.privateFiles.message || 'Sin acceso para el rol actual.'}
                </td>
              </tr>

              <tr className="hover:bg-slate-50/70 transition-colors">
                <td className="py-3.5 px-6 font-medium text-slate-900">
                  Suscripciones Calendario (`managesubscriptions.php`)
                </td>
                <td className="py-3.5 px-4 text-amber-700 font-medium whitespace-nowrap">
                  Sin selector de subida
                </td>
                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-500">—</td>
                <td className="py-3.5 px-4 font-mono text-xs text-slate-500">—</td>
                <td className="py-3.5 px-6 text-slate-600">
                  No renderiza `<code className="font-mono text-xs">&lt;object&gt;</code>` ni
                  filepicker; el método original falla aquí.
                </td>
              </tr>

              <tr className="hover:bg-slate-50/70 transition-colors">
                <td className="py-3.5 px-6 font-medium text-slate-900">
                  Eventos Calendario (`core_get_fragment`)
                </td>
                <td className="py-3.5 px-4 text-emerald-700 font-medium whitespace-nowrap">
                  Operativo y persistente
                </td>
                <td className="py-3.5 px-4 font-mono tabular-nums text-slate-700">
                  {formatBytes(diagnostic.calendarEventForm.maxbytes)}
                </td>
                <td className="py-3.5 px-4 font-mono text-xs text-emerald-800 font-medium">
                  {diagnostic.calendarEventForm.acceptedTypes.length === 0
                    ? 'Todos los formatos ([])'
                    : diagnostic.calendarEventForm.acceptedTypes.join(', ')}
                </td>
                <td className="py-3.5 px-6 text-slate-600">
                  TinyMCE (`{diagnostic.calendarEventForm.editorType}`). Persiste archivos en{' '}
                  <code className="font-mono text-xs">calendar/event_description</code>.
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Repositories detected */}
        <div className="px-6 py-4 bg-slate-50/60 border-t border-slate-200 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-600">
          <span className="font-semibold text-slate-800">Repositorios activos en EVISA:</span>
          {(diagnostic.calendarEventForm.repositories.length
            ? diagnostic.calendarEventForm.repositories
            : diagnostic.profileEdit.repositories
          ).map((r) => (
            <span key={r.id} className="font-mono tabular-nums">
              id={r.id} ({r.type}) · {r.name}
            </span>
          ))}
        </div>
      </section>

      {/* Live Read-Only Probe + Local JSON Import */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        <section className="bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-blue-700" />
              <h3 className="text-base font-semibold text-slate-900">
                Ejecutar Nuevo Sondeo de Solo Lectura
              </h3>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Inspecciona endpoints y límites sin modificar datos ni guardar contraseñas, cookies ni
              tokens en registros.
            </p>

            <form onSubmit={handleRunProbe} className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  URL de instancia Moodle
                </label>
                <input
                  type="url"
                  required
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Usuario Moodle
                  </label>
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
                    Contraseña (solo en RAM)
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
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Proxy HTTP / SOCKS5 opcional
                </label>
                <input
                  type="text"
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="socks5h://usuario:clave@host:puerto (opcional)"
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {probeError && (
                <div className="p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-700">
                  {probeError}
                </div>
              )}
              {probeSuccess && (
                <div className="p-3 rounded-md bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>{probeSuccess}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={probing}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-4 h-4 ${probing ? 'animate-spin' : ''}`} />
                {probing ? 'Analizando EVISA...' : 'Ejecutar sondeo en vivo'}
              </button>
            </form>
          </div>
        </section>

        <section className="bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2">
              <FileJson className="w-4 h-4 text-blue-700" />
              <h3 className="text-base font-semibold text-slate-900">
                Importar Reporte JSON Local
              </h3>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Carga un archivo JSON generado desde tu red local con{' '}
              <code className="font-mono">diagnostico_fase1.py</code> para recalibrar límites y
              repositorios.
            </p>

            <div className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Subir archivo .json
                </label>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={handleFileUpload}
                  className="block w-full text-xs text-slate-600 file:mr-4 file:py-2 file:px-4 file:rounded-md file:border file:border-slate-300 file:text-xs file:font-medium file:bg-slate-50 file:text-slate-700 hover:file:bg-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  O pegar contenido JSON directamente
                </label>
                <textarea
                  rows={5}
                  value={jsonInput}
                  onChange={(e) => setJsonInput(e.target.value)}
                  placeholder='{"host": "https://aula.uclv.edu.cu/", "login": {...}}'
                  className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {importError && (
                <div className="p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-700">
                  {importError}
                </div>
              )}

              <button
                type="button"
                disabled={importing || !jsonInput.trim()}
                onClick={() => handleImportJsonText(jsonInput)}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <FileJson className="w-4 h-4" />
                {importing ? 'Procesando JSON...' : 'Importar JSON pegado'}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
