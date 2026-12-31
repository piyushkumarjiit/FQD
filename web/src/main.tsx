import './styles.css'; // global styles
import { createRoot } from 'react-dom/client'; // react root
import { App } from './App';
// Mount root application
const mountNode = document.getElementById('root');
if (mountNode) {
    createRoot(mountNode).render(<App />);
} // end mount
// Register offline shell worker over HTTPS
if (window.location.protocol === 'https:' && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    });
} // end sw registration
