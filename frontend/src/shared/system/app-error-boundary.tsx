import { Component, ErrorInfo, ReactNode } from 'react';
import i18n from '@/lib/i18n';
import { resolveRequestUrl } from '@/lib/http';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class AppErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || (i18n.language === 'en' ? 'An unexpected UI error occurred' : 'حدث خطأ غير متوقع في الواجهة')
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('react_frontend_error', error, errorInfo);
    
    // Silently log to backend
    fetch(resolveRequestUrl('/api/logs/frontend-error'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: error.message,
        stack: error.stack,
        componentStack: errorInfo.componentStack,
        url: window.location.href,
        userAgent: navigator.userAgent
      })
    }).catch(err => {
      console.error('Failed to send error log to server', err);
    });
  }

  handleReset = () => {
    // Electron runs the hash router on file://, where assign('/') resolves
    // to the drive root and the navigation guard blocks it, leaving the
    // crashed page to re-render. Route through the hash there instead.
    if (window.location.protocol === 'file:' || window.location.hash.startsWith('#/')) {
      window.location.hash = '#/';
      this.setState({ hasError: false, message: '' });
      return;
    }
    this.setState({ hasError: false, message: '' });
    window.location.assign('/');
  };

  render() {
    const isEn = i18n.language === 'en';
    if (this.state.hasError) {
      return (
        <div className="screen-center" style={{ direction: isEn ? 'ltr' : 'rtl' }}>
          <div className="login-card">
            <h1 style={{ marginTop: 0 }}>
              {isEn ? 'A UI Error Occurred' : 'حدث خطأ في الواجهة'}
            </h1>
            <div className="muted" style={{ marginBottom: 16 }}>
              {isEn
                ? 'Current screen was suspended to protect the application from cascading failures.'
                : 'تم إيقاف الشاشة الحالية لحماية باقي التطبيق من الكسر المتسلسل.'}
            </div>
            <div className="error-box">{this.state.message}</div>
            <button className="btn btn-primary full-width" onClick={this.handleReset}>
              {isEn ? 'Return to Dashboard' : 'العودة إلى لوحة التحكم'}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
