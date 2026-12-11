import React, { useEffect, useState } from 'react';
import { Check, Copy, Download, FileCode2 } from 'lucide-react';
import type {
  CodeComparisonItem,
  EndpointReferenceItem,
  PythonModuleFile,
} from '../types/evisa.ts';
import { downloadPythonBotZip } from '../utils/downloadPythonZip.ts';

interface PythonAndDocsViewProps {
  comparison: CodeComparisonItem[];
  endpoints: EndpointReferenceItem[];
}

export const PythonAndDocsView: React.FC<PythonAndDocsViewProps> = ({
  comparison,
  endpoints,
}) => {
  const [modules, setModules] = useState<PythonModuleFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>('MoodleClient.py');
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/python/files')
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data.files) && data.files.length > 0) {
          setModules(data.files);
          setSelectedFile(data.files[0].filename);
        }
      })
      .catch(() => {});
  }, []);

  const activeModule = modules.find((m) => m.filename === selectedFile) || modules[0];

  const handleCopy = async () => {
    if (!activeModule) return;
    await navigator.clipboard.writeText(activeModule.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadErr(null);
    try {
      await downloadPythonBotZip();
    } catch (err: any) {
      setDownloadErr(err?.message || 'Error descargando el ZIP.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Comparison Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200">
          <h2 className="text-lg font-semibold text-slate-900">
            Comparativa Técnica: Proyecto Original vs. EVISA Real
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Contrastes comprobados directamente frente a `MoodleClient.py`,
            `draft_to_calendar.py` y `main.py`
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-6">Área / Método Original</th>
                <th className="py-3 px-4">Fallo en Código Original</th>
                <th className="py-3 px-4">Comportamiento Real en EVISA</th>
                <th className="py-3 px-6">Integración Corregida</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs leading-relaxed">
              {comparison.map((row) => (
                <tr key={row.area} className="align-top hover:bg-slate-50/70">
                  <td className="py-4 px-6 min-w-[180px]">
                    <p className="font-semibold text-slate-900">{row.area}</p>
                    <p className="font-mono text-[11px] text-slate-500 mt-0.5">
                      {row.originalMethod}
                    </p>
                  </td>
                  <td className="py-4 px-4 text-red-800">{row.originalIssue}</td>
                  <td className="py-4 px-4 text-slate-700">{row.verifiedEvisaBehavior}</td>
                  <td className="py-4 px-6 text-emerald-900">{row.fixedStrategy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Endpoints Reference */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200">
          <h3 className="text-base font-semibold text-slate-900">
            Documentación de Endpoints y Parámetros Legítimos
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Secuencia verificada para iniciar sesión, subir al borrador AJAX y persistir en
            Calendario o Perfil
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-3 px-6">Paso</th>
                <th className="py-3 px-4">Método y Endpoint</th>
                <th className="py-3 px-4">Parámetros requeridos</th>
                <th className="py-3 px-6">Respuesta del servidor</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs leading-relaxed">
              {endpoints.map((ep) => (
                <tr key={ep.step} className="align-top hover:bg-slate-50/70">
                  <td className="py-3.5 px-6 font-medium text-slate-900 whitespace-nowrap">
                    {ep.step}
                  </td>
                  <td className="py-3.5 px-4 font-mono text-blue-800">
                    <span className="font-semibold">{ep.method}</span>{' '}
                    <span className="break-all">{ep.endpoint}</span>
                  </td>
                  <td className="py-3.5 px-4 font-mono text-slate-700">{ep.parameters}</td>
                  <td className="py-3.5 px-6 text-slate-600">{ep.response}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Refactored Python Bot Package */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-center gap-2">
            <FileCode2 className="w-4 h-4 text-blue-700" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Paquete Python Corregido (Bot de Telegram Exportable)
              </h3>
              <p className="text-xs text-slate-500">
                Listo para PluggedHost con preferencia IPv4, MTProto 2 GB acelerado (cryptg), división sin copias
                en disco, actualización GitHub automática (/actualiza) y enlaces puros de EVISA.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {downloading ? 'Generando ZIP...' : 'Descargar paquete (.zip)'}
          </button>
        </div>
        {downloadErr && (
          <div className="px-6 py-2.5 bg-red-50 border-b border-red-200 text-xs text-red-700">
            {downloadErr}
          </div>
        )}

        {/* File selector tabs */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md">
            {modules.map((mod) => (
              <button
                key={mod.filename}
                type="button"
                onClick={() => setSelectedFile(mod.filename)}
                className={`px-3 py-1.5 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                  selectedFile === mod.filename
                    ? 'bg-white text-slate-900 shadow-sm font-medium'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {mod.filename}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? 'Copiado' : 'Copiar código'}
          </button>
        </div>

        {activeModule && (
          <div>
            <div className="px-6 py-2.5 border-b border-slate-100 text-xs text-slate-600">
              <span className="font-semibold text-slate-800">{activeModule.title}</span>
              <span className="mx-2" aria-hidden="true">·</span>
              <span>{activeModule.description}</span>
            </div>
            <pre className="p-6 text-xs font-mono text-slate-800 bg-slate-50/40 overflow-x-auto max-h-[520px] leading-relaxed">
              <code>{activeModule.content}</code>
            </pre>
          </div>
        )}
      </section>
    </div>
  );
};
