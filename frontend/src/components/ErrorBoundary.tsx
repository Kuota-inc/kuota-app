import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportCrash } from '../lib/analytics';

interface Props { children: ReactNode }
interface State { failed: boolean }

/** Evita la pantalla en blanco: ante un error de render muestra un aviso con opción de reintentar. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    reportCrash(error, 'render');
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="min-h-screen flex flex-col items-center justify-center gap-4 p-6 text-center bg-white">
        <h1 className="text-xl font-bold text-slate-900">Algo salió mal</h1>
        <p className="text-sm text-slate-600 max-w-xs">
          Tuvimos un problema al mostrar esta pantalla. Tus datos están a salvo.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-5 py-3 rounded-xl bg-emerald-600 text-white font-semibold"
        >
          Reintentar
        </button>
      </div>
    );
  }
}
