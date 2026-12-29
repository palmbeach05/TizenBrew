import { useContext } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { GlobalStateContext } from '../components/ClientContext.jsx';

function formatTimestamp(ts) {
    try {
        const date = new Date(ts);
        const pad = (n, w) => String(n).padStart(w || 2, '0');
        return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) + '.' + pad(date.getMilliseconds(), 3);
    } catch (e) {
        return String(ts || '');
    }
}

function levelClass(level) {
    switch (String(level || '').toUpperCase()) {
        case 'ERROR': return 'text-rose-400';
        case 'WARN': return 'text-amber-400';
        case 'DEBUG': return 'text-slate-400';
        default: return 'text-emerald-400';
    }
}

export default function Logs() {
    const { state } = useContext(GlobalStateContext);
    const { t } = useTranslation();
    const logs = (state?.sharedData?.logs || []).slice().reverse();

    return (
        <section className="tm-animate-in max-w-[94vw] mx-auto">
            <div className="flex items-center justify-between mb-4">
                <div className="flex items-center">
                    <h1 className="text-[3vh] font-bold text-white tracking-tight">
                        {t('ui.diagnosticLogs', { defaultValue: 'Diagnostic Logs' })}
                    </h1>
                    <span className="ml-3 px-3 py-0.5 rounded-full text-sm font-semibold bg-slate-800 border border-slate-700 text-cyan-300">
                        {logs.length}
                    </span>
                </div>
            </div>
            <p className="text-slate-300 text-[1.8vh] mb-4">
                {t('ui.logsHint', { defaultValue: 'Logs stay on the TV. Open this page after you come back from YouTube to see what the debugger did. Newest entry is first.' })}
            </p>
            <div className="rounded-2xl bg-[#111a2e] border border-slate-800/80 p-5 h-[62vh] overflow-y-auto tm-scroll">
                {logs.length === 0 ? (
                    <div className="text-slate-400 text-lg">{t('ui.noLogs', { defaultValue: 'No logs yet.' })}</div>
                ) : (
                    logs.map((entry, idx) => (
                        <div key={entry.ts + '-' + idx} className="mb-2 text-[1.65vh] leading-relaxed font-mono break-words">
                            <span className="text-slate-500">{formatTimestamp(entry.ts)}</span>{' '}
                            <span className={levelClass(entry.level)}>[{entry.level}]</span>{' '}
                            <span className="text-cyan-400">[{entry.source}]</span>{' '}
                            <span className="text-slate-100">{entry.message}</span>
                        </div>
                    ))
                )}
            </div>
        </section>
    );
}
