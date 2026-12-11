import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  Download,
  FileCode2,
  Menu,
  Upload,
  X,
} from 'lucide-react';
import { DiagnosticView } from './components/DiagnosticView.tsx';
import { PythonAndDocsView } from './components/PythonAndDocsView.tsx';
import { TelegramBotView } from './components/TelegramBotView.tsx';
import { UploadTestView } from './components/UploadTestView.tsx';
import type {
  BotStatusResponse,
  CodeComparisonItem,
  DiagnosticReport,
  EndpointReferenceItem,
} from './types/evisa.ts';
import { downloadPythonBotZip } from './utils/downloadPythonZip.ts';

type SectionId = 'diagnostico' | 'telegram' | 'subida' | 'codigo';

const NAV_ITEMS: Array<{
  id: SectionId;
  label: string;
  subtitle: string;
  icon: typeof Activity;
}> = [
  {
    id: 'diagnostico',
    label: 'Diagnóstico EVISA',
    subtitle: 'Capacidades y sondeo',
    icon: Activity,
  },
  {
    id: 'telegram',
    label: 'Bot de Telegram',
    subtitle: 'Control y subida real',
    icon: Bot,
  },
  {
    id: 'subida',
    label: 'Subida Real y Pruebas',
    subtitle: 'Calendario y Perfil',
    icon: Upload,
  },
  {
    id: 'codigo',
    label: 'Comparativa y Python',
    subtitle: 'Endpoints y exportación',
    icon: FileCode2,
  },
];

export default function App() {
  const [activeSection, setActiveSection] = useState<SectionId>('diagnostico');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [diagnostic, setDiagnostic] = useState<DiagnosticReport | null>(null);
  const [comparison, setComparison] = useState<CodeComparisonItem[]>([]);
  const [endpoints, setEndpoints] = useState<EndpointReferenceItem[]>([]);
  const [loadingResearch, setLoadingResearch] = useState(true);
  const [researchError, setResearchError] = useState<string | null>(null);

  const [botStatus, setBotStatus] = useState<BotStatusResponse | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);

  const handleDownloadZip = async () => {
    setDownloadingZip(true);
    try {
      await downloadPythonBotZip();
    } catch (err: any) {
      setResearchError(err?.message || 'Error descargando el paquete ZIP.');
    } finally {
      setDownloadingZip(false);
    }
  };

  const fetchResearch = useCallback(async () => {
    setLoadingResearch(true);
    setResearchError(null);
    try {
      const res = await fetch('/api/research');
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} al cargar investigación.`);
      }
      const data = await res.json();
      setDiagnostic(data.diagnostic);
      setComparison(data.comparison || []);
      setEndpoints(data.endpoints || []);
    } catch (err: any) {
      setResearchError(err?.message || 'Error conectando con el servidor.');
    } finally {
      setLoadingResearch(false);
    }
  }, []);

  const fetchBotStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/bot/status');
      if (res.ok) {
        const data = await res.json();
        setBotStatus(data);
      }
    } catch {
      // Ignore transient poll error
    }
  }, []);

  useEffect(() => {
    void fetchResearch();
    void fetchBotStatus();
  }, [fetchResearch, fetchBotStatus]);

  useEffect(() => {
    if (activeSection !== 'telegram' && !botStatus?.running) return;
    const timer = setInterval(() => {
      void fetchBotStatus();
    }, 5000);
    return () => clearInterval(timer);
  }, [activeSection, botStatus?.running, fetchBotStatus]);

  const currentNav = NAV_ITEMS.find((item) => item.id === activeSection) || NAV_ITEMS[0];

  const handleSelectSection = (id: SectionId) => {
    setActiveSection(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 flex">
      {/* Desktop Sidebar (260px) */}
      <aside className="hidden lg:flex lg:flex-col lg:w-[260px] lg:shrink-0 bg-white border-r border-slate-200">
        <div className="h-16 px-6 flex items-center border-b border-slate-200">
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            EVISA Moodle Bot
          </span>
        </div>

        <nav className="flex-1 p-4 space-y-1" aria-label="Navegación principal">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectSection(item.id)}
                className={`w-full flex items-start gap-3 px-3.5 py-2.5 rounded-md text-left transition-colors ${
                  isActive
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-700 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon
                  className={`w-4 h-4 mt-0.5 shrink-0 ${
                    isActive ? 'text-blue-700' : 'text-slate-400'
                  }`}
                />
                <div className="min-w-0">
                  <div className="text-sm font-medium whitespace-nowrap truncate">
                    {item.label}
                  </div>
                  <div className="text-xs text-slate-500 truncate">{item.subtitle}</div>
                </div>
              </button>
            );
          })}
        </nav>

        <div className="p-5 border-t border-slate-200 text-xs text-slate-500 space-y-3">
          <div className="space-y-1">
            <p className="font-medium text-slate-700">Instancia verificada</p>
            <p className="font-mono truncate">aula.uclv.edu.cu</p>
            <p className="tabular-nums">
              Bot: {botStatus?.running ? 'Activo' : 'Detenido'} · repo_id=5
            </p>
          </div>
          <button
            type="button"
            disabled={downloadingZip}
            onClick={() => void handleDownloadZip()}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {downloadingZip ? 'Generando ZIP...' : 'Descargar ZIP PluggedHost'}
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-white h-full border-r border-slate-200 flex flex-col z-50">
            <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200">
              <span className="text-base font-bold text-slate-900 whitespace-nowrap">
                EVISA Moodle Bot
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-800"
                aria-label="Cerrar menú"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectSection(item.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-left text-sm font-medium ${
                      isActive
                        ? 'bg-blue-50 text-blue-800'
                        : 'text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <button
                type="button"
                disabled={downloadingZip}
                onClick={() => void handleDownloadZip()}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                {downloadingZip ? 'Generando ZIP...' : 'Descargar ZIP PluggedHost'}
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, 1 primary action on right */}
        <header className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900"
              aria-label="Abrir menú"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-500 whitespace-nowrap">EVISA</span>
              <span className="text-slate-300" aria-hidden="true">/</span>
              <h1 className="font-semibold text-slate-900 truncate">{currentNav.label}</h1>
            </div>
          </div>

          <div className="shrink-0">
            {activeSection === 'telegram' ? (
              <button
                type="button"
                onClick={() => handleSelectSection('subida')}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                Probar subida real
              </button>
            ) : (
              <button
                type="button"
                disabled={downloadingZip}
                onClick={() => void handleDownloadZip()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                {downloadingZip ? 'Generando ZIP...' : 'Descargar bot (.zip)'}
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-6 lg:p-8 max-w-[1200px] w-full mx-auto">
          {researchError ? (
            <div className="bg-white border border-red-200 rounded-lg p-6 text-sm text-red-700 flex items-center justify-between gap-4">
              <span>{researchError}</span>
              <button
                type="button"
                onClick={() => void fetchResearch()}
                className="px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md whitespace-nowrap shrink-0"
              >
                Reintentar
              </button>
            </div>
          ) : (
            <>
              {activeSection === 'diagnostico' && (
                <DiagnosticView
                  diagnostic={diagnostic}
                  loading={loadingResearch}
                  onDiagnosticUpdated={(updated) => setDiagnostic(updated)}
                />
              )}
              {activeSection === 'telegram' && (
                <TelegramBotView botStatus={botStatus} onRefresh={fetchBotStatus} />
              )}
              {activeSection === 'subida' && <UploadTestView />}
              {activeSection === 'codigo' && (
                <PythonAndDocsView comparison={comparison} endpoints={endpoints} />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
