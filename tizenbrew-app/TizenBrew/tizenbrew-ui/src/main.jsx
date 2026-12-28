import { render } from 'preact'
import './index.css'
import App from './app.jsx'
import { GlobalStateProvider } from './components/ClientContext.jsx'
import { init, setFocus } from '@noriginmedia/norigin-spatial-navigation';

if (!window.__TM_APP_MOUNTED__) {
    window.__TM_APP_MOUNTED__ = true;

    init({ useGetBoundingClientRect: true });

    window.shouldDisableAutoLaunch = false;
    window.addEventListener('keydown', (e) => {
        if (e.keyCode === 13) {
            document.querySelector('.focus')?.click();
        } else if (e.keyCode === 10009) {
            if (location.pathname !== '/tizenbrew-ui/dist/index.html') {
                history.back();
                setFocus('sn:focusable-item-1');
            } else {
                if (typeof window.__TM_MARK_INTENTIONAL_EXIT__ === 'function') {
                    window.__TM_MARK_INTENTIONAL_EXIT__();
                }
                tizen.application.getCurrentApplication().exit();
            }
        } else if (e.keyCode === 38) {
            window.shouldDisableAutoLaunch = true;
        }
    });
    try {
        if (localStorage.getItem('userAgent')) tizen.websetting.setUserAgentString(localStorage.getItem('userAgent'));
        tizen.tvinputdevice.registerKey("ColorF0Red");
        tizen.tvinputdevice.registerKey("ColorF1Green");
        tizen.tvinputdevice.registerKey("ColorF2Yellow");
        tizen.tvinputdevice.registerKey("ColorF3Blue");
    } catch (e) {}

    render(<GlobalStateProvider><App /></GlobalStateProvider>, document.getElementById('app'));
}
